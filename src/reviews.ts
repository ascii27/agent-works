import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ReviewConfig } from "./config.ts";
import type { Prepared } from "./mirror.ts";
import type { ReviewOutcome, Reviewers } from "./reviewers.ts";
import type { Reviewer, ReviewRun, ReviewState, Store, Ticket } from "./store.ts";

export const REVIEWERS: Reviewer[] = ["sec", "qual"];
export const REVIEWER_NAMES: Record<Reviewer, string> = { sec: "Security", qual: "Quality" };
const RETRY_MS = 60_000;

export interface GateDeps {
  store: Store;
  reviewers: Reviewers;
  /** Bundles the ticket's last_pushed_sha. */
  prepare(t: Ticket): Promise<Prepared>;
  context(t: Ticket): Promise<{ description: string; ci: string }>;
  /** The harness applies it only if sha is still last_pushed_sha. */
  setReview(id: string, review: ReviewState, sha: string): void;
  /** Both runs on this sha finished. */
  onSettled(id: string, sha: string): Promise<void>;
  logDir: string;
  sleep(ms: number): Promise<void>;
}

/** One verdict from the runs on one commit: a missing or failed run is never a pass. */
export function combine(runs: ReviewRun[]): ReviewState {
  const has = (s: ReviewRun["status"]) => runs.some((r) => r.status === s);
  if (has("running")) return "running";
  if (has("error") || !REVIEWERS.every((v) => runs.some((r) => r.reviewer === v && r.status !== "superseded"))) return "error";
  return has("fail") ? "fail" : "pass";
}

/** What the coder is told: verdicts and issues only (ASC-118). */
export function coderMessage(runs: ReviewRun[]): string {
  const verdict = (v: Reviewer) => runs.find((r) => r.reviewer === v)?.status ?? "error";
  const issues = new Map<string, string>();
  const rank = { high: 0, medium: 1, low: 2 };
  for (const i of runs.flatMap((r) => r.issues).sort((a, b) => rank[a.severity] - rank[b.severity])) {
    const key = `${i.file}:${i.line} ${i.title}`;
    if (!issues.has(key)) issues.set(key, `- [${i.severity}] ${key} — ${i.detail}`);
  }
  return [...REVIEWERS.map((v) => `${REVIEWER_NAMES[v]}: ${verdict(v)}`), "", ...issues.values()].join("\n");
}

/** Reviewer trouble only Michael can settle (Run again or Ship anyway on the board). */
export const REVIEW_ERROR_ALERT = "The reviewers couldn't check this commit";
export const REVIEW_UNFIXED_ALERT = "The agent stopped without fixing the reviewers' findings";
export const REVIEW_ROUNDS_ALERT = "The reviewers failed this ticket three times in a row";
export const REVIEW_ALERTS = [REVIEW_ERROR_ALERT, REVIEW_UNFIXED_ALERT, REVIEW_ROUNDS_ALERT];
/** Whether the reviewers let a ticket ship: the gate is off, both passed, or Michael overrode them. */
export const reviewAllowsShip = (t: Pick<Ticket, "review">) => t.review === null || t.review === "pass" || t.review === "overridden";

/** What both runs on one commit share, fetched once. */
type Round = { sha: string; input: Promise<{ prepared: Prepared; description: string; ci: string }> | null };

/** Runs the two reviewers on every push and keeps the ticket's verdict (ASC-117). */
export class ReviewGate {
  private aborts = new Map<number, AbortController>();
  private active = 0;
  private queue: (() => void)[] = [];
  /** Ships waiting for a verdict, each on the one commit it is about to merge. */
  private waiters: { id: string; sha: string; done: (s: ReviewState) => void }[] = [];

  constructor(private cfg: () => ReviewConfig, private d: GateDeps) {}

  /** The current runs on a commit: the newest of each reviewer that wasn't replaced. */
  runs(id: string, sha: string): ReviewRun[] {
    const all = this.d.store.reviewsFor(id).filter((r) => r.sha === sha && r.status !== "superseded");
    return REVIEWERS.flatMap((v) => all.find((r) => r.reviewer === v) ?? []);
  }

  /** Where one commit stands, whatever the ticket's own `review` says; "error" if it was never reviewed. */
  verdict(id: string, sha: string): ReviewState {
    return this.d.store.overrideFor(id, sha) ? "overridden" : combine(this.runs(id, sha));
  }

  /** Review the ticket's last_pushed_sha, replacing runs on older commits. The same commit twice does nothing. */
  start(id: string): void {
    const sha = this.d.store.getTicket(id)?.last_pushed_sha;
    if (!sha) return;
    const runs = this.runs(id, sha);
    if (!runs.length) this.launch(id, { sha, input: null });
    else if (combine(runs) !== "running") void this.settle(id, sha); // back to a commit that has its verdict
  }

  private launch(id: string, round: Round): void {
    this.stop(id);
    const { store } = this.d;
    const runs = REVIEWERS.map((reviewer) =>
      store.addReview({
        ticket: id, reviewer, sha: round.sha, base: "", patch_id: "", status: "running", issues: [], error: null,
        meta: { model: this.cfg().models[reviewer] }, carried_from: null, started_at: Date.now(), finished_at: null,
      }));
    this.d.setReview(id, "running", round.sha);
    for (const run of runs) {
      const abort = new AbortController();
      this.aborts.set(run.id, abort);
      void this.runOne(run, round, abort.signal)
        .catch((e): ReviewOutcome => ({ ok: false, error: (e as Error).message }))
        .then((o) => (abort.signal.aborted ? undefined : this.finish(run, o)))
        .catch((e) => store.log(id, "review-error", (e as Error).message))
        .finally(() => this.aborts.delete(run.id));
    }
  }

  private async runOne(run: ReviewRun, round: Round, signal: AbortSignal): Promise<ReviewOutcome> {
    let last: ReviewOutcome = { ok: false, error: "not run" };
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) {
        this.step(run, `failed (${(last as { error: string }).error}); trying again in a minute`);
        await this.d.sleep(RETRY_MS);
      }
      last = await this.slot(async () => {
        if (signal.aborted) return last;
        const input = (round.input ??= this.input(run.ticket, run.sha));
        try {
          const { prepared, description, ci } = await input;
          if (prepared.sha !== run.sha) throw new Error("the branch moved on");
          if (signal.aborted) return last;
          this.d.store.updateReview(run.id, { base: prepared.base, patch_id: prepared.patchId });
          const t = this.d.store.getTicket(run.ticket)!;
          return await this.d.reviewers.run(
            { reviewer: run.reviewer, model: this.cfg().models[run.reviewer], ticket: { id: t.identifier, title: t.title, description }, ci, prepared },
            (text) => this.step(run, text),
            signal,
          );
        } catch (e) {
          if (round.input === input) round.input = null; // fetch it afresh on the retry
          return { ok: false, error: (e as Error).message };
        }
      });
      if (last.ok || signal.aborted) break;
    }
    return last;
  }

  private async input(id: string, sha: string) {
    const t = { ...this.d.store.getTicket(id)!, last_pushed_sha: sha };
    const [prepared, context] = await Promise.all([this.d.prepare(t), this.d.context(t)]);
    return { prepared, ...context };
  }

  /** At most maxConcurrent reviewer runs at once, over all tickets. */
  private async slot<T>(fn: () => Promise<T>): Promise<T> {
    while (this.active >= this.cfg().maxConcurrent) await new Promise<void>((r) => this.queue.push(r));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }

  step(run: Pick<ReviewRun, "id" | "ticket">, text: string): void {
    const file = this.logFile(run);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, JSON.stringify({ at: Date.now(), text }) + "\n");
  }
  /** What the run did, for the board. */
  steps(run: Pick<ReviewRun, "id" | "ticket">): { at: number; text: string }[] {
    try {
      return readFileSync(this.logFile(run), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    } catch {
      return []; // nothing logged yet
    }
  }
  private logFile(run: Pick<ReviewRun, "id" | "ticket">): string {
    return join(this.d.logDir, run.ticket, `${run.id}.jsonl`);
  }

  private async finish(run: ReviewRun, o: ReviewOutcome): Promise<void> {
    const { store } = this.d;
    if (o.ok) {
      const { issues, dropped, promptVersion, tools, notes } = o;
      store.updateReview(run.id, {
        status: issues.some((i) => i.severity === "high") ? "fail" : "pass", issues,
        meta: { ...run.meta, dropped, promptVersion, tools, notes }, finished_at: Date.now(),
      });
    } else {
      store.updateReview(run.id, { status: "error", error: o.error, finished_at: Date.now() });
      this.step(run, `failed: ${o.error}`);
    }
    await this.settle(run.ticket, run.sha);
  }

  private async settle(id: string, sha: string): Promise<void> {
    if (combine(this.runs(id, sha)) === "running") return;
    const state = this.verdict(id, sha);
    this.d.setReview(id, state, sha);
    this.wake(id, state, sha);
    await this.d.onSettled(id, sha);
  }

  /** Without a sha: every ship waiting on the ticket. */
  private wake(id: string, state: ReviewState, sha?: string): void {
    const due = this.waiters.filter((w) => w.id === id && (!sha || w.sha === sha));
    this.waiters = this.waiters.filter((w) => !due.includes(w));
    for (const w of due) w.done(state);
  }

  /**
   * After the ship rebase: the verdicts carry over if the diff is unchanged (same patch id), else both
   * reviewers run again. Resolves with the verdict on `sha`, never on another commit.
   */
  async carryOrRun(id: string, sha: string): Promise<ReviewState> {
    const { store } = this.d;
    if (!this.runs(id, sha).length) {
      const old = store.reviewsFor(id).find((r) => r.sha !== sha && r.status !== "superseded");
      const from = old ? this.runs(id, old.sha) : [];
      const round: Round = { sha, input: this.input(id, sha) };
      const prepared = await round.input!.then((i) => i.prepared, () => null);
      const same = prepared?.patchId && from.length === REVIEWERS.length && combine(from) !== "running" && from.every((r) => r.patch_id === prepared.patchId);
      if (same) {
        for (const { id: carried_from, ...r } of from) store.addReview({ ...r, sha, base: prepared.base, carried_from });
        const reason = store.overrideFor(id, old!.sha);
        if (reason) store.addOverride(id, sha, reason);
      } else {
        if (!prepared) round.input = null;
        this.launch(id, round);
      }
    }
    const state = this.verdict(id, sha);
    if (state !== "running") {
      this.d.setReview(id, state, sha);
      return state;
    }
    return new Promise((done) => this.waiters.push({ id, sha, done }));
  }

  /** Run both reviewers again on the current commit. */
  again(id: string): void {
    const sha = this.d.store.getTicket(id)?.last_pushed_sha;
    if (sha) this.launch(id, { sha, input: null });
  }

  /** Michael ships it anyway: for this commit (or the same diff rebased), with his reason kept. */
  override(id: string, reason: string): void {
    if (!reason.trim()) throw new Error("An override needs a reason.");
    const sha = this.d.store.getTicket(id)?.last_pushed_sha;
    if (!sha) throw new Error("Nothing was pushed yet.");
    this.d.store.addOverride(id, sha, reason.trim());
    this.d.setReview(id, "overridden", sha);
    this.wake(id, "overridden", sha);
  }

  /** Aborts the ticket's runs (a newer commit, or the ticket is closed). Their verdicts no longer count. */
  stop(id: string): void {
    for (const r of this.d.store.reviewsFor(id)) {
      this.aborts.get(r.id)?.abort();
      if (r.status === "running") this.d.store.updateReview(r.id, { status: "superseded", finished_at: Date.now() });
    }
    this.wake(id, "error");
  }

  /** After a daemon restart: runs that were cut off start again, and verdicts nobody acted on are acted on. */
  recover(): void {
    for (const t of this.d.store.activeTickets()) {
      if (t.review !== "running" || !t.last_pushed_sha) continue;
      const runs = this.runs(t.identifier, t.last_pushed_sha);
      if (runs.length === REVIEWERS.length && combine(runs) !== "running") void this.settle(t.identifier, t.last_pushed_sha);
      else this.launch(t.identifier, { sha: t.last_pushed_sha, input: null });
    }
  }

  /** Commits in a row the reviewers failed, newest first; errors in between don't count either way. */
  failedRounds(id: string): number {
    const { store } = this.d;
    const all = store.reviewsFor(id);
    let n = 0;
    for (const sha of new Set(all.filter((r) => !r.carried_from).map((r) => r.sha))) {
      const state = this.verdict(id, sha);
      if (state === "fail") n++;
      else if (state === "pass" || state === "overridden") break;
    }
    return n;
  }
}
