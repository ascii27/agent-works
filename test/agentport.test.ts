import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer, request, type Server } from "node:http";
import { agentHandler, agentCommands, AGENT_COMMANDS } from "../src/agentport.ts";
import { boardHandler, fromThisMachine } from "../src/daemon.ts";
import { buildBrief } from "../src/brief.ts";
import { superviseTunnel } from "../src/tunnel.ts";
import { sameOrigin, webUrl } from "../src/web.ts";
import { localHost } from "../src/host.ts";

/** Just enough Harness for the agent port: one active ticket, and a record of what reached it. */
function fakeHarness(dev: object | null = { ssh: "aw-dev.exe.xyz", userHome: "/home/exedev", node: "node" }) {
  const calls: string[] = [];
  const h = {
    cfg: { agentPort: 0, dev },
    host: localHost,
    store: { activeTickets: () => [{ identifier: "TF-1" }], getTicket: () => undefined, log() {} },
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

test("Mac mode agents keep ship and deploy; on the dev VM they are refused", async () => {
  assert.deepEqual(agentCommands(true), AGENT_COMMANDS);
  assert.deepEqual([...agentCommands(false)].sort(), [...AGENT_COMMANDS, "ship", "deploy"].sort());

  const mac = fakeHarness(null);
  const m = await listen(mac.h);
  try {
    assert.deepEqual((await call(m.port, "POST", "/cmd", { cmd: "ship", ticket: "TF-1", args: [] })).body, { ok: true, message: "shipped" });
    assert.deepEqual((await call(m.port, "POST", "/cmd", { cmd: "deploy", ticket: "TF-1", args: [] })).body, { ok: true, message: "deployed" });
    for (const cmd of ["abandon", "ship-override", "review-again"]) assert.equal((await call(m.port, "POST", "/cmd", { cmd, ticket: "TF-1", args: ["why"] })).code, 403, cmd);
    assert.deepEqual(mac.calls, ["ship TF-1", "deploy TF-1"]);
  } finally {
    m.server.close();
  }

  const dev = fakeHarness();
  const d = await listen(dev.h);
  try {
    assert.equal((await call(d.port, "POST", "/cmd", { cmd: "ship", ticket: "TF-1", args: [] })).code, 403);
    assert.equal((await call(d.port, "POST", "/cmd", { cmd: "deploy", ticket: "TF-1", args: [] })).code, 403);
    assert.deepEqual(dev.calls, []);
  } finally {
    d.server.close();
  }
});

test("the brief on the dev VM never tells the agent to ship or ask for a deploy", () => {
  const a: any = {
    ticket: { identifier: "TF-1", branch: "b", worktree: "/w" },
    issue: { identifier: "TF-1", title: "t", url: "u", description: "d" },
    comments: [],
    project: { repo: "/r", linearProject: "P", baseBranch: "main" },
    siblings: [],
  };
  for (const hasDeploy of [true, false]) {
    const remote = buildBrief({ ...a, hasDeploy, remote: true });
    assert.doesNotMatch(remote, /harness ship|harness deploy`/);
    assert.match(remote, /Shipping is Michael's alone/);
    assert.match(remote, /ship button on the Agent Works board/);
    const mac = buildBrief({ ...a, hasDeploy, remote: false });
    assert.match(mac, /Run `harness ship` \*\*only\*\* when the user explicitly tells you/);
    assert.equal(/`harness deploy` — ask for the deploy slot/.test(mac), hasDeploy);
  }
  assert.match(buildBrief({ ...a, hasDeploy: true, remote: true }), /To redeploy when the user asks: commit the change/);
});

test("the brief on the dev VM points the agent at the shared Playwright install", () => {
  const a: any = {
    ticket: { identifier: "TF-1", branch: "b", worktree: "/w" },
    issue: { identifier: "TF-1", title: "t", url: "u", description: "d" },
    comments: [],
    project: { repo: "/r", linearProject: "P", baseBranch: "main" },
    siblings: [],
    hasDeploy: true,
  };
  const dev = buildBrief({ ...a, remote: true, browserTools: "/home/exedev/.agent-works/tools/playwright" });
  assert.match(dev, /imports `chromium` from `\/home\/exedev\/\.agent-works\/tools\/playwright\/node_modules\/playwright\/index\.mjs`/);
  assert.match(dev, /Don't install Playwright, browsers or system packages yourself/);
  assert.match(dev, /other worktrees\.\n- Browser checks:[\s\S]*yourself\.\n\n## Sibling work/);
  const mac = buildBrief({ ...a, remote: false });
  assert.match(buildBrief({ ...a, remote: true, reviewed: true }), /two independent reviewers/i);
  assert.doesNotMatch(dev, /independent reviewers/i);
  assert.doesNotMatch(mac, /Browser checks/);
  assert.match(mac, /other worktrees\.\n\n## Sibling work/);
});

test("keyless board routes: only this machine's own tools", () => {
  const req = (remoteAddress: string, host: string) => ({ socket: { remoteAddress }, headers: { host } }) as any;
  assert.equal(fromThisMachine(req("203.0.113.9", "127.0.0.1:7878"), 7878), false);
  assert.equal(fromThisMachine(req("127.0.0.1", "aw-control.exe.xyz"), 7878), false);
  assert.equal(fromThisMachine(req("127.0.0.1", "127.0.0.1:7878"), 7878), true);
  assert.equal(fromThisMachine(req("127.0.0.1", "localhost:7878"), 7878), true);
  assert.equal(fromThisMachine(req("::1", "127.0.0.1:7878"), 7878), true);
  assert.equal(fromThisMachine(req("::ffff:127.0.0.1", "localhost:7878"), 7878), true);
  assert.equal(fromThisMachine(req("::ffff:10.0.0.5", "127.0.0.1:7878"), 7878), false);
  // A proxy on this machine forwarding someone else's request is not this machine's own tools.
  for (const hdr of ["x-forwarded-for", "x-forwarded-host", "x-forwarded-proto"]) {
    const r = { socket: { remoteAddress: "127.0.0.1" }, headers: { host: "127.0.0.1:7878", [hdr]: "x" } } as any;
    assert.equal(fromThisMachine(r, 7878), false, hdr);
  }
});

test("the board port no longer takes hooks (session events replace them)", async () => {
  for (const dev of [null, { ssh: "aw-dev.exe.xyz", userHome: "/home/exedev", node: "node" }]) {
    const { h, calls } = fakeHarness(dev);
    (h.cfg as any).publicHost = null;
    const server = createServer(boardHandler(h as any, "k"));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as any).port;
    (h.cfg as any).port = port;
    try {
      assert.equal((await call(port, "POST", "/hook", { ticket: "TF-1", event: "Stop", payload: {} })).code, 404);
      assert.deepEqual(calls, []);
    } finally {
      server.close();
    }
  }
});

test("agent port: only agent commands on an active ticket", async () => {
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
      assert.equal(r.code, 404, `${method} ${path}`);
    }

    const ok = await call(port, "POST", "/cmd", { cmd: "note", ticket: "TF-1", args: ["hello", "there"], fromAgent: true });
    assert.equal(ok.code, 200);
    assert.deepEqual(ok.body, { ok: true, message: "noted" });

    assert.equal((await call(port, "POST", "/cmd", { cmd: "note", ticket: "XX-9", args: ["x"] })).code, 403);
    assert.equal((await call(port, "POST", "/cmd", { cmd: "note", args: ["x"] })).code, 403);

    // The agent port no longer serves /hook: session events replace Claude's hooks.
    assert.equal((await call(port, "POST", "/hook", { ticket: "TF-1", event: "Stop", payload: {} })).code, 404);

    // Not from this machine's own tools: a rebound DNS name, or a browser page posting cross-site.
    assert.equal((await call(port, "POST", "/cmd", { cmd: "note", ticket: "TF-1", args: ["x"] }, { host: `evil.example:${port}` })).code, 403);
    assert.equal((await call(port, "POST", "/cmd", { cmd: "note", ticket: "TF-1", args: ["x"] }, { origin: "https://evil.example" })).code, 403);
    assert.equal((await call(port, "POST", "/cmd", { cmd: "note", ticket: "TF-1", args: ["y"] }, { host: `localhost:${port}` })).code, 200);

    assert.deepEqual(calls, ["note TF-1 hello there", "note TF-1 y"]);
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

class FakeChild extends EventEmitter {
  killed = false;
  stderr = new EventEmitter();
  kill() {
    this.killed = true;
    queueMicrotask(() => this.emit("exit", null, "SIGTERM"));
    return true;
  }
}

test("superviseTunnel restarts ssh after it exits and calls onUp once the tunnel holds", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const spawned: { cmd: string; args: string[]; child: FakeChild }[] = [];
    const spawn = ((cmd: string, args: string[]) => {
      const child = new FakeChild();
      spawned.push({ cmd, args, child });
      return child;
    }) as any;
    let ups = 0;
    const t = superviseTunnel({ dest: "aw-dev.exe.xyz", agentPort: 7879, runnerPort: 7880, spawn, log: () => {}, onUp: async () => void ups++ });

    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].cmd, "ssh");
    assert.deepEqual(spawned[0].args, [
      "-N",
      "-o", "ExitOnForwardFailure=yes",
      "-o", "ServerAliveInterval=15",
      "-o", "ConnectTimeout=10",
      "-o", "BatchMode=yes",
      "-R", "127.0.0.1:7879:127.0.0.1:7879",
      // the runner service on dev, reached from control on loopback only
      "-L", "127.0.0.1:7880:127.0.0.1:7880",
      "aw-dev.exe.xyz",
    ]);
    assert.ok(!spawned[0].args.some((a) => /ControlMaster|ControlPath/.test(a)));

    // Exits at once (forward refused): no onUp, and a retry 5 s later.
    spawned[0].child.emit("exit", 255, null);
    mock.timers.tick(3000);
    assert.equal(ups, 0);
    mock.timers.tick(1999);
    assert.equal(spawned.length, 1);
    mock.timers.tick(1);
    assert.equal(spawned.length, 2);

    // Still running 3 s after start: the tunnel is up.
    mock.timers.tick(3000);
    assert.equal(ups, 1);

    // Dropped later: restart, and onUp again once it holds.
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
