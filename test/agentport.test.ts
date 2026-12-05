import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer, request, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentHandler, replayRemoteSpool, AGENT_COMMANDS } from "../src/agentport.ts";
import { superviseTunnel } from "../src/tunnel.ts";
import { sameOrigin, webUrl } from "../src/web.ts";
import { localHost } from "../src/host.ts";

/** Just enough Harness for the agent port: one active ticket, and a record of what reached it. */
function fakeHarness() {
  const calls: string[] = [];
  const h = {
    cfg: { agentPort: 0 },
    host: localHost,
    store: { activeTickets: () => [{ identifier: "TF-1" }], getTicket: () => undefined, log() {} },
    async onHook(ticket: string, event: string) {
      calls.push(`hook ${ticket} ${event}`);
    },
    async note(ticket: string, text: string) {
      calls.push(`note ${ticket} ${text}`);
      return { ok: true, message: "noted" };
    },
    async ship(ticket: string) {
      calls.push(`ship ${ticket}`);
      return { ok: true, message: "shipped" };
    },
    async abandon(ticket: string) {
      calls.push(`abandon ${ticket}`);
      return { ok: true, message: "abandoned" };
    },
    async deployTicket(ticket: string) {
      calls.push(`deploy ${ticket}`);
      return { ok: true, message: "deployed" };
    },
    snapshot: () => ({ tickets: [] }),
  };
  return { h, calls };
}

async function listen(h: any): Promise<{ server: Server; port: number }> {
  const server = createServer(agentHandler(h));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as any).port;
  h.cfg.agentPort = port;
  return { server, port };
}

function call(port: number, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ code: number; body: any }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? "" : JSON.stringify(body);
    const req = request({ host: "127.0.0.1", port, method, path, headers: { "content-type": "application/json", ...headers } }, (res) => {
      let out = "";
      res.on("data", (c) => (out += c));
      res.on("end", () => resolve({ code: res.statusCode!, body: out ? JSON.parse(out) : null }));
    });
    req.on("error", reject);
    req.end(data);
  });
}

test("agent port serves only the agent commands", () => {
  assert.deepEqual([...AGENT_COMMANDS], ["ready", "deployed", "deploy-failed", "no-deploy", "note", "progress", "status", "siblings"]);
});

test("agent port: only agent commands on an active ticket, and hooks", async () => {
  const { h, calls } = fakeHarness();
  const { server, port } = await listen(h);
  try {
    for (const cmd of ["ship", "deploy", "abandon", "take-deploy", "restart", "poll", "grid"]) {
      const r = await call(port, "POST", "/cmd", { cmd, ticket: "TF-1", args: [], fromAgent: true });
      assert.equal(r.code, 403, cmd);
      assert.deepEqual(r.body, { ok: false, message: "not allowed from an agent" });
    }
    for (const [method, path] of [["GET", "/state"], ["GET", "/api/tickets"], ["GET", "/api/state"], ["POST", "/shutdown"], ["GET", "/"], ["GET", "/alerts"]]) {
      const r = await call(port, method, path, method === "POST" ? {} : undefined);
      assert.equal(r.code, 403, `${method} ${path}`);
    }

    const ok = await call(port, "POST", "/cmd", { cmd: "note", ticket: "TF-1", args: ["hello", "there"], fromAgent: true });
    assert.equal(ok.code, 200);
    assert.deepEqual(ok.body, { ok: true, message: "noted" });

    assert.equal((await call(port, "POST", "/cmd", { cmd: "note", ticket: "XX-9", args: ["x"] })).code, 403);
    assert.equal((await call(port, "POST", "/cmd", { cmd: "note", args: ["x"] })).code, 403);

    const hook = await call(port, "POST", "/hook", { ticket: "TF-1", event: "Stop", payload: {} });
    assert.equal(hook.code, 200);
    await new Promise((r) => setTimeout(r, 10));

    // Not from this machine's own tools: a rebound DNS name, or a browser page posting cross-site.
    assert.equal((await call(port, "POST", "/cmd", { cmd: "note", ticket: "TF-1", args: ["x"] }, { host: `evil.example:${port}` })).code, 403);
    assert.equal((await call(port, "POST", "/hook", { ticket: "TF-1", event: "Stop" }, { origin: "https://evil.example" })).code, 403);
    assert.equal((await call(port, "POST", "/cmd", { cmd: "note", ticket: "TF-1", args: ["y"] }, { host: `localhost:${port}` })).code, 200);

    assert.deepEqual(calls, ["note TF-1 hello there", "hook TF-1 Stop", "note TF-1 y"]);
  } finally {
    server.close();
  }
});

test("sameOrigin accepts the public host only when it is configured", () => {
  const req = (host: string, origin?: string) => ({ headers: { host, ...(origin ? { origin } : {}) } }) as any;
  const pub = "aw-control.exe.xyz";
  assert.equal(sameOrigin(req(pub, `https://${pub}`), 7878, pub), true);
  assert.equal(sameOrigin(req(pub), 7878, pub), true);
  assert.equal(sameOrigin(req(pub, `https://${pub}`), 7878, null), false);
  assert.equal(sameOrigin(req(pub, `https://${pub}`), 7878, "other.exe.xyz"), false);
  assert.equal(sameOrigin(req(pub, "https://evil.example"), 7878, pub), false);
  assert.equal(sameOrigin(req("127.0.0.1:7878", "https://evil.example"), 7878, pub), false);
  assert.equal(sameOrigin(req("127.0.0.1:7878"), 7878, pub), true);
  assert.equal(webUrl(7878, "k", pub), "https://aw-control.exe.xyz/?key=k");
  assert.equal(webUrl(7878, "k", null), "http://127.0.0.1:7878/?key=k");
});

test("replayRemoteSpool replays the agent machine's spool in order, once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spool-"));
  const { h, calls } = fakeHarness();
  (h as any).host = { ...localHost, paths: { ...localHost.paths, harnessHome: dir } };
  mkdirSync(join(dir, "spool"));
  const spool = join(dir, "spool", "events.jsonl");
  const ev = (event: string) => JSON.stringify({ ticket: "TF-1", event, payload: {} }) + "\n";
  writeFileSync(spool, ev("SessionStart") + "not json\n" + ev("Stop"));

  await replayRemoteSpool(h as any);
  assert.deepEqual(calls, ["hook TF-1 SessionStart", "hook TF-1 Stop"]);
  assert.equal(existsSync(spool), false);
  assert.equal(existsSync(spool + ".replaying"), false);

  await replayRemoteSpool(h as any);
  assert.equal(calls.length, 2);
});

class FakeChild extends EventEmitter {
  killed = false;
  stderr = new EventEmitter();
  kill() {
    this.killed = true;
    queueMicrotask(() => this.emit("exit", null, "SIGTERM"));
    return true;
  }
}

test("superviseTunnel restarts ssh after it exits and replays once the tunnel holds", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const spawned: { cmd: string; args: string[]; child: FakeChild }[] = [];
    const spawn = ((cmd: string, args: string[]) => {
      const child = new FakeChild();
      spawned.push({ cmd, args, child });
      return child;
    }) as any;
    let ups = 0;
    const t = superviseTunnel({ dest: "aw-dev.exe.xyz", agentPort: 7879, spawn, log: () => {}, onUp: async () => void ups++ });

    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].cmd, "ssh");
    assert.deepEqual(spawned[0].args, [
      "-N",
      "-o", "ExitOnForwardFailure=yes",
      "-o", "ServerAliveInterval=15",
      "-o", "BatchMode=yes",
      "-R", "127.0.0.1:7879:127.0.0.1:7879",
      "aw-dev.exe.xyz",
    ]);
    assert.ok(!spawned[0].args.some((a) => /ControlMaster|ControlPath/.test(a)));

    // Exits at once (forward refused): no replay, and a retry 5 s later.
    spawned[0].child.emit("exit", 255, null);
    mock.timers.tick(3000);
    assert.equal(ups, 0);
    mock.timers.tick(1999);
    assert.equal(spawned.length, 1);
    mock.timers.tick(1);
    assert.equal(spawned.length, 2);

    // Still running 3 s after start: the tunnel is up, so replay the spool.
    mock.timers.tick(3000);
    assert.equal(ups, 1);

    // Dropped later: restart, and replay again once it holds.
    spawned[1].child.emit("exit", 255, null);
    mock.timers.tick(5000);
    assert.equal(spawned.length, 3);
    mock.timers.tick(3000);
    assert.equal(ups, 2);

    t.stop();
    assert.equal(spawned[2].child.killed, true);
    await new Promise<void>((r) => queueMicrotask(r));
    mock.timers.tick(60_000);
    assert.equal(spawned.length, 3);
  } finally {
    mock.timers.reset();
  }
});
