import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Store, type Issue, type ReviewRun, type ReviewState } from "../src/store.ts";
import { ReviewGate, coderMessage } from "../src/reviews.ts";
import type { ReviewOutcome, ReviewRequest, Reviewers } from "../src/reviewers.ts";

const row = (p: Partial<ReviewRun> = {}): Omit<ReviewRun, "id"> => ({ ticket: "T-1", reviewer: "sec", sha: "s1", base: "b", patch_id: "p", status: "running",
  issues: [], error: null, meta: {}, carried_from: null, started_at: 1, finished_at: null, ...p });

test("store: an older database gains the review column", () => {
  const f = join(mkdtempSync(join(tmpdir(), "aw-st-")), "h.db");
  new Store(f).db.close();
  const db = new DatabaseSync(f); db.exec("ALTER TABLE tickets DROP COLUMN review"); db.close();
  const cols = new Store(f).db.prepare("PRAGMA table_info(tickets)").all() as { name: string }[];
  assert.ok(cols.some((c) => c.name === "review"));
});

test("store: review runs round-trip, newest first; overrides belong to one commit", () => {
  const s = new Store(":memory:");
  const issues = [{ severity: "high" as const, file: "a", line: 1, title: "t", detail: "d" }];
  const a = s.addReview(row()); const b = s.addReview(row({ reviewer: "qual" }));
  const done = s.updateReview(a.id, { status: "fail", issues, meta: { notes: ["n"] }, finished_at: 9 });
  assert.deepEqual(done.issues, issues); assert.deepEqual(done.meta, { notes: ["n"] }); assert.equal(done.finished_at, 9);
  assert.deepEqual(s.reviewsFor("T-1").map((r) => r.id), [b.id, a.id]); assert.deepEqual(s.reviewsFor("T-2"), []);
  s.addOverride("T-1", "s1", "false alarm");
  assert.equal(s.overrideFor("T-1", "s1"), "false alarm"); assert.equal(s.overrideFor("T-1", "s2"), null);
});

const hi: Issue = { severity: "high", file: "server.js", line: 7, title: "Shell injection", detail: "use execFile" };
const med: Issue = { ...hi, severity: "medium", title: "No test" };
const ok = (...issues: Issue[]): ReviewOutcome => ({ ok: true, issues, dropped: 0, promptVersion: "v1", tools: {}, notes: [] });
const err: ReviewOutcome = { ok: false, error: "unreachable" };
const tick = () => new Promise((r) => setTimeout(r, 5));

/** A gate whose reviewer runs are settled by the test. */
function gate(opts: { patch?: (sha: string) => string; prepare?: () => Promise<never> } = {}) {
  const store = new Store(":memory:");
  const calls: { req: ReviewRequest; signal: AbortSignal; step: (s: string) => void; done: (o: ReviewOutcome) => void }[] = [];
  const reviewers: Reviewers = { run: (req, step, signal) => new Promise((done) => calls.push({ req, signal, step, done })) };
  const settled: string[] = [], sleeps: number[] = [];
  const logDir = mkdtempSync(join(tmpdir(), "aw-rl-"));
  const push = (id: string, sha: string) => {
    if (store.hasTicket(id)) return void store.updateTicket(id, { last_pushed_sha: sha });
    store.insertTicket({ identifier: id, linear_id: "l", team_id: "t", project: "P", repo: "/r", title: "T", url: "u", branch: "b", worktree: "/w", state: "verifying", session_id: "s",
      touched: "[]", last_pushed_sha: sha } as never);
  };
  const make = () => new ReviewGate(() => ({ host: "h", keyDir: "/k", models: { sec: "ms", qual: "mq" }, timeoutMin: 1, maxConcurrent: 2 }), {
    store, reviewers, logDir,
    prepare: opts.prepare ?? (async (t) => ({ sha: t.last_pushed_sha!, base: "b", patchId: (opts.patch ?? ((s) => `p-${s}`))(t.last_pushed_sha!), bundle: Buffer.from("x") })),
    context: async () => ({ description: "do it", ci: "none" }),
    setReview: (id, review: ReviewState, sha) => { if (store.getTicket(id)!.last_pushed_sha === sha) store.updateTicket(id, { review }); },
    onSettled: async (id, sha) => { settled.push(`${id}@${sha}`); },
    sleep: async (ms) => { sleeps.push(ms); },
  });
  const review = (id = "T-1") => store.getTicket(id)!.review;
  /** Pushes `sha`, reviews it and settles both runs. */
  const round = async (g: ReviewGate, sha: string, sec: ReviewOutcome, qual: ReviewOutcome = ok()) => {
    push("T-1", sha); const n = calls.length; g.start("T-1"); await tick(); calls[n].done(sec); calls[n + 1].done(qual); await tick();
  };
  return { store, calls, settled, sleeps, logDir, push, make, g: make(), review, round };
}

test("gate: both pass → pass, one high → fail, only medium → pass; settled once, after both", async () => {
  const x = gate(); x.push("T-1", "s1"); x.g.start("T-1"); x.g.start("T-1");
  assert.equal(x.review(), "running"); await tick();
  assert.deepEqual(x.calls.map((c) => [c.req.reviewer, c.req.model]), [["sec", "ms"], ["qual", "mq"]]);
  assert.deepEqual(x.calls[0].req.ticket, { id: "T-1", title: "T", description: "do it" });
  x.calls[0].step("looking"); x.calls[0].done(ok()); await tick();
  assert.equal(x.review(), "running"); assert.deepEqual(x.settled, []);
  x.calls[1].done(ok(med)); await tick();
  assert.equal(x.review(), "pass"); assert.deepEqual(x.settled, ["T-1@s1"]);
  const sec = x.store.reviewsFor("T-1").find((r) => r.reviewer === "sec")!;
  assert.equal(sec.meta.promptVersion, "v1"); assert.equal(sec.meta.model, "ms"); assert.equal(sec.patch_id, "p-s1");
  assert.match(readFileSync(join(x.logDir, "T-1", `${sec.id}.jsonl`), "utf8"), /looking/);
  await x.round(x.g, "s2", ok(hi)); assert.equal(x.review(), "fail");
  assert.deepEqual(x.store.reviewsFor("T-1").find((r) => r.sha === "s2" && r.reviewer === "sec")!.issues, [hi]);
});

test("gate: an error is retried once after a minute; a second one is an error", async () => {
  const x = gate(); x.push("T-1", "s1"); x.g.start("T-1"); await tick();
  x.calls[1].done(ok()); x.calls[0].done(err); await tick();
  assert.deepEqual(x.sleeps, [60_000]); assert.equal(x.calls.length, 3); assert.equal(x.review(), "running");
  x.calls[2].done(err); await tick();
  assert.equal(x.review(), "error"); assert.equal(x.store.reviewsFor("T-1").find((r) => r.reviewer === "sec")!.error, "unreachable");
  x.g.again("T-1"); assert.equal(x.review(), "running"); await tick(); x.calls[3].done(ok()); x.calls[4].done(ok()); await tick();
  assert.equal(x.review(), "pass");
});

test("gate: a commit that can't be prepared is an error, never a pass", async () => {
  const x = gate({ prepare: async () => { throw new Error("fetch failed"); } }); x.push("T-1", "s1"); x.g.start("T-1"); await tick();
  assert.equal(x.review(), "error"); assert.equal(x.calls.length, 0); assert.match(x.store.reviewsFor("T-1")[0].error!, /fetch failed/);
});

test("gate: a new push aborts the old runs, and their late verdicts change nothing", async () => {
  const x = gate(); x.push("T-1", "s1"); x.g.start("T-1"); await tick();
  x.push("T-1", "s2"); x.g.start("T-1"); await tick();
  assert.ok(x.calls[0].signal.aborted && x.calls[1].signal.aborted);
  x.calls[0].done(ok(hi)); x.calls[1].done(ok(hi)); await tick();
  assert.deepEqual(x.store.reviewsFor("T-1").filter((r) => r.sha === "s1").map((r) => [r.status, r.issues.length]), [["superseded", 0], ["superseded", 0]]);
  assert.equal(x.review(), "running");
  x.calls[2].done(ok()); x.calls[3].done(ok()); await tick();
  assert.equal(x.review(), "pass"); assert.deepEqual(x.settled, ["T-1@s2"]);
});

test("gate: a pass carries over a rebase that leaves the diff alone, and only then", async () => {
  const x = gate({ patch: (s) => (s === "s3" ? "other" : "same") });
  await x.round(x.g, "s1", ok(med)); x.push("T-1", "s2");
  assert.equal(await x.g.carryOrRun("T-1", "s2"), "pass"); assert.equal(x.calls.length, 2); assert.equal(x.review(), "pass");
  const carried = x.store.reviewsFor("T-1").filter((r) => r.sha === "s2");
  assert.equal(carried.length, 2); assert.ok(carried.every((r) => r.carried_from !== null));
  assert.equal(await x.g.carryOrRun("T-1", "s2"), "pass"); assert.equal(x.calls.length, 2); // nothing moved
  x.push("T-1", "s3"); const p = x.g.carryOrRun("T-1", "s3"); await tick();
  assert.equal(x.calls.length, 4); assert.equal(x.review(), "running");
  x.calls[2].done(ok(hi)); x.calls[3].done(ok()); assert.equal(await p, "fail");
});

test("gate: an override needs a reason and carries only with the same diff", async () => {
  const x = gate({ patch: (s) => (s === "s3" ? "other" : "same") });
  await x.round(x.g, "s1", ok(hi));
  assert.throws(() => x.g.override("T-1", "  "), /reason/); assert.equal(x.review(), "fail");
  x.g.override("T-1", "false alarm"); assert.equal(x.review(), "overridden");
  x.push("T-1", "s2"); assert.equal(await x.g.carryOrRun("T-1", "s2"), "overridden"); assert.equal(x.store.overrideFor("T-1", "s2"), "false alarm");
  x.push("T-1", "s3"); const p = x.g.carryOrRun("T-1", "s3"); await tick(); x.calls[2].done(ok()); x.calls[3].done(ok(hi)); assert.equal(await p, "fail");
});

test("gate: after a daemon restart, runs cut off start again", async () => {
  const x = gate(); x.push("T-1", "s1"); x.g.start("T-1"); await tick();
  const g2 = x.make(); g2.recover(); await tick();
  assert.equal(x.calls.length, 4); x.calls[2].done(ok()); x.calls[3].done(ok()); await tick();
  assert.equal(x.review(), "pass");
  assert.deepEqual(x.store.reviewsFor("T-1").map((r) => r.status), ["pass", "pass", "superseded", "superseded"]);
  g2.recover(); await tick(); assert.equal(x.calls.length, 4);
  x.store.updateTicket("T-1", { review: "running" }); x.make().recover(); await tick(); // verdicts in, but the daemon died before acting on them
  assert.equal(x.review(), "pass"); assert.equal(x.calls.length, 4);
});

test("gate: failed rounds in a row are counted; a pass resets them", async () => {
  const x = gate();
  for (const s of ["a", "b", "c"]) await x.round(x.g, s, ok(hi), ok(hi));
  assert.equal(x.g.failedRounds("T-1"), 3);
  await x.round(x.g, "d", ok()); assert.equal(x.g.failedRounds("T-1"), 0);
  await x.round(x.g, "e", ok(hi)); assert.equal(x.g.failedRounds("T-1"), 1);
});

test("gate: never more than maxConcurrent runs; stop frees a closed ticket's slots", async () => {
  const x = gate(); for (let i = 1; i <= 5; i++) { x.push(`T-${i}`, "s"); x.g.start(`T-${i}`); }
  await tick(); assert.equal(x.calls.length, 2);
  for (let i = 0; i < 10; i++) { assert.ok(x.calls.length <= i + 2); if (i === 8) assert.equal(x.calls.length, 10); x.calls[i].done(ok()); await tick(); }
  assert.ok([1, 2, 3, 4, 5].every((i) => x.review(`T-${i}`) === "pass"));
  x.push("T-1", "z"); x.g.start("T-1"); await tick(); x.g.stop("T-1");
  assert.ok(x.calls[10].signal.aborted); assert.ok(x.store.reviewsFor("T-1").filter((r) => r.sha === "z").every((r) => r.status === "superseded"));
});

test("coderMessage: verdicts and merged issues, nothing about how they were made", () => {
  const base = { id: 1, ...row({ status: "fail", issues: [hi, med], meta: { model: "gpt-x", promptVersion: "v9" } }) };
  const m = coderMessage([base, { ...base, id: 2, reviewer: "qual", status: "pass", issues: [med] }]);
  assert.match(m, /^Security: fail\nQuality: pass\n/);
  assert.equal(m.split("\n").filter((l) => l.startsWith("- ")).length, 2);
  assert.ok(m.includes("- [high] server.js:7 Shell injection — use execFile")); assert.doesNotMatch(m, /gpt-x|v9/);
});

test("gate: a ship waiting on one commit never takes another commit's verdict", async () => {
  const x = gate(); await x.round(x.g, "s1", ok()); x.push("T-1", "s2");
  let got: ReviewState | null = null; const p = x.g.carryOrRun("T-1", "s2").then((v) => { got = v; }); await tick();
  x.push("T-1", "s1"); x.g.start("T-1"); await tick(); // a late report of the older, passed commit
  assert.equal(got, null);
  x.calls[2].done(ok(hi)); x.calls[3].done(ok()); await p; assert.equal(got, "fail");
  assert.equal(x.g.verdict("T-1", "s1"), "pass"); assert.equal(x.g.verdict("T-1", "s2"), "fail"); assert.equal(x.g.verdict("T-1", "s9"), "error");
});
