import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeConfig, type EvaConfig } from "../src/config.ts";
import type { Ticket } from "../src/store.ts";
import { AGENT_STOPPED_ALERT, EvaNotifier, addEvent, classify, digestMessage, sendToHermes, stillTrue, type EvaEvent } from "../src/eva.ts";

function ticket(patch: Partial<Ticket> = {}): Ticket {
  return {
    identifier: "ASC-1",
    linear_id: "l1",
    team_id: "team",
    project: "Agent Works",
    repo: "/r",
    title: "Do the thing",
    url: "https://linear.app/x/ASC-1",
    branch: "b",
    worktree: "/wt/ASC-1",
    state: "working",
    alert: null,
    busy: 1,
    ready: 0,
    session_id: "s",
    pr_number: null,
    pr_url: null,
    last_deployed_sha: null,
    deploy_url: null,
    pane_id: "%1",
    transcript_path: null,
    ask: null,
    last_pushed_sha: null,
    touched: "[]",
    desc_hash: null,
    note: null,
    queued_at: null,
    last_stop_at: null,
    created_at: 0,
    updated_at: 0,
    ...patch,
  };
}

const question = JSON.stringify({
  kind: "question",
  at: 0,
  questions: [{ question: "Which approach?", options: [{ label: "Simple", description: "do less" }, { label: "Full" }] }],
});

test("eva config: off without a url, defaults otherwise", () => {
  const off = normalizeConfig({ projects: { x: { repo: "/" } } });
  assert.equal(off.eva.url, null);
  const on = normalizeConfig({ projects: { x: { repo: "/" } }, eva: { url: " https://h.example/v1 " } });
  assert.deepEqual(on.eva, { enabled: true, url: "https://h.example/v1", model: "hermes-agent", settleSec: 60, sessionKey: "agent-works" });
});

test("classify: alerts and state changes become events; noise does not", () => {
  const busy = ticket();
  const q = classify(busy, ticket({ alert: "Has a question", ask: question }), 1);
  assert.equal(q?.kind, "question");
  assert.deepEqual(q?.detail, ["Q: Which approach?", "   1. Simple — do less", "   2. Full"]);

  const perm = classify(busy, ticket({ alert: "Needs permission to use Bash", ask: JSON.stringify({ kind: "permission", tool: "Bash", input: { command: "rm -rf build", description: "Clean build" }, at: 0 }) }), 1);
  assert.equal(perm?.kind, "permission");
  assert.match(perm!.detail[0], /Clean build: rm -rf build/);

  assert.equal(classify(busy, ticket({ alert: AGENT_STOPPED_ALERT, busy: 0 }), 1)?.kind, "waiting");
  assert.equal(classify(busy, ticket({ alert: "Claude session is not running (r to restart)" }), 1)?.kind, "attention");
  assert.equal(classify(ticket({ state: "starting" }), ticket({ state: "failed", alert: "Start failed: boom" }), 1)?.kind, "failed");

  const review = classify(ticket({ state: "deploying" }), ticket({ state: "verifying", deploy_url: "https://vm/", pr_url: "https://gh/pr/1" }), 1);
  assert.equal(review?.kind, "review");
  assert.match(review!.summary, /deployed at https:\/\/vm\/, PR https:\/\/gh\/pr\/1/);
  assert.equal(classify(ticket({ state: "merging" }), ticket({ state: "verifying", note: "CI failed" }), 1)?.summary, "shipping stopped: CI failed");
  assert.equal(classify(ticket({ state: "merging" }), ticket({ state: "done", pr_url: "https://gh/pr/1" }), 1)?.kind, "merged");

  // Clearing an alert, the same alert again, or a restart from paused is not news.
  assert.equal(classify(ticket({ alert: AGENT_STOPPED_ALERT }), busy, 1), null);
  assert.equal(classify(ticket({ alert: AGENT_STOPPED_ALERT }), ticket({ alert: AGENT_STOPPED_ALERT, note: "x" }), 1), null);
  assert.equal(classify(ticket({ state: "paused" }), ticket({ state: "verifying" }), 1), null);
});

test("stillTrue and addEvent: answered questions drop, newer alerts replace older ones", () => {
  const q = classify(ticket(), ticket({ alert: "Has a question", ask: question }), 1)!;
  assert.equal(stillTrue(q, ticket({ alert: "Has a question" })), true);
  assert.equal(stillTrue(q, ticket()), false);
  assert.equal(stillTrue(q, undefined), false);

  const merged: EvaEvent = { ticket: "ASC-1", kind: "merged", summary: "merged", detail: [], alert: null, at: 1 };
  assert.equal(stillTrue(merged, ticket({ state: "done" })), true);

  const waiting = classify(ticket(), ticket({ alert: AGENT_STOPPED_ALERT }), 2)!;
  const other: EvaEvent = { ...waiting, ticket: "ASC-2" };
  const list = addEvent(addEvent(addEvent([q], other), merged), waiting);
  assert.deepEqual(list.map((e) => `${e.ticket} ${e.kind}`), ["ASC-2 waiting", "ASC-1 merged", "ASC-1 waiting"]);
});

test("digest: groups what's blocked, ready and FYI, and lists every agent", () => {
  const t1 = ticket({ alert: "Has a question", ask: question });
  const t2 = ticket({ identifier: "ASC-2", title: "Other", state: "verifying", busy: 0, deploy_url: "https://vm/" });
  const events = [classify(ticket(), t1, Date.now())!, classify(ticket({ identifier: "ASC-2", state: "deploying" }), t2, Date.now())!];
  const msg = digestMessage({ events, tickets: [t1, t2], lastWords: { "ASC-2": "Deployed; check the settings page." }, boardUrl: "http://127.0.0.1:7878/", at: Date.now() });
  assert.match(msg, /Blocked on Michael:\n- ASC-1 "Do the thing" \(Agent Works\) has a question/);
  assert.match(msg, /Q: Which approach\?/);
  assert.match(msg, /Ready for Michael to review:\n- ASC-2 "Other"/);
  assert.match(msg, /Agent's last message: "Deployed; check the settings page\."/);
  assert.match(msg, /All agents right now:\n- ASC-1 "Do the thing" \(Agent Works\): working — needs Michael: Has a question\n- ASC-2 "Other" \(Agent Works\): verifying/);
  assert.match(msg, /http:\/\/127\.0\.0\.1:7878\//);
  assert.match(msg, /eva-agent-works skill/);
  assert.doesNotMatch(msg, /FYI:/);
});

test("sendToHermes posts an OpenAI-style request with hermes' session headers", async () => {
  const cfg: EvaConfig = { enabled: true, url: "https://h.example/v1/", model: "hermes-agent", settleSec: 60, sessionKey: "agent-works" };
  let seen: { url: string; init: RequestInit } | null = null;
  const fake = (async (url: string, init: RequestInit) => {
    seen = { url, init };
    return new Response(JSON.stringify({ choices: [{ message: { content: " pinged Michael " } }] }), { status: 200 });
  }) as unknown as typeof fetch;
  const reply = await sendToHermes(cfg, "k", "hello", new Date(2026, 11, 2, 10).getTime(), fake);
  assert.equal(reply, "pinged Michael");
  assert.equal(seen!.url, "https://h.example/v1/chat/completions");
  const headers = seen!.init.headers as Record<string, string>;
  assert.equal(headers.Authorization, "Bearer k");
  assert.equal(headers["X-Hermes-Session-Key"], "agent-works");
  assert.equal(headers["X-Hermes-Session-Id"], "agent-works-2026-12-02");
  assert.deepEqual(JSON.parse(String(seen!.init.body)), { model: "hermes-agent", stream: false, messages: [{ role: "user", content: "hello" }] });

  const failing = (async () => new Response("no", { status: 401 })) as unknown as typeof fetch;
  await assert.rejects(sendToHermes(cfg, "k", "x", 0, failing), /HTTP 401/);
});

function harness(opts: { url?: string | null; key?: string } = {}) {
  const cfg: EvaConfig = { enabled: true, url: opts.url === undefined ? "https://h/v1" : opts.url, model: "m", settleSec: 60, sessionKey: "agent-works" };
  const rows = new Map<string, Ticket>();
  const timers: { fn: () => void; ms: number }[] = [];
  const sent: string[] = [];
  const logs: string[] = [];
  let release: () => void = () => {};
  let hold = false;
  const n = new EvaNotifier({
    cfg: () => cfg,
    apiKey: () => ("key" in opts ? opts.key : "k"),
    now: () => 1000,
    setTimer: (fn, ms) => (timers.push({ fn, ms }), timers.length),
    clearTimer: () => {},
    ticket: (id) => rows.get(id),
    tickets: () => [...rows.values()],
    lastWords: () => null,
    boardUrl: () => null,
    log: (_t, kind, detail) => logs.push(`${kind}: ${detail}`),
    fetch: (async (_u: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)).messages[0].content);
      if (hold) {
        hold = false;
        await new Promise<void>((r) => (release = r));
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
    }) as unknown as typeof fetch,
  });
  const change = (before: Ticket | undefined, after: Ticket) => {
    rows.set(after.identifier, after);
    n.onChange(before, after);
  };
  return { n, cfg, rows, timers, sent, logs, change, holdNext: () => (hold = true), release: () => release() };
}

test("notifier: settles into one digest, skips what's no longer true", async () => {
  const x = harness();
  x.change(ticket(), ticket({ alert: AGENT_STOPPED_ALERT }));
  x.change(ticket({ identifier: "ASC-2" }), ticket({ identifier: "ASC-2", alert: "Has a question", ask: question }));
  assert.equal(x.timers.length, 1, "one settle timer for the burst");
  assert.equal(x.timers[0].ms, 60_000);
  // Michael answers ASC-2 at the desk before the digest goes out.
  x.change(ticket({ identifier: "ASC-2", alert: "Has a question" }), ticket({ identifier: "ASC-2" }));
  await x.n.flush();
  assert.equal(x.sent.length, 1);
  assert.match(x.sent[0], /ASC-1 "Do the thing" \(Agent Works\) stopped and is waiting/);
  assert.doesNotMatch(x.sent[0], /Which approach/);
  assert.ok(x.logs.includes("eva-skipped: 1 event(s) no longer true"));
  assert.ok(x.logs.includes("eva-reply: ASC-1: ok"));

  // Nothing left to say: no second message.
  await x.n.flush();
  assert.equal(x.sent.length, 1);
});

test("notifier: one digest in flight; events meanwhile go out after it", async () => {
  const x = harness();
  x.change(ticket(), ticket({ alert: AGENT_STOPPED_ALERT }));
  x.holdNext();
  const first = x.n.flush();
  await new Promise((r) => setImmediate(r));
  x.change(ticket({ state: "merging" }), ticket({ state: "done" }));
  assert.equal(x.timers.length, 1, "no new timer while a digest is in flight");
  x.release();
  await first;
  assert.equal(x.timers.length, 2, "re-armed once the first digest finished");
  x.timers[1].fn();
  await x.n.flush();
  assert.equal(x.sent.length, 2);
  assert.match(x.sent[1], /FYI:\n- ASC-1 .* merged/);
});

test("notifier: off without a url or key", () => {
  for (const x of [harness({ url: null }), harness({ key: undefined })]) {
    x.change(ticket(), ticket({ alert: AGENT_STOPPED_ALERT }));
    assert.equal(x.timers.length, 0);
  }
  const x = harness();
  x.cfg.enabled = false;
  x.change(ticket(), ticket({ alert: AGENT_STOPPED_ALERT }));
  assert.equal(x.timers.length, 0);
});
