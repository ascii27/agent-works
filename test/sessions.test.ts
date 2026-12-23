import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeQuery } from "./fake-query.ts";
import { SessionRunner, type SessionEvent, type StartOpts } from "../src/sessions.ts";

function setup(extra: { tokenFile?: string; logFile?: string; memoryLimit?: number; maxLogBytes?: number; keepLogs?: number; tailBytes?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sessions-"));
  const { f, query } = fakeQuery();
  const logFile = extra.logFile ?? join(dir, "events.jsonl");
  const r = new SessionRunner({ logFile, query, tokenFile: extra.tokenFile, memoryLimit: extra.memoryLimit, maxLogBytes: extra.maxLogBytes, keepLogs: extra.keepLogs, tailBytes: extra.tailBytes });
  return { dir, f, query, r, logFile };
}

const opts = (o: Partial<StartOpts> = {}): StartOpts => ({
  id: "ASC-1", sessionId: "11111111-1111-1111-1111-111111111111", resume: false,
  cwd: "/tmp", prompt: "go", settingsPath: "/tmp/settings.json", permissionMode: "default", env: {}, ...o,
});

// Wait until the log holds an event matching `pred`.
async function until(r: SessionRunner, pred: (e: SessionEvent) => boolean): Promise<SessionEvent> {
  for (let i = 0; i < 50; i++) {
    const hit = (await r.events(0, 0)).find(pred);
    if (hit) return hit;
    await new Promise((res) => setTimeout(res, 5));
  }
  throw new Error("event never arrived");
}
const settle = () => new Promise((res) => setTimeout(res, 10));

test("start sends the kickoff prompt and logs sdk events with increasing seq", async () => {
  const { f, r } = setup();
  await r.start(opts());
  assert.deepEqual(await r.list(), { "ASC-1": "running" });
  f.emit({ type: "system", subtype: "init" });
  f.emit({ type: "result", subtype: "success" });
  await until(r, (e) => e.kind === "sdk" && e.msg.type === "result");
  const evs = await r.events(0, 0);
  assert.deepEqual(evs.map((e) => [e.seq, e.kind, e.id, e.kind === "sdk" ? e.msg.type : ""]), [
    [1, "sdk", "ASC-1", "user"], // the kickoff prompt, logged as it was pushed
    [2, "sdk", "ASC-1", "system"],
    [3, "sdk", "ASC-1", "result"],
  ]);
  assert.deepEqual(await r.list(), { "ASC-1": "idle" });
  assert.deepEqual(f.received, [{ type: "user", message: { role: "user", content: "go" }, parent_tool_use_id: null, session_id: opts().sessionId }]);
  assert.equal(f.options.sessionId, opts().sessionId);
  assert.equal(f.options.resume, undefined);
  assert.equal(f.options.settings, "/tmp/settings.json");
  assert.deepEqual(f.options.settingSources, ["user", "project", "local"]);
  await r.stop("ASC-1");
});

test("resume passes resume and sends no prompt", async () => {
  const { f, r } = setup();
  await r.start(opts({ resume: true, prompt: undefined, appendSystemPrompt: "extra" }));
  await settle();
  assert.equal(f.options.resume, opts().sessionId);
  assert.equal(f.options.sessionId, undefined);
  assert.deepEqual(f.options.systemPrompt, { type: "preset", preset: "claude_code", append: "extra" });
  assert.deepEqual(f.received, []);
  await r.stop("ASC-1");
});

test("canUseTool becomes an ask; answer resolves it once", async () => {
  const { f, r } = setup();
  await r.start(opts());
  const result = f.ask("Bash", { command: "ls" });
  const ask = await until(r, (e) => e.kind === "ask");
  assert.ok(ask.kind === "ask");
  assert.equal(ask.tool, "Bash");
  assert.deepEqual(ask.input, { command: "ls" });
  assert.ok(ask.requestId);
  assert.equal(await r.answer("ASC-1", ask.requestId, { behavior: "allow" }), true);
  assert.deepEqual(await result, { behavior: "allow", updatedInput: { command: "ls" } });
  const done = await until(r, (e) => e.kind === "ask-resolved");
  assert.ok(done.kind === "ask-resolved" && done.requestId === ask.requestId && done.seq > ask.seq);
  assert.equal(await r.answer("ASC-1", ask.requestId, { behavior: "allow" }), false);
  await r.stop("ASC-1");
});

test("an allow's updatedInput is merged over the original input (AskUserQuestion keeps its metadata)", async () => {
  const { f, r } = setup();
  await r.start(opts());
  const questions = [{ question: "Which?", options: [{ label: "A" }] }];
  const result = f.ask("AskUserQuestion", { questions, metadata: { source: "x" } });
  const ask = await until(r, (e) => e.kind === "ask");
  assert.ok(ask.kind === "ask");
  assert.equal(await r.answer("ASC-1", ask.requestId, { behavior: "allow", updatedInput: { answers: { "Which?": "A" } } }), true);
  assert.deepEqual(await result, { behavior: "allow", updatedInput: { questions, metadata: { source: "x" }, answers: { "Which?": "A" } } });
  await r.stop("ASC-1");
});

test("stop denies pending asks", async () => {
  const { f, r } = setup();
  await r.start(opts());
  const result = f.ask("Bash", { command: "rm" });
  await until(r, (e) => e.kind === "ask");
  await r.stop("ASC-1");
  assert.deepEqual(await result, { behavior: "deny", message: "Session stopped" });
  await until(r, (e) => e.kind === "exited");
  assert.deepEqual(await r.list(), { "ASC-1": "exited" });
});

test("messages during a turn queue in order", async () => {
  const { f, r } = setup();
  await r.start(opts());
  assert.deepEqual(await r.list(), { "ASC-1": "running" });
  await r.send("ASC-1", "one");
  await r.send("ASC-1", "two");
  await settle();
  assert.deepEqual(f.received.map((m) => m.message.content), ["go", "one", "two"]);
  await r.interrupt("ASC-1");
  assert.equal(f.interrupted, 1);
  await r.stop("ASC-1");
});

test("the start prompt and every send are logged as pushed user messages, in order", async () => {
  const { r } = setup();
  await r.start(opts());
  await r.send("ASC-1", "[harness] your turn");
  await r.send("ASC-1", "fix the typo");
  const pushed = (await r.events(0, 0)).filter((e) => e.kind === "sdk" && e.msg.pushed);
  assert.deepEqual(
    pushed.map((e) => (e.kind === "sdk" ? [e.msg.type, e.msg.message.role, e.msg.message.content] : [])),
    [
      ["user", "user", "go"],
      ["user", "user", "[harness] your turn"],
      ["user", "user", "fix the typo"],
    ],
  );
  const seqs = pushed.map((e) => e.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
  assert.equal(new Set(seqs).size, 3);
  await r.stop("ASC-1");
});

test("a resumed session logs no pushed prompt", async () => {
  const { r } = setup();
  await r.start(opts({ resume: true, prompt: undefined }));
  await settle();
  assert.equal((await r.events(0, 0)).filter((e) => e.kind === "sdk" && e.msg.pushed).length, 0);
  await r.stop("ASC-1");
});

test("the env has the OAuth token and no API key", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sessions-tok-"));
  const tokenFile = join(dir, "token");
  writeFileSync(tokenFile, "tok\n");
  const prev = process.env.ANTHROPIC_API_KEY;
  const prevAuth = process.env.ANTHROPIC_AUTH_TOKEN;
  process.env.ANTHROPIC_API_KEY = "sk-secret";
  process.env.ANTHROPIC_AUTH_TOKEN = "auth-secret";
  try {
    const { f, r } = setup({ tokenFile });
    await r.start(opts({ env: { FOO: "bar", ANTHROPIC_API_KEY: "sk-2", ANTHROPIC_AUTH_TOKEN: "auth-2" } }));
    assert.equal(f.options.env.CLAUDE_CODE_OAUTH_TOKEN, "tok");
    assert.equal(f.options.env.ANTHROPIC_API_KEY, undefined);
    assert.equal(f.options.env.ANTHROPIC_AUTH_TOKEN, undefined);
    assert.equal(f.options.env.FOO, "bar");
    await r.stop("ASC-1");
  } finally {
    if (prev === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prev;
    if (prevAuth === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN; else process.env.ANTHROPIC_AUTH_TOKEN = prevAuth;
  }
});

test("a crashed query logs exited with the error and lists exited", async () => {
  const { f, r } = setup();
  await r.start(opts());
  f.fail(new Error("boom"));
  const ex = await until(r, (e) => e.kind === "exited");
  assert.ok(ex.kind === "exited" && ex.error?.includes("boom"));
  assert.deepEqual(await r.list(), { "ASC-1": "exited" });
});

test("events(after, waitMs) waits for the next event", async () => {
  const { f, r } = setup();
  await r.start(opts({ prompt: undefined })); // no kickoff, so the log starts empty
  const t0 = Date.now();
  assert.deepEqual(await r.events(0, 30), []);
  assert.ok(Date.now() - t0 >= 25);
  const waiting = r.events(0, 5000);
  setTimeout(() => f.emit({ type: "assistant" }), 10);
  const t1 = Date.now();
  const evs = await waiting;
  assert.equal(evs.length, 1);
  assert.ok(Date.now() - t1 < 1000);
  await r.stop("ASC-1");
});

test("seq continues after a restart", async () => {
  const first = setup();
  await first.r.start(opts());
  first.f.emit({ type: "system", subtype: "init" });
  first.f.emit({ type: "result", subtype: "success" });
  await until(first.r, (e) => e.kind === "sdk" && e.msg.type === "result");
  await first.r.stop("ASC-1");
  const before = await first.r.events(0, 0);
  const last = before[before.length - 1].seq;

  const second = setup({ logFile: first.logFile });
  assert.deepEqual(await second.r.events(0, 0), before);
  await second.r.start(opts({ id: "ASC-2" }));
  second.f.emit({ type: "system", subtype: "init" });
  const next = await until(second.r, (e) => e.id === "ASC-2");
  assert.equal(next.seq, last + 1);
  assert.deepEqual((await second.r.events(last, 0)).map((e) => e.seq), [last + 1]);
  await second.r.stop("ASC-2");
});

test("events older than the memory window come from disk, bounded per call", async () => {
  const { f, r } = setup({ memoryLimit: 3 });
  await r.start(opts());
  for (let i = 1; i <= 6; i++) f.emit({ type: "assistant", n: i });
  while (!(await r.events(5, 200)).length); // seq 6 has arrived
  assert.deepEqual((await r.events(0, 0)).map((e) => e.seq), [1, 2, 3]);
  assert.deepEqual((await r.events(1, 0)).map((e) => e.seq), [2, 3, 4]);
  assert.deepEqual((await r.events(3, 0)).map((e) => e.seq), [4, 5, 6]);
  await r.stop("ASC-1");
});

test("a restarted runner closes the previous process's asks and sessions", async () => {
  const a = setup();
  await a.r.start(opts());
  a.f.ask("Bash", { command: "ls" });
  const ask = await until(a.r, (e) => e.kind === "ask");
  assert.ok(ask.kind === "ask");

  const b = setup({ logFile: a.logFile });
  const tail = (await b.r.events(ask.seq, 0)).map((e) => ({ kind: e.kind, id: e.id, ...("requestId" in e ? { requestId: e.requestId } : {}), ...("error" in e ? { error: e.error } : {}) }));
  assert.deepEqual(tail, [
    { kind: "ask-resolved", id: "ASC-1", requestId: ask.requestId },
    { kind: "exited", id: "ASC-1", error: "runner restarted" },
  ]);
  assert.deepEqual(await b.r.list(), {});
  // a third runner finds nothing left open
  const c = setup({ logFile: a.logFile });
  assert.equal((await c.r.events(0, 0)).length, (await b.r.events(0, 0)).length);
  await a.r.stop("ASC-1");
});

test("the env carries none of the daemon's secrets", async () => {
  const secrets = { LINEAR_API_KEY: "lin", HERMES_API_KEY: "her", AGENT_WORKS_SLACK_BOT_TOKEN: "xoxb", AGENT_WORKS_WEB_KEY: "web" };
  const prev = Object.fromEntries(Object.keys(secrets).map((k) => [k, process.env[k]]));
  Object.assign(process.env, secrets);
  try {
    const { f, r } = setup();
    await r.start(opts({ env: { FOO: "bar", AGENT_WORKS_X: "y" } }));
    for (const k of [...Object.keys(secrets), "AGENT_WORKS_X"]) assert.equal(f.options.env[k], undefined, k);
    assert.equal(f.options.env.FOO, "bar");
    assert.ok(f.options.env.PATH, "the rest of the environment is kept");
    await r.stop("ASC-1");
  } finally {
    for (const [k, v] of Object.entries(prev)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

test("two concurrent starts for one ticket leave one live query; the first is stopped", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sessions-"));
  const made: { closed: boolean }[] = [];
  const query = (() => {
    const q = { closed: false };
    made.push(q);
    let end: () => void;
    const ended = new Promise<void>((r) => (end = r));
    // oxlint-disable-next-line require-yield -- a session that never says anything
    async function* gen() { await ended; }
    return Object.assign(gen(), { interrupt: async () => {}, close: () => { q.closed = true; end(); } });
  }) as any;
  const r = new SessionRunner({ logFile: join(dir, "events.jsonl"), query });
  await Promise.all([r.start(opts()), r.start(opts())]);
  assert.equal(made.length, 2);
  assert.deepEqual(made.map((q) => q.closed), [true, false]);
  assert.deepEqual(await r.list(), { "ASC-1": "running" });
  await r.stop("ASC-1");
  assert.deepEqual(made.map((q) => q.closed), [true, true]);
});

const logged = (dir: string) => readdirSync(dir).filter((f) => f.startsWith("events")).sort();
const firstSeq = (file: string) => JSON.parse(readFileSync(file, "utf8").split("\n")[0]).seq;

test("the log rotates past maxLogBytes, keeps seq continuous and only the newest rotated files", async () => {
  const { f, r, dir } = setup({ maxLogBytes: 400, keepLogs: 2, memoryLimit: 4 });
  await r.start(opts({ prompt: undefined }));
  for (let i = 1; i <= 40; i++) f.emit({ type: "assistant", n: i });
  while (!(await r.events(39, 200)).length); // seq 40 has arrived
  const files = logged(dir);
  assert.ok(files.includes("events.jsonl"));
  const rotated = files.filter((x) => x !== "events.jsonl");
  assert.equal(rotated.length, 2, files.join());
  for (const x of rotated) assert.equal(x, `events.${firstSeq(join(dir, x))}.jsonl`);
  // Every kept file runs on from the one before.
  const kept = [...rotated.map((x) => join(dir, x)).sort((a, b) => firstSeq(a) - firstSeq(b)), join(dir, "events.jsonl")];
  const seqs = kept.flatMap((x) => readFileSync(x, "utf8").trim().split("\n").map((l) => JSON.parse(l).seq));
  assert.deepEqual(seqs, Array.from({ length: seqs.length }, (_, i) => seqs[0] + i));
  assert.equal(seqs.at(-1), 40);
  // Older than anything kept: from the oldest kept event, bounded per call.
  const oldest = seqs[0];
  assert.ok(oldest > 1);
  assert.deepEqual((await r.events(0, 0)).map((e) => e.seq), [oldest, oldest + 1, oldest + 2, oldest + 3]);
  // Catch-up across a file boundary.
  const boundary = firstSeq(kept[1]);
  assert.deepEqual((await r.events(boundary - 2, 0)).map((e) => e.seq), [boundary - 1, boundary, boundary + 1, boundary + 2]);
  await r.stop("ASC-1");
});

test("a restarted runner reads only the log's tail, carries seq on and closes what the tail leaves open", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sessions-"));
  const logFile = join(dir, "events.jsonl");
  const line = (seq: number, id: string, body: Record<string, unknown>) => JSON.stringify({ seq, at: 1, id, ...body }) + "\n";
  // An ask of a session long gone (beyond the tail: taken as closed), lots of filler, then an open ask.
  let text = line(1, "OLD-1", { kind: "ask", requestId: "old", tool: "Bash", input: {} });
  for (let seq = 2; seq < 2000; seq++) text += line(seq, "FILL-1", { kind: "sdk", msg: { type: "assistant", pad: "x".repeat(100) } });
  text += line(2000, "ASC-1", { kind: "ask", requestId: "new", tool: "Bash", input: {} });
  writeFileSync(logFile, text.slice(0, -1) + "\n" + '{"seq":2001,"at":1,"id":"ASC-1","ki'); // a torn last line
  const { query } = fakeQuery();
  const r = new SessionRunner({ logFile, query, tailBytes: 20_000, memoryLimit: 50 });
  const tail = (await r.events(2000, 0)).map((e) => [e.seq, e.kind, e.id, "requestId" in e ? e.requestId : ""]);
  assert.deepEqual(tail, [
    [2001, "ask-resolved", "ASC-1", "new"],
    [2002, "exited", "FILL-1", ""],
    [2003, "exited", "ASC-1", ""],
  ].sort((a, b) => (a[0] as number) - (b[0] as number)) as any);
  assert.ok(!readFileSync(logFile, "utf8").includes('"kind":"ask-resolved","requestId":"old"'), "the old ask, beyond the tail, is taken as closed");
  assert.equal(readFileSync(logFile, "utf8").split("\n").filter((l) => l.includes('"ask-resolved"')).length, 1);
});

test("a restarted runner finds seq in the newest rotated file when the active log is gone", async () => {
  const { f, r, dir, logFile } = setup({ maxLogBytes: 300, keepLogs: 3 });
  await r.start(opts({ prompt: undefined }));
  for (let i = 1; i <= 10; i++) f.emit({ type: "assistant", n: i });
  await until(r, (e) => e.kind === "sdk" && e.msg.n === 10);
  await r.stop("ASC-1");
  const last = Math.max(...readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l).seq));
  // Rotate by hand, as if the runner crashed right after a rotation.
  renameSync(logFile, join(dir, `events.${firstSeq(logFile)}.jsonl`));
  const b = setup({ logFile, maxLogBytes: 300, keepLogs: 3 });
  await b.r.start(opts({ id: "ASC-2", prompt: "hi" }));
  const next = await until(b.r, (e) => e.id === "ASC-2");
  assert.equal(next.seq, last + 1);
  await b.r.stop("ASC-2");
});
