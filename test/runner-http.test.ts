import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { SessionRunner, type StartOpts } from "../src/sessions.ts";
import { remoteSessions, runnerServer } from "../src/runner-http.ts";
import { fakeQuery } from "./fake-query.ts";

const opts = (o: Partial<StartOpts> = {}): StartOpts => ({
  id: "ASC-1", sessionId: "11111111-1111-1111-1111-111111111111", resume: false,
  cwd: "/tmp", prompt: "go", settingsPath: "/tmp/settings.json", permissionMode: "default", env: {}, ...o,
});

async function setup(clientToken = "secret") {
  const dir = mkdtempSync(join(tmpdir(), "runner-http-"));
  const { f, query } = fakeQuery();
  const r = new SessionRunner({ logFile: join(dir, "events.jsonl"), query });
  const server = runnerServer(r, "secret");
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
  const port = (server.address() as AddressInfo).port;
  const tokenFile = join(dir, "token");
  writeFileSync(tokenFile, clientToken + "\n");
  const client = remoteSessions({ baseUrl: `http://127.0.0.1:${port}`, tokenFile });
  return { f, r, server, port, client, tokenFile, close: () => { server.closeAllConnections(); server.close(); } };
}

test("every route round-trips through remoteSessions", async () => {
  const t = await setup();
  try {
    await t.client.start(opts());
    t.f.emit({ type: "system", subtype: "init" });
    const evs = await t.client.events(0, 2000);
    // The kickoff prompt (logged as pushed), then the init.
    assert.deepEqual(evs.map((e) => [e.kind, e.id, e.kind === "sdk" ? e.msg.type : ""]), [
      ["sdk", "ASC-1", "user"],
      ["sdk", "ASC-1", "system"],
    ]);
    assert.deepEqual(await t.client.list(), { "ASC-1": "running" });
    await t.client.send("ASC-1", "more");
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(t.f.received.map((m) => m.message.content), ["go", "more"]);
    const result = t.f.ask("Bash", { command: "ls" });
    const ask = (await t.client.events(1, 2000)).find((e) => e.kind === "ask");
    assert.ok(ask && ask.kind === "ask");
    assert.equal(await t.client.answer("ASC-1", ask.requestId, { behavior: "allow" }), true);
    assert.deepEqual(await result, { behavior: "allow", updatedInput: { command: "ls" } });
    assert.equal(await t.client.answer("ASC-1", ask.requestId, { behavior: "allow" }), false);
    await t.client.interrupt("ASC-1");
    assert.equal(t.f.interrupted, 1);
    await t.client.stop("ASC-1");
    assert.deepEqual(await t.client.list(), { "ASC-1": "exited" });
  } finally { t.close(); }
});

test("wrong or missing token is 401 and the client throws \"runner refused the token\"", async () => {
  const t = await setup("wrong");
  try {
    await assert.rejects(t.client.list(), /runner refused the token/);
    await assert.rejects(t.client.events(0, 0), /runner refused the token/);
    const none = await fetch(`http://127.0.0.1:${t.port}/sessions`);
    assert.equal(none.status, 401);
    const longer = await fetch(`http://127.0.0.1:${t.port}/sessions`, { headers: { authorization: "Bearer secretsecret" } });
    assert.equal(longer.status, 401);
    const ok = await fetch(`http://127.0.0.1:${t.port}/sessions`, { headers: { authorization: "Bearer secret" } });
    assert.equal(ok.status, 200);
  } finally { t.close(); }
});

test("a bad ticket id is 400", async () => {
  const t = await setup();
  try {
    const res = await fetch(`http://127.0.0.1:${t.port}/sessions/asc-1/stop`, { method: "POST", headers: { authorization: "Bearer secret" } });
    assert.equal(res.status, 400);
    await assert.rejects(t.client.send("../x", "hi"));
  } finally { t.close(); }
});

test("the client throws \"runner unreachable\" when nothing listens", async () => {
  const t = await setup();
  t.close();
  await new Promise((r) => setTimeout(r, 20));
  await assert.rejects(t.client.list(), /runner unreachable/);
});

test("a malformed answer is 400 and leaves the ask pending; extra deny fields are dropped", async () => {
  const t = await setup();
  try {
    await t.client.start(opts());
    const result = t.f.ask("Bash", { command: "ls" });
    const ask = (await t.client.events(0, 2000)).find((e) => e.kind === "ask");
    assert.ok(ask && ask.kind === "ask");
    const post = (answer: unknown) => fetch(`http://127.0.0.1:${t.port}/sessions/ASC-1/answer`, {
      method: "POST", headers: { authorization: "Bearer secret" }, body: JSON.stringify({ requestId: ask.requestId, answer }),
    });
    for (const bad of [undefined, null, "allow", { behavior: "maybe" }, { behavior: "deny" }, { behavior: "allow", updatedInput: [1] }]) {
      assert.equal((await post(bad)).status, 400);
    }
    assert.equal(await t.client.answer("ASC-1", ask.requestId, { behavior: "deny", message: "no", updatedPermissions: [1], interrupt: true } as any), true);
    assert.deepEqual(await result, { behavior: "deny", message: "no" });
  } finally { t.close(); }
});

test("a long multi-byte message round-trips byte for byte", async () => {
  const t = await setup();
  try {
    const text = "— …é日本 ".repeat(40000);
    await t.client.start(opts({ prompt: text }));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(t.f.received[0].message.content, text);
  } finally { t.close(); }
});
