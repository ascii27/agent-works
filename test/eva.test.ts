import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeConfig, type SlackConfig } from "../src/config.ts";
import type { Ticket } from "../src/store.ts";
import {
  AGENT_STOPPED_ALERT,
  EvaInbox,
  EvaNotifier,
  STATUS_REQUEST,
  addEvent,
  allowOnceOption,
  askRef,
  CUT_MARK,
  LAST_WORDS_MAX,
  classify,
  clipEnds,
  denyOption,
  fullLastWords,
  heartbeatDue,
  parseDirectives,
  phase,
  progressEvent,
  shipRef,
  splitText,
  statusSnapshot,
  stillTrue,
  ticketMessage,
  type AgentControls,
  type EvaEvent,
} from "../src/eva.ts";
import { REVIEW_ERROR_ALERT } from "../src/reviews.ts";
import { SocketMode, checkSlack, decodeSlackText, readFrame, type SlackMessage } from "../src/slack.ts";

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
    deploy_result: null,
    review: null,
    pane_id: "%1",
    transcript_path: null,
    ask: null,
    denied: null,
    slack_ts: null,
    slack_ask_ref: null,
    slack_posted_at: null,
    last_pushed_sha: null,
    touched: "[]",
    deployable: 0,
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

test("slack config: off without a channel, defaults otherwise", () => {
  const off = normalizeConfig({ projects: { x: { repo: "/" } } });
  assert.equal(off.slack.channel, null);
  const on = normalizeConfig({ projects: { x: { repo: "/" } }, slack: { channel: " C1 ", eva: "UEVA", michael: "UMIKE" } });
  assert.deepEqual(on.slack, { enabled: true, channel: "C1", eva: "UEVA", michael: "UMIKE", settleSec: 60, progressMin: 5 });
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
  assert.equal(classify(busy, ticket({ alert: "Claude session is not running (Restart on the board)" }), 1)?.kind, "attention");
  assert.equal(classify(ticket({ state: "starting" }), ticket({ state: "failed", alert: "Start failed: boom" }), 1)?.kind, "failed");

  const review = classify(ticket({ state: "deploying" }), ticket({ state: "verifying", deploy_url: "https://vm/", pr_url: "https://gh/pr/1" }), 1);
  assert.equal(review?.kind, "review");
  assert.match(review!.summary, /deployed at https:\/\/vm\/, PR https:\/\/gh\/pr\/1/);
  assert.deepEqual(review!.detail, []);
  const withResult = classify(ticket({ state: "deploying" }), ticket({ state: "verifying", deploy_url: "https://vm/", deploy_result: "healthz build 2s old; rsync dry run clean" }), 1);
  assert.deepEqual(withResult!.detail, ["Deploy: healthz build 2s old; rsync dry run clean"]);
  const skipped = classify(ticket({ state: "waiting_deploy" }), ticket({ state: "verifying", deploy_result: "No deploy needed: docs only" }), 1);
  assert.deepEqual(skipped!.detail, ["Deploy: No deploy needed: docs only"]);
  // A failed deploy is an alert that wakes Eva, not a review.
  assert.equal(classify(ticket({ state: "deploying" }), ticket({ state: "deploying", alert: "Deploy failed: no SSH access" }), 1)?.kind, "attention");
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

const permission = JSON.stringify({ kind: "permission", tool: "Bash", input: { command: "npm install x" }, at: 5 });

test("askRef: short, stable, and different per prompt", () => {
  const q = askRef(question)!;
  assert.match(q, /^q[0-9a-f]{5}$/);
  assert.equal(askRef(question), q);
  assert.match(askRef(permission)!, /^p[0-9a-f]{5}$/);
  assert.notEqual(askRef(JSON.stringify({ ...JSON.parse(question), at: 1 })), q);
  assert.equal(askRef(null), null);
  assert.equal(askRef("not json"), null);
});

test("ticketMessage: mentions Eva, says what happened and how to answer", () => {
  const t = ticket({ alert: "Has a question", ask: question });
  const e = classify(ticket(), t, 1)!;
  const msg = ticketMessage({ ticket: t, events: [e], lastWords: null, eva: "UEVA" });
  const ref = askRef(question);
  assert.match(msg, /^<@UEVA> \*ASC-1\* has a question/);
  assert.match(msg, /Q: Which approach\?\n {3}1\. Simple — do less\n {3}2\. Full/);
  assert.match(msg, new RegExp(`\\[\\[answer N #${ref}\\]\\]`));

  const p = ticket({ alert: "Needs permission", ask: permission });
  assert.match(ticketMessage({ ticket: p, events: [classify(ticket(), p, 1)!], lastWords: null, eva: "UEVA" }), /\[\[allow #p[0-9a-f]{5}\]\]/);

  const w = ticket({ alert: AGENT_STOPPED_ALERT });
  const wm = ticketMessage({ ticket: w, events: [classify(ticket(), w, 1)!], lastWords: "Done <b>&</b>", eva: "UEVA" });
  assert.match(wm, /Agent's last message: "Done &lt;b&gt;&amp;&lt;\/b&gt;"/);
  assert.match(wm, /\[\[tell: your words\]\]/);

  // A merge is FYI: no mention, no instructions.
  const m = ticket({ state: "done", pr_url: "https://gh/pr/1" });
  const mm = ticketMessage({ ticket: m, events: [classify(ticket({ state: "merging" }), m, 1)!], lastWords: null, eva: "UEVA" });
  assert.equal(mm, "*ASC-1* merged (https://gh/pr/1)");
});

test("parseDirectives: answers, permissions and messages; everything else is conversation", () => {
  assert.deepEqual(parseDirectives("Michael says blue. [[answer 2 #qABC12]]"), [{ kind: "answer", option: 2, text: undefined, ref: "qabc12" }]);
  assert.deepEqual(parseDirectives("[[answer #q1: make it green]] [[answer 1]]"), [
    { kind: "answer", option: undefined, text: "make it green", ref: "q1" },
    { kind: "answer", option: 1, text: undefined, ref: undefined },
  ]);
  assert.deepEqual(parseDirectives("`[[allow #p1]]`"), [{ kind: "allow", ref: "p1" }]);
  assert.deepEqual(parseDirectives("[[deny #p1: use pnpm]] [[deny]]"), [
    { kind: "deny", text: "use pnpm", ref: "p1" },
    { kind: "deny", text: undefined, ref: undefined },
  ]);
  assert.deepEqual(parseDirectives("[[tell: retry the CI fix\nthen stop]]"), [{ kind: "tell", text: "retry the CI fix\nthen stop" }]);
  assert.deepEqual(parseDirectives("[[ship]]"), [{ kind: "ship", ref: undefined }]);
  assert.deepEqual(parseDirectives("hello [[brightness 15]] there"), []);
  // Several options, for a question that takes several.
  assert.deepEqual(parseDirectives("[[answer 1, 3 #q1]] [[answer 2,1]]"), [
    { kind: "answer", options: [1, 3], text: undefined, ref: "q1" },
    { kind: "answer", options: [1, 2], text: undefined, ref: undefined },
  ]);
  assert.deepEqual(
    parseDirectives("[[answer]] [[answer 2: both]] [[allow 1]] [[tell]] [[answer 1,]] [[allow 1,2]] [[ship 1,2]] [[answer 1,2: x]]").map((d) => d.kind),
    ["malformed", "malformed", "malformed", "malformed", "malformed", "malformed", "malformed", "malformed"],
  );
});

test("permission options: allow means this once, never 'always'", () => {
  const choices = [
    { n: 1, label: "Yes" },
    { n: 2, label: "Yes, and always allow access to /x from this project" },
    { n: 3, label: "No" },
  ];
  assert.equal(allowOnceOption(choices), 1);
  assert.equal(denyOption(choices), 3);
  assert.equal(allowOnceOption([{ n: 1, label: "Yes, and don't ask again for npm" }, { n: 2, label: "No" }]), null);
  assert.equal(allowOnceOption([]), null);
});

function slack(opts: { channel?: string | null; token?: string } = {}) {
  const cfg: SlackConfig = { enabled: true, channel: opts.channel === undefined ? "C1" : opts.channel, eva: "UEVA", michael: "UMIKE", settleSec: 60, progressMin: 30 };
  const rows = new Map<string, Ticket>();
  const timers: { fn: () => void; ms: number }[] = [];
  const posts: { text: string; thread: string | null }[] = [];
  const logs: string[] = [];
  let release: () => void = () => {};
  let hold = false;
  let ts = 100;
  let clock = 1000;
  let words: string | null = null;
  let alive = true;
  const deps = {
    cfg: () => cfg,
    botToken: () => ("token" in opts ? opts.token : "xoxb"),
    now: () => clock,
    setTimer: (fn: () => void, ms: number) => (timers.push({ fn, ms }), timers.length),
    clearTimer: () => {},
    ticket: (id: string) => rows.get(id),
    tickets: () => [...rows.values()],
    save: (id: string, patch: Partial<Ticket>) => void rows.set(id, { ...rows.get(id)!, ...patch }),
    lastWords: () => words,
    post: async (text: string, thread: string | null) => {
      posts.push({ text, thread });
      if (hold) {
        hold = false;
        await new Promise<void>((r) => (release = r));
      }
      return String(ts++);
    },
    log: (_t: string | null, kind: string, detail: string) => void logs.push(`${kind}: ${detail}`),
  };
  const n = new EvaNotifier(deps);
  const calls: string[] = [];
  let screen = [{ n: 1, label: "Yes" }, { n: 2, label: "No" }];
  const agent: AgentControls = {
    answerQuestion: async (id, a) => (calls.push(`answer ${id} ${JSON.stringify(a)}`), rows.set(id, { ...rows.get(id)!, ask: null, alert: null }), { ok: true, message: "Answered." }),
    answerPermission: async (id, o, msg) => (calls.push(`permission ${id} ${o}${msg ? ` ${msg}` : ""}`), { ok: true, message: "ok" }),
    permissionChoices: async () => screen,
    sendMessage: async (id, text) => (calls.push(`message ${id} ${text}`), { ok: true, message: "Sent." }),
    ship: async (id) => (calls.push(`ship ${id}`), rows.set(id, { ...rows.get(id)!, state: "merge_queued" }), { ok: true, message: "Queued." }),
    live: async () => alive,
  };
  const inbox = new EvaInbox(deps, agent);
  const change = (before: Ticket | undefined, after: Ticket) => {
    rows.set(after.identifier, { ...after, slack_ts: rows.get(after.identifier)?.slack_ts ?? after.slack_ts, slack_ask_ref: rows.get(after.identifier)?.slack_ask_ref ?? after.slack_ask_ref });
    n.onChange(before, after);
  };
  const reply = (text: string, user = "UMIKE", thread = "100"): SlackMessage => ({ channel: "C1", user, text, ts: String(ts++), thread_ts: thread });
  return { n, inbox, cfg, rows, timers, posts, logs, calls, change, reply, setScreen: (s: typeof screen) => (screen = s), holdNext: () => (hold = true), release: () => release(),
    setNow: (n: number) => (clock = n), setWords: (w: string | null) => (words = w), setAlive: (a: boolean) => (alive = a) };
}

test("notifier: opens the ticket's thread, settles, skips what's no longer true", async () => {
  const x = slack();
  x.change(ticket(), ticket({ alert: AGENT_STOPPED_ALERT }));
  x.change(ticket({ identifier: "ASC-2" }), ticket({ identifier: "ASC-2", alert: "Has a question", ask: question }));
  assert.equal(x.timers.length, 1, "one settle timer for the burst");
  assert.equal(x.timers[0].ms, 60_000);
  // Michael answers ASC-2 at the desk before anything goes out.
  x.change(ticket({ identifier: "ASC-2", alert: "Has a question" }), ticket({ identifier: "ASC-2" }));
  await x.n.flush();
  assert.equal(x.posts.length, 2, "thread parent + one message");
  assert.match(x.posts[0].text, /^\*ASC-1\* · Do the thing \(Agent Works\) · <https:\/\/linear\.app\/x\/ASC-1\|Linear>$/);
  assert.equal(x.posts[0].thread, null);
  assert.match(x.posts[1].text, /^<@UEVA> \*ASC-1\* stopped and is waiting/);
  assert.equal(x.posts[1].thread, "100");
  assert.equal(x.rows.get("ASC-1")!.slack_ts, "100");
  assert.ok(x.logs.includes("eva-skipped: 1 event(s) no longer true"));

  // The thread is reused.
  x.change(ticket({ state: "merging" }), ticket({ state: "done" }));
  await x.n.flush();
  assert.equal(x.posts.length, 3);
  assert.equal(x.posts[2].thread, "100");
  assert.equal(x.posts[2].text, "*ASC-1* merged");
});

test("notifier: one flush in flight; events meanwhile go out after it", async () => {
  const x = slack();
  x.change(ticket(), ticket({ alert: AGENT_STOPPED_ALERT }));
  x.holdNext();
  const first = x.n.flush();
  await new Promise((r) => setImmediate(r));
  x.change(ticket({ state: "merging" }), ticket({ state: "done" }));
  assert.equal(x.timers.length, 1, "no new timer while posting");
  x.release();
  await first;
  assert.equal(x.timers.length, 2, "re-armed once the first flush finished");
  await x.n.flush();
  assert.match(x.posts.at(-1)!.text, /merged/);
});

test("notifier: off without a channel or bot token", () => {
  for (const x of [slack({ channel: null }), slack({ token: undefined })]) {
    x.change(ticket(), ticket({ alert: AGENT_STOPPED_ALERT }));
    assert.equal(x.timers.length, 0);
  }
  const x = slack();
  x.cfg.enabled = false;
  x.change(ticket(), ticket({ alert: AGENT_STOPPED_ALERT }));
  assert.equal(x.timers.length, 0);
});

/** A ticket whose question was posted to its thread (ts 100). */
async function asked(ask = question) {
  const x = slack();
  x.change(ticket(), ticket({ alert: "Has a question", ask }));
  await x.n.flush();
  return x;
}

test("inbox: Michael's answer, or Eva's relay, is typed in and confirmed in the thread", async () => {
  const x = await asked();
  const ref = askRef(question)!;
  assert.equal(x.rows.get("ASC-1")!.slack_ask_ref, ref);
  await x.inbox.handle({ ...x.reply(`[[answer 2 #${ref}]]`, "UEVA"), subtype: "bot_message" });
  assert.deepEqual(x.calls, [`answer ASC-1 [{"option":2}]`]);
  assert.equal(x.posts.at(-1)!.text, "✓ Answered ASC-1 for Eva: 2. Full");
  assert.equal(x.posts.at(-1)!.thread, "100");

  // Without a ref, an answer is accepted only for the prompt that was posted.
  const y = await asked();
  await y.inbox.handle(y.reply("[[answer: keep it simple]]"));
  assert.deepEqual(y.calls, [`answer ASC-1 [{"text":"keep it simple"}]`]);
  assert.match(y.posts.at(-1)!.text, /✓ Answered ASC-1 for Michael: "keep it simple"/);
});

const multi = JSON.stringify({
  kind: "question",
  at: 0,
  questions: [
    { question: "Which approach?", options: [{ label: "Simple" }, { label: "Full" }] },
    { question: "Which checks?", multiSelect: true, options: [{ label: "Lint" }, { label: "Tests" }, { label: "Types" }] },
  ],
});

test("[[answer]] on a multi-select question answers it", async () => {
  const x = await asked(multi);
  const ref = askRef(multi)!;
  assert.match(x.posts.at(-1)!.text, new RegExp(`\\[\\[answer 1,3 #${ref}\\]\\]`), "the post says how to pick several");
  // Several options only where the question takes several.
  await x.inbox.handle(x.reply(`[[answer 1,2 #${ref}]] [[answer 1,3 #${ref}]]`));
  assert.match(x.posts.at(-1)!.text, /^✗ Question 1 takes one answer, not several/);
  await x.inbox.handle(x.reply(`[[answer 1 #${ref}]] [[answer 1,4 #${ref}]]`));
  assert.match(x.posts.at(-1)!.text, /^✗ Question 2 has no option 4/);
  assert.deepEqual(x.calls, []);
  await x.inbox.handle(x.reply(`[[answer 2 #${ref}]] [[answer 3,1,3 #${ref}]]`));
  assert.deepEqual(x.calls, [`answer ASC-1 [{"option":2},{"options":[1,3]}]`]);
  assert.equal(x.posts.at(-1)!.text, "✓ Answered ASC-1 for Michael: 2. Full; 1. Lint, 3. Types");
});

test("inbox: stale, unauthorized, out-of-thread and impossible answers do nothing", async () => {
  const x = await asked();
  // Someone else in the channel.
  await x.inbox.handle(x.reply("[[answer 1]]", "USTRANGER"));
  // Not in the ticket's thread, or top-level.
  await x.inbox.handle(x.reply("[[answer 1]]", "UMIKE", "999"));
  await x.inbox.handle({ channel: "C1", user: "UMIKE", text: "[[answer 1]]", ts: "500" });
  // An edit.
  await x.inbox.handle({ ...x.reply("[[answer 1]]"), subtype: "message_changed" });
  // Plain conversation.
  await x.inbox.handle(x.reply("thanks Eva"));
  assert.deepEqual(x.calls, []);
  assert.equal(x.posts.length, 2, "no replies posted");
  assert.ok(x.logs.some((l) => /eva-ignored: directive from USTRANGER/.test(l)));

  // A ref for another prompt.
  await x.inbox.handle(x.reply("[[answer 1 #qdead0]]", "UEVA"));
  assert.match(x.posts.at(-1)!.text, /^<@UEVA> ✗ That answer is for an earlier prompt/);
  // No such option; wrong number of answers.
  await x.inbox.handle(x.reply("[[answer 7]]"));
  assert.match(x.posts.at(-1)!.text, /^✗ Question 1 has no option 7/);
  await x.inbox.handle(x.reply("[[answer 1]] [[answer 2]]"));
  assert.match(x.posts.at(-1)!.text, /asked 1 question\(s\) and the reply answers 2/);
  assert.deepEqual(x.calls, []);

  // A new prompt appeared after the posted one: an answer without a ref is refused.
  const newer = JSON.stringify({ ...JSON.parse(question), at: 9 });
  x.rows.set("ASC-1", { ...x.rows.get("ASC-1")!, ask: newer });
  await x.inbox.handle(x.reply("[[answer 1]]"));
  assert.match(x.posts.at(-1)!.text, /not posted yet\)\. Nothing was sent\./);

  // Answered at the desk meanwhile.
  x.rows.set("ASC-1", { ...x.rows.get("ASC-1")!, ask: null, alert: null });
  await x.inbox.handle(x.reply("[[answer 1]]"));
  assert.match(x.posts.at(-1)!.text, /isn't asking a question right now/);
  assert.deepEqual(x.calls, []);
});

test("inbox: permissions are allowed once or denied, never always", async () => {
  const x = await asked(permission);
  const ref = askRef(permission)!;
  await x.inbox.handle(x.reply(`[[allow #${ref}]]`));
  assert.deepEqual(x.calls, ["permission ASC-1 1"]);
  assert.equal(x.posts.at(-1)!.text, "✓ Allowed once Bash on ASC-1 for Michael");

  await x.inbox.handle(x.reply(`[[deny #${ref}: use pnpm]]`, "UEVA"));
  assert.equal(x.calls.at(-1), "permission ASC-1 2 use pnpm");
  assert.match(x.posts.at(-1)!.text, /Denied Bash on ASC-1 for Eva, saying: "use pnpm"/);

  x.setScreen([{ n: 1, label: "Yes, and don't ask again" }, { n: 2, label: "No" }]);
  await x.inbox.handle(x.reply(`[[allow #${ref}]]`));
  assert.match(x.posts.at(-1)!.text, /has no "Yes \(once\)" option/);
  assert.equal(x.calls.length, 2);

  await x.inbox.handle(x.reply(`[[answer 1 #${ref}]]`));
  assert.match(x.posts.at(-1)!.text, /isn't asking a question/);
});

test("inbox: messages reach the session labelled; shipping never does", async () => {
  const x = await asked();
  await x.inbox.handle(x.reply("[[tell: the CI failure is flaky, re-run the tests]]", "UEVA"));
  assert.deepEqual(x.calls, ["message ASC-1 [slack · Eva, for Michael] the CI failure is flaky, re-run the tests"]);
  assert.match(x.posts.at(-1)!.text, /^✓ Sent to ASC-1/);

  await x.inbox.handle(x.reply("[[tell: ship it]]"));
  await x.inbox.handle(x.reply("[[ship]]"));
  await x.inbox.handle(x.reply("[[tell: run harness ship]]"));
  assert.equal(x.calls.length, 1, "nothing about shipping is typed in, and nothing ships mid-work");
  assert.match(x.posts.at(-3)!.text, /✗ Not sent: shipping isn't typed into the agent/);
  assert.match(x.posts.at(-2)!.text, /✗ ASC-1 can't ship now/);

  // Slack's escaping is undone before text reaches the session.
  await x.inbox.handle(x.reply("[[tell: use a &lt;div&gt; &amp; flex]]"));
  assert.equal(x.calls.at(-1), "message ASC-1 [slack · Michael] use a <div> & flex");
});

test("slack: Socket Mode frames are acknowledged, de-duplicated and handed on", () => {
  assert.equal(decodeSlackText("a &lt;b&gt; &amp;amp;"), "a <b> &amp;");
  const env = (id: string, ts: string) =>
    JSON.stringify({ envelope_id: id, type: "events_api", payload: { event: { type: "message", channel: "C1", user: "U1", text: "hi", ts, thread_ts: "1" } } });
  assert.deepEqual(readFrame(env("e1", "5")), { ack: "e1", message: { channel: "C1", user: "U1", text: "hi", ts: "5", thread_ts: "1", subtype: undefined } });
  assert.deepEqual(readFrame(JSON.stringify({ type: "disconnect" })), { reconnect: true });
  assert.deepEqual(readFrame(JSON.stringify({ type: "hello" })), {});
  assert.deepEqual(readFrame("{not json"), {});

  const got: SlackMessage[] = [];
  const sent: string[] = [];
  const sm = new SocketMode({ appToken: "xapp", onMessage: (m) => got.push(m), log: () => {} });
  sm.frame(env("e1", "5"), (s) => sent.push(s));
  sm.frame(env("e2", "5"), (s) => sent.push(s)); // Slack redelivering the same message
  sm.frame(env("e3", "6"), (s) => sent.push(s));
  assert.deepEqual(sent.map((s) => JSON.parse(s).envelope_id), ["e1", "e2", "e3"]);
  assert.deepEqual(got.map((m) => m.ts), ["5", "6"]);
});

test("checkSlack: signs in, checks the channel and both users, and the app token", async () => {
  const calls: { method: string; auth: string; body: string }[] = [];
  const answers: Record<string, any> = {
    "auth.test": { ok: true, user: "agent_works", user_id: "UBOT", team: "Galloway" },
    "conversations.info": { ok: true, channel: { name: "agent-works", is_member: false } },
    "users.info": { ok: true, user: { real_name: "Eva", is_bot: true } },
    "apps.connections.open": { ok: false, error: "invalid_auth" },
    "chat.postMessage": { ok: true, ts: "1.2" },
  };
  const fake = (async (url: string, init: RequestInit) => {
    const method = url.split("/").pop()!;
    calls.push({ method, auth: (init.headers as Record<string, string>).Authorization, body: String(init.body) });
    return new Response(JSON.stringify(answers[method]));
  }) as unknown as typeof fetch;
  const r = await checkSlack({ botToken: "xoxb-1", appToken: "xapp-1", channel: "C1", eva: "UEVA", michael: "UMIKE" }, fake);
  assert.deepEqual(r, [
    { ok: true, label: "Bot token", detail: "Signed in as @agent_works in Galloway" },
    { ok: false, label: "Channel", detail: "#agent-works, but the bot isn't in it yet: /invite the app there" },
    { ok: true, label: "Eva", detail: "Eva (bot)" },
    { ok: true, label: "You", detail: "Eva (bot)" },
    { ok: false, label: "App token", detail: "invalid_auth" },
  ]);
  assert.equal(calls.find((c) => c.method === "conversations.info")!.body, "channel=C1");
  assert.equal(calls.find((c) => c.method === "apps.connections.open")!.auth, "Bearer xapp-1");
  assert.ok(!calls.some((c) => c.method === "chat.postMessage"), "nothing posted unless asked");

  await checkSlack({ botToken: "xoxb-1", appToken: "xapp-1", channel: "C1", eva: "UEVA", michael: "UMIKE", post: true }, fake);
  assert.match(calls.find((c) => c.method === "chat.postMessage")!.body, /^channel=C1&text=Agent\+Works\+is\+connected/);

  const none = await checkSlack({ channel: null, eva: null, michael: null }, fake);
  assert.deepEqual(none.map((c) => `${c.label}: ${c.detail}`), ["Bot token: Not set", "App token: Not set, so replies can't reach Agent Works"]);
});

// ---- ASC-98: status posts keep Eva informed ---------------------------------

test("classify: start, deploy and shipping are status events; a resume is not", () => {
  const started = classify(ticket({ state: "starting" }), ticket({ state: "working" }), 1);
  assert.equal(started?.kind, "started");
  assert.equal(started?.summary, 'started working on "Do the thing"');
  assert.equal(classify(ticket({ state: "waiting_deploy" }), ticket({ state: "deploying" }), 1)?.kind, "deploy_started");
  assert.equal(classify(ticket({ state: "verifying" }), ticket({ state: "merge_queued" }), 1)?.kind, "shipping");
  assert.equal(classify(ticket({ state: "paused" }), ticket({ state: "working" }), 1), null);

  // A milestone the ticket has already moved past is dropped (the newer event says it).
  const deploy = classify(ticket({ state: "waiting_deploy" }), ticket({ state: "deploying" }), 1)!;
  assert.equal(stillTrue(deploy, ticket({ state: "deploying" })), true);
  assert.equal(stillTrue(deploy, ticket({ state: "verifying" })), false);
});

test("ticketMessage: status posts mention Eva and say nothing is needed; what needs Michael leads", () => {
  const t = ticket();
  const started = classify(ticket({ state: "starting" }), t, 1)!;
  assert.equal(
    ticketMessage({ ticket: t, events: [started], lastWords: null, eva: "UEVA" }),
    '<@UEVA> *ASC-1* started working on "Do the thing"\nStatus only: nothing needed from Michael. Now: working.',
  );

  const q = ticket({ alert: "Has a question", ask: question });
  const progress = progressEvent(t, "progress: tests pass", [], 1);
  const msg = ticketMessage({ ticket: q, events: [progress, classify(t, q, 2)!], lastWords: null, eva: "UEVA" });
  assert.match(msg, /^<@UEVA> \*ASC-1\* has a question/);
  assert.match(msg, /\n\*ASC-1\* progress: tests pass\n/);
  assert.match(msg, /To answer, reply in this thread/);
  assert.doesNotMatch(msg, /Status only/);
});

test("addEvent: progress updates all go out, the last three at most", () => {
  let list: EvaEvent[] = [];
  for (const n of [1, 2, 3, 4]) list = addEvent(list, progressEvent(ticket(), `progress: ${n}`, [], n));
  list = addEvent(list, progressEvent(ticket({ identifier: "ASC-2" }), "progress: other", [], 5));
  assert.deepEqual(list.map((e) => e.summary), ["progress: 2", "progress: 3", "progress: 4", "progress: other"]);
});

test("heartbeatDue: only a busy agent with nothing open, quiet for progressMin", () => {
  const min = 60_000;
  assert.equal(heartbeatDue(ticket({ created_at: 0 }), 30 * min, 30), true);
  assert.equal(heartbeatDue(ticket({ created_at: 0 }), 29 * min, 30), false);
  assert.equal(heartbeatDue(ticket({ created_at: 0, slack_posted_at: 10 * min }), 30 * min, 30), false);
  assert.equal(heartbeatDue(ticket({ created_at: 0, busy: 0 }), 99 * min, 30), false);
  assert.equal(heartbeatDue(ticket({ created_at: 0, alert: "Has a question" }), 99 * min, 30), false);
  assert.equal(heartbeatDue(ticket({ created_at: 0, state: "merging" }), 99 * min, 30), false);
  assert.equal(heartbeatDue(ticket({ created_at: 0, state: "verifying" }), 99 * min, 30), true, "working on review feedback");
  assert.equal(heartbeatDue(ticket({ created_at: 0 }), 99 * min, 0), false, "0 = never");
});

test("notifier: heartbeats after a quiet spell, once, with what the agent last said", async () => {
  const x = slack();
  x.rows.set("ASC-1", ticket({ created_at: 0, slack_ts: "100", note: "updated after feedback" }));
  x.rows.set("ASC-2", ticket({ identifier: "ASC-2", created_at: 0, busy: 0 }));
  x.setWords("Running the test suite now.");
  x.setNow(31 * 60_000);
  x.n.heartbeats();
  x.n.heartbeats();
  await x.n.flush();
  assert.equal(x.posts.length, 1);
  assert.equal(
    x.posts[0].text,
    '<@UEVA> *ASC-1* still working (no update for 31 min)\nDoing: updated after feedback\nAgent\'s latest message: "Running the test suite now."\nStatus only: nothing needed from Michael. Now: working.',
  );
  assert.equal(x.rows.get("ASC-1")!.slack_posted_at, 31 * 60_000);
  x.setNow(50 * 60_000);
  x.n.heartbeats();
  await x.n.flush();
  assert.equal(x.posts.length, 1, "not again until progressMin after the last post");
});

test("notifier: the agent's own progress goes to its thread; nothing when Slack is off", async () => {
  const x = slack();
  x.rows.set("ASC-1", ticket({ slack_ts: "100" }));
  assert.equal(x.n.progress("ASC-1", "PR opened, CI running"), true);
  await x.n.flush();
  assert.match(x.posts[0].text, /^<@UEVA> \*ASC-1\* progress: PR opened, CI running\nStatus only/);
  assert.equal(x.n.progress("ASC-1", "  "), false);
  const off = slack({ token: undefined });
  off.rows.set("ASC-1", ticket());
  assert.equal(off.n.progress("ASC-1", "hi"), false);
});

test("parseDirectives: [[status]] takes no words", () => {
  assert.deepEqual(parseDirectives("how is it going? [[status]]"), [{ kind: "status" }]);
  assert.deepEqual(parseDirectives("[[status: now]]"), [{ kind: "malformed", token: "[[status: now]]" }]);
});

test("phase: where a ticket is, in words", () => {
  assert.equal(phase(ticket()), "working");
  assert.equal(phase(ticket({ busy: 0 })), "working — between turns");
  assert.equal(phase(ticket({ alert: "Has a question", ask: question })), "waiting on Michael — has a question");
  assert.equal(phase(ticket({ alert: "x", ask: permission })), "waiting on Michael — needs permission to use Bash");
  assert.equal(phase(ticket({ alert: AGENT_STOPPED_ALERT, busy: 0 })), "waiting on Michael — stopped and waiting");
  assert.equal(phase(ticket({ state: "verifying", busy: 0 })), "in review — waiting for Michael to verify");
  assert.equal(phase(ticket({ state: "merge_queued" })), "shipping");
  assert.equal(phase(ticket({ state: "done" })), "shipped");
  assert.equal(phase(ticket({ state: "paused", alert: "Ticket was canceled in Linear" })), "stopped — Ticket was canceled in Linear");
});

test("inbox: [[status]] answers at once, and asks a busy agent for a fresh update", async () => {
  const x = slack();
  x.rows.set("ASC-1", ticket({ slack_ts: "99", pr_url: "https://gh/pr/1", note: "waiting for CI" }));
  x.setWords("Fixing the flaky test.");
  await x.inbox.handle(x.reply("[[status]]", "UEVA", "99"));
  assert.deepEqual(x.calls, [`message ASC-1 [slack · Eva] ${STATUS_REQUEST}`]);
  assert.equal(
    x.posts.at(-1)!.text,
    '✓ ASC-1 is working (waiting for CI).\nPR https://gh/pr/1\nAgent\'s latest message: "Fixing the flaky test."\nAsked the agent for a fresh update; it will post here.',
  );

  // Waiting on a prompt, idle, or without a live session: the snapshot only; nothing is typed in.
  for (const [patch, alive] of [[{ alert: "Has a question", ask: question }, true], [{ state: "verifying", busy: 0 }, true], [{}, false]] as const) {
    const y = slack();
    y.setAlive(alive);
    y.rows.set("ASC-1", ticket({ slack_ts: "99", ...patch }));
    await y.inbox.handle(y.reply("[[status]]", "UMIKE", "99"));
    assert.deepEqual(y.calls, []);
    assert.match(y.posts.at(-1)!.text, /^✓ ASC-1 is /);
    assert.doesNotMatch(y.posts.at(-1)!.text, /Asked the agent/);
  }
});

// ---- ASC-105: the end of the agent's last message is never lost ----------

const longWords = "Deployed the meal view to the wall board and checked it renders. " + "Lots of detail about the build. ".repeat(60) + "Should I also turn on the morning refresh, or leave it off?";

test("clipEnds keeps the start and the end, marked", () => {
  assert.equal(clipEnds("short  and\nsweet", 50), "short and sweet");
  const c = clipEnds(longWords, LAST_WORDS_MAX);
  assert.ok(c.length <= LAST_WORDS_MAX, `${c.length} chars`);
  assert.ok(c.startsWith("Deployed the meal view"));
  assert.ok(c.endsWith("Should I also turn on the morning refresh, or leave it off?"));
  assert.ok(c.includes(CUT_MARK));
});

test("splitText splits at breaks, never over max, losing nothing", () => {
  const text = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} ` + "word ".repeat(30)).join("\n\n");
  const parts = splitText(text, 500);
  assert.ok(parts.length > 1);
  for (const p of parts) assert.ok(p.length <= 500);
  assert.equal(parts.join(" ").replace(/\s+/g, " "), text.replace(/\s+/g, " ").trim());
  assert.deepEqual(splitText("x".repeat(12), 5), ["xxxxx", "xxxxx", "xx"]);
});

test("ticket message: a long last message shows its ending and points to the full text", () => {
  const w = ticket({ alert: AGENT_STOPPED_ALERT });
  const input = { ticket: w, events: [classify(ticket(), w, 1)!], lastWords: longWords, eva: "UEVA" };
  const msg = ticketMessage(input);
  assert.match(msg, /Agent's last message: "Deployed the meal view.* \[…\] .*or leave it off\?"/);
  assert.match(msg, /full message is in the reply just before this one/);
  const full = fullLastWords(input);
  assert.equal(full.length, 1);
  assert.match(full[0], /^Full last message from the ASC-1 agent:\n/);
  assert.ok(full[0].includes(longWords.trim()));

  // A short one is shown whole, with no extra reply.
  const short = { ...input, lastWords: "Done, tests pass." };
  assert.match(ticketMessage(short), /Agent's last message: "Done, tests pass\."$/m);
  assert.doesNotMatch(ticketMessage(short), /full message/);
  assert.deepEqual(fullLastWords(short), []);

  // Very long: several numbered replies.
  const huge = fullLastWords({ ...input, lastWords: "word ".repeat(2000) + "Ship it?" });
  assert.ok(huge.length >= 3);
  assert.match(huge[0], /\(1\/\d\):/);
  assert.ok(huge.at(-1)!.endsWith("Ship it?"));
});

test("notifier: posts the full last message before the ticket message that mentions Eva", async () => {
  const x = slack();
  x.setWords(longWords);
  x.change(ticket(), ticket({ alert: AGENT_STOPPED_ALERT }));
  await x.n.flush();
  assert.equal(x.posts.length, 3, "thread parent, full message, ticket message");
  assert.match(x.posts[1].text, /^Full last message from the ASC-1 agent:/);
  assert.doesNotMatch(x.posts[1].text, /<@UEVA>/);
  assert.equal(x.posts[1].thread, "100");
  assert.match(x.posts[2].text, /^<@UEVA> \*ASC-1\* stopped and is waiting/);
  assert.match(x.posts[2].text, /or leave it off\?"/);
});

// ---- ASC-104: blocked permissions and shipping through Eva -------------------

const blocked = JSON.stringify({ kind: "permission", tool: "Bash", input: { command: "npm run deploy", description: "Deploy" }, at: 0, blocked: true, reason: "deploys to production" });

test("classify: a call auto mode blocked is a permission prompt with a ref, not a plain wait", () => {
  const after = ticket({ busy: 0, alert: "Auto mode blocked Bash; needs your OK", ask: blocked });
  const e = classify(ticket(), after, 5)!;
  assert.equal(e.kind, "permission");
  assert.match(e.summary, /blocked by auto mode from using Bash and needs Michael's OK/);
  assert.deepEqual(e.detail, ["Deploy: npm run deploy", "Auto mode's reason: deploys to production"]);
  const msg = ticketMessage({ ticket: after, events: [e], lastWords: null, eva: "UEVA" });
  assert.match(msg, new RegExp(`\\[\\[allow #${askRef(blocked)}\\]\\]`));
  assert.ok(askRef(blocked)!.startsWith("p"));
});

test("inbox: Eva relays Michael's yes or no to a blocked call", async () => {
  const x = await asked(blocked);
  x.setScreen([{ n: 1, label: "Yes" }, { n: 2, label: "No" }]);
  const ref = askRef(blocked)!;
  await x.inbox.handle(x.reply(`[[allow #${ref}]]`, "UEVA"));
  assert.deepEqual(x.calls, ["permission ASC-1 1"]);
  await x.inbox.handle(x.reply(`[[deny #${ref}: wait for the board to be free]]`));
  assert.equal(x.calls.at(-1), "permission ASC-1 2 wait for the board to be free");
});

test("shipRef: only in review with the agent idle, and new for every pushed commit", () => {
  const review = ticket({ state: "verifying", busy: 0, last_pushed_sha: "abc" });
  const ref = shipRef(review)!;
  assert.match(ref, /^s[0-9a-f]{5}$/);
  assert.equal(shipRef(review), ref);
  assert.notEqual(shipRef({ ...review, last_pushed_sha: "def" }), ref);
  assert.equal(shipRef({ ...review, busy: 1 }), null);
  assert.equal(shipRef({ ...review, state: "working" }), null);
  assert.equal(shipRef({ ...review, ask: blocked }), null);
});

test("ticketMessage: a review offers the ship directive with its ref", () => {
  const before = ticket({ state: "publishing" });
  const after = ticket({ state: "verifying", busy: 0, last_pushed_sha: "abc", pr_url: "https://gh/pr/1" });
  const e = classify(before, after, 1)!;
  assert.equal(e.kind, "review");
  const msg = ticketMessage({ ticket: after, events: [e], lastWords: null, eva: "UEVA" });
  assert.match(msg, new RegExp(`only after Michael explicitly says yes.*\\[\\[ship #${shipRef(after)}\\]\\]`));
  assert.doesNotMatch(msg, /only approved at the desk/);
  // Not offered while the agent is still at work.
  assert.doesNotMatch(ticketMessage({ ticket: ticket({ alert: AGENT_STOPPED_ALERT }), events: [classify(ticket(), ticket({ alert: AGENT_STOPPED_ALERT }), 1)!], lastWords: null, eva: "UEVA" }), /\[\[ship/);
});

test("parseDirectives: [[ship]] takes a ref and nothing else", () => {
  assert.deepEqual(parseDirectives("yes [[ship #S1a2b3]]"), [{ kind: "ship", ref: "s1a2b3" }]);
  assert.deepEqual(parseDirectives("[[ship]]"), [{ kind: "ship", ref: undefined }]);
  assert.equal(parseDirectives("[[ship 2 #s1]]")[0].kind, "malformed");
  assert.equal(parseDirectives("[[ship #s1: now]]")[0].kind, "malformed");
});

test("inbox: [[ship #ref]] ships the reviewed version, and only that", async () => {
  const x = slack();
  const review = ticket({ state: "verifying", busy: 0, last_pushed_sha: "abc", pr_url: "https://gh/pr/1" });
  x.change(ticket({ state: "publishing" }), review);
  await x.n.flush();
  const ref = shipRef(review)!;
  assert.ok(x.posts.at(-1)!.text.includes(`[[ship #${ref}]]`));

  // Someone else can't ship; no ref, a wrong ref, or mixing with other directives does nothing.
  await x.inbox.handle(x.reply(`[[ship #${ref}]]`, "USTRANGER"));
  await x.inbox.handle(x.reply("[[ship]]"));
  assert.match(x.posts.at(-1)!.text, new RegExp(`✗ Shipping needs the ref.*\\[\\[ship #${ref}\\]\\]`));
  await x.inbox.handle(x.reply(`[[ship #${ref}]] [[tell: thanks]]`));
  assert.match(x.posts.at(-1)!.text, /in a reply of its own/);
  // New commits since Michael was asked: the old yes doesn't cover them.
  x.rows.set("ASC-1", { ...x.rows.get("ASC-1")!, last_pushed_sha: "def" });
  await x.inbox.handle(x.reply(`[[ship #${ref}]]`, "UEVA"));
  assert.match(x.posts.at(-1)!.text, /^<@UEVA> ✗ That ship ref is for an earlier version/);
  assert.deepEqual(x.calls, []);

  const now = shipRef(x.rows.get("ASC-1")!)!;
  await x.inbox.handle(x.reply(`[[ship #${now}]]`, "UEVA"));
  assert.deepEqual(x.calls, ["ship ASC-1"]);
  assert.equal(x.posts.at(-1)!.text, "✓ Shipping ASC-1 for Eva: rebase, CI, then squash-merge. Progress follows in this thread.");
  // Already shipping: a second yes does nothing.
  await x.inbox.handle(x.reply(`[[ship #${now}]]`));
  assert.match(x.posts.at(-1)!.text, /can't ship now: it is shipping/);
  assert.equal(x.calls.length, 1);
});

test("statusSnapshot: a ticket in review says how to ship it", () => {
  const t = ticket({ state: "verifying", busy: 0, last_pushed_sha: "abc" });
  assert.match(statusSnapshot(t, null, false), new RegExp(`\\[\\[ship #${shipRef(t)}\\]\\]`));
  assert.doesNotMatch(statusSnapshot(ticket(), null, false), /\[\[ship/);
});

// ---------------------------------------------------------------- reviewers (ASC-117)

test("reviewers: the review post waits for their pass, and says so", () => {
  const pub = ticket({ state: "publishing", review: "running" });
  const running = ticket({ state: "verifying", review: "running", last_pushed_sha: "a" });
  assert.equal(classify(pub, running, 1), null);
  const pass = { ...running, review: "pass" as const };
  const e = classify(running, pass, 1)!;
  assert.equal(e.kind, "review"); assert.ok(e.detail.includes("Reviewers: security pass, quality pass"));
  assert.equal(classify({ ...pass, busy: 1 }, { ...pass, busy: 0 }, 1), null); // once
  assert.equal(classify(ticket({ state: "deploying", review: "pass" }), pass, 1)?.kind, "review");
  assert.equal(classify(ticket({ state: "deploying", review: "running" }), ticket({ state: "deploying", review: "pass" }), 1), null);
  assert.equal(stillTrue(e, pass), true); assert.equal(stillTrue(e, { ...pass, review: "running" }), false);
});

test("reviewers: a new push after a pass posts again, with a new ship ref", () => {
  const one = ticket({ state: "verifying", busy: 0, review: "pass", last_pushed_sha: "a" });
  const two = { ...one, last_pushed_sha: "b", review: "running" as const };
  assert.equal(classify(one, two, 1), null); assert.equal(shipRef(two), null);
  const three = { ...two, review: "pass" as const };
  assert.equal(classify(two, three, 1)?.kind, "review"); assert.notEqual(shipRef(three), shipRef(one));
});

test("reviewers: a fail is status only, with titles and no details", () => {
  const running = ticket({ state: "verifying", review: "running" }), fail = ticket({ state: "verifying", review: "fail" });
  const e = classify(running, fail, 1, ["Shell injection (server.js)"])!;
  assert.equal(e.kind, "review_failed"); assert.deepEqual(e.detail, ["- Shell injection (server.js)"]);
  const msg = ticketMessage({ ticket: fail, events: [e], lastWords: "x", eva: "UEVA" });
  assert.match(msg, /Status only/); assert.doesNotMatch(msg, /ship #/);
  assert.equal(stillTrue(e, { ...fail, review: "running" }), false);
  assert.equal(classify({ ...running, state: "merging" }, { ...fail, state: "merging" }, 1), null); // the halted ship says it
});

test("reviewers: nothing ships from Slack without a pass", () => {
  const t = ticket({ state: "verifying", busy: 0, last_pushed_sha: "a" });
  assert.ok(shipRef(t));
  for (const r of ["running", "fail", "error"] as const) assert.equal(shipRef({ ...t, review: r }), null, r);
  assert.equal(shipRef({ ...t, review: "pass" }), shipRef(t)); assert.ok(shipRef({ ...t, review: "overridden" }));
  assert.match(phase({ ...t, review: "running" }), /^in review — reviewers/); assert.match(phase({ ...t, review: "fail" }), /^in review — .*reviewer/);
});

test("reviewers: alerts tell Eva the choice is on the board", () => {
  const t = ticket({ state: "verifying", busy: 0, review: "error" });
  const e = classify(t, { ...t, alert: REVIEW_ERROR_ALERT }, 1)!;
  assert.equal(e.kind, "attention"); assert.match(e.detail.join(" "), /board/);
});

test("inbox: a ship ref that was valid is refused while the reviewers check a newer push, or failed it", async () => {
  const review = ticket({ state: "verifying", busy: 0, review: "pass", last_pushed_sha: "abc" });
  const x = slack();
  x.change(ticket({ state: "publishing" }), review);
  await x.n.flush();
  const ref = shipRef(review)!;
  for (const [r, why] of [["running", /reviewers are still checking/], ["fail", /reviewers found problems/]] as const) {
    x.rows.set("ASC-1", { ...x.rows.get("ASC-1")!, review: r });
    await x.inbox.handle(x.reply(`[[ship #${ref}]]`, "UEVA"));
    assert.match(x.posts.at(-1)!.text, why);
  }
  assert.ok(!x.calls.some((c) => /ship/.test(String(c))));
});
