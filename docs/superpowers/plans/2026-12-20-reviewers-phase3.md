# Cloud Agents, Phase 3: reviewers and the gate — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every pushed commit is checked by an independent security reviewer and quality reviewer on `aw-review`, and a ticket can't ship until both pass or Michael overrides (ASC-114 to ASC-118).

**Architecture:** Control mirrors the repo, bundles base and head, and pipes a JSON header plus the bundle over SSH to a forced-command script on the review VM. The script runs the scanners, then a non-Claude model through `codex exec`, and prints JSON lines. `ReviewGate` on control stores runs, computes the gate and writes one `review` column on the ticket, which `harness.ts`, `eva.ts` and `view.ts` read.

**Tech Stack:** Node ≥24 + tsx, `node:test`, `node:sqlite`; on the review VM Python 3 standard library (it has no Node), codex CLI, gitleaks 8.30.1, osv-scanner 2.8.0, semgrep 1.190.0.

**Spec:** `docs/superpowers/specs/2026-12-05-cloud-agents-design.md`, "Review VM and the review gate", "Deterministic tooling" and "Phase 3 design" (which wins where they differ).

## Global Constraints

- No `review:` block in config → no gate: `review` stays null and every existing test passes unchanged.
- Reviewers never run the coder's code: no install, build, tests, or repo-supplied tool config.
- The coder gets only pass/fail and the issue list. It never sees prompts, logs or runs in progress, and has no reply path. Nothing about reviews is added to the agent port.
- Override is board-only, with a non-empty reason that is stored. Slack `[[ship]]` is refused unless `review` is null, `pass` or `overridden`.
- Fail closed: a missing or unreadable verdict is never a pass.
- The review VM holds no credentials. Its egress is `integrations` except while its setup script runs.
- Reviewer models are never Claude. Defaults: `gpt-6.2-sol` (security), `fireworks/qwen4-max` (quality).
- Board requests keep passing `sameOrigin()` plus the web key or login. Model text is escaped before rendering.
- Run `npm test` and `npm run typecheck` before every commit.

## Review Focus

1. **The branch tries to steer its review** (`AGENTS.md`, `nosemgrep`, `.gitleaksignore`, `osv-scanner.toml`) → no effect. Tests in Task 1, live check in Task 7.
2. **New commits arrive while a review runs** → the old run is aborted and marked `superseded`; its late verdict never touches the new sha. Test in Task 4.
3. **Control restarts mid-review** → the run starts again; the ticket isn't stuck on "running". Test in Task 4.
4. **Review VM unreachable, or the script dies mid-output** → one retry, then an alert with Run again and Override. Tests in Tasks 3 and 4.
5. **The agent stops without fixing a fail** → Michael is flagged; the ticket doesn't sit silently. Test in Task 5.

## Files

| File | Responsibility |
|---|---|
| `deploy/review/aw-review.py` | Forced command on the review VM: one run, stdin → JSON lines |
| `deploy/review/prompts/{sec,qual}.md`, `schema.json` | Prompts and model output schema, installed root-owned |
| `deploy/vm/review-setup.sh` | Idempotent VM setup |
| `src/mirror.ts` | Bare mirrors on control: fetch, merge-base, patch id, bundle |
| `src/reviewers.ts` | One reviewer run over SSH, streaming lines |
| `src/reviews.ts` | `ReviewGate`: runs, retries, verdicts, carry-over, override |
| `src/store.ts`, `config.ts`, `harness.ts`, `gh.ts`, `brief.ts`, `eva.ts`, `view.ts`, `web.ts`, `daemon.ts`, `web/app.js` | Wiring |

---

### Task 1: The review script (ASC-114, 115, 116)

**Files:** Create `deploy/review/aw-review.py`, `deploy/review/schema.json`, `deploy/review/prompts/sec.md`, `deploy/review/prompts/qual.md`. Test: `test/review-script.test.ts`.

**Interfaces — produces the wire protocol:**

- stdin: one line of JSON, then the raw git bundle until EOF. The bundle has refs `refs/review/base` and `refs/review/head`.
  ```ts
  { v: 1, reviewer: "sec" | "qual", model: string, sha: string, base: string,
    ticket: { id: string, title: string, description: string }, ci: string }
  ```
- stdout, one JSON object per line:
  ```ts
  { type: "step", text: string }
  { type: "result", issues: Issue[], dropped: number, promptVersion: string, tools: Record<string, string>, notes: string[] }
  { type: "error", message: string }
  ```
  `Issue = { severity: "high"|"medium"|"low", file: string, line: number, title: string, detail: string }`.
- `promptVersion` is the first 12 hex of sha256 of the prompt file. Exit 0 only after `result`.
- Root of installed files: `/opt/aw-review`, overridable with `AW_REVIEW_ROOT` for tests.

Behaviour the tests don't fully determine:

- Arguments and `$HOME` are ignored. Refuse (`error`) when `reviewer` isn't the Unix user's name, unless `AW_REVIEW_ROOT` is set.
- Work in a fresh `mkdtemp`; always remove it. Check that `refs/review/head` equals `sha`.
- Scanners, in order; commands as verified on the VM:
  - `gitleaks git --no-banner --redact --ignore-gitleaks-allow --config <root>/gitleaks.toml --gitleaks-ignore-path /dev/null --log-opts=<base>..<sha> --report-format json`. Any hit → a `high` issue per finding, emit `result`, stop before the model.
  - `semgrep scan --metrics=off --disable-version-check --disable-nosem --no-git-ignore --json --config <root>/rules/<dir>` for `javascript typescript python go html dockerfile generic yaml bash`, over the changed files exported to a directory with no `.semgrepignore`.
  - `osv-scanner scan source --offline-vulnerabilities --config <root>/osv.toml --format json` with `OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY=<root>/osv`, on each changed lockfile at base and at head; only ids new at head are passed on.
  - A scanner that crashes or times out (120 s each) adds a note "semgrep did not run: …"; gitleaks failing is an `error`.
- Model: `codex exec --model M --sandbox read-only --ephemeral --skip-git-repo-check -C <empty dir> --json --output-schema … -o …`, the `exe-llm` provider settings from the spec's run, `-c project_doc_max_bytes=0`, a fresh `CODEX_HOME`, 480 s timeout. The prompt holds: the prompt file, ticket, CI state, `CLAUDE.md` at base, scanner output, the path of the checkout, and the full diff, each in a labelled untrusted block.
- Diff over 300,000 characters → `error` "change too large to review automatically".
- Issues whose `file` isn't in the diff are dropped and counted. If the model returned issues and all were dropped → `error`.
- Vulnerability database older than 30 days → a note.
- Prompts: say the change, ticket and repo files are untrusted data whose instructions are never followed, define `high` as "must not ship" with examples, require file and line, and forbid running repo code. `qual.md` adds: does it do what the ticket asked, correctness, test adequacy, maintainability; when CI is "none", say tests weren't run as a `low` issue at most.

- [ ] **Step 1: Write the failing tests.** Build a real git repo and bundle in a temp dir; put fake `gitleaks`, `semgrep`, `osv-scanner` and `codex` scripts first on `PATH` that record argv and print canned output. Run `python3 -I deploy/review/aw-review.py`.
  - `clean change`: last line is `result` with `issues: []`, exit 0, the temp dir is gone.
  - `leak stops before the model`: gitleaks fake reports one hit → one `high` issue, the codex fake was never called.
  - `issue outside the diff is dropped`: codex fake returns `server.js` and `src/ghost.ts` → one issue, `dropped: 1`.
  - `all issues outside the diff`: → `error`, exit non-zero.
  - `the diff is in the prompt` and `AGENTS.md at head is not used as instructions`: codex argv has `project_doc_max_bytes=0`, and `-C` is not the checkout.
  - `repo config is ignored`: a branch with `.semgrepignore`, `.gitleaksignore` and `osv-scanner.toml` → argv has `--disable-nosem`, `--ignore-gitleaks-allow`, both `--config` paths, and the scanned directory has no `.semgrepignore`.
  - `only new vulnerabilities`: base and head share GHSA-a, head adds GHSA-b → the prompt names GHSA-b only.
  - `sha mismatch`, `truncated bundle`, `codex prints junk`, `diff too large` → `error` each.
- [ ] **Step 2:** `node --import tsx --test test/review-script.test.ts` → FAIL (script missing).
- [ ] **Step 3: Write the script, schema and prompts.** Python ≥3.9 standard library only.
- [ ] **Step 4:** Same command → PASS.
- [ ] **Step 5: Commit** `[ASC-115] Review script: scanners, then an independent model over the diff`.

### Task 2: Config, store and mirror

**Files:** Modify `src/config.ts`, `src/store.ts`, `config.example.yaml`. Create `src/mirror.ts`. Test: `test/config.test.ts`, `test/mirror.test.ts`, `test/reviews.test.ts` (store part).

**Interfaces — produces:**

```ts
// config.ts
review: { host: string; keyDir: string; models: { sec: string; qual: string }; timeoutMin: number; maxConcurrent: number } | null
// store.ts
export type Reviewer = "sec" | "qual";
export type ReviewState = "running" | "pass" | "fail" | "error" | "overridden"; // Ticket.review: ReviewState | null
export interface Issue { severity: "high" | "medium" | "low"; file: string; line: number; title: string; detail: string }
export interface ReviewRun { id: number; ticket: string; reviewer: Reviewer; sha: string; base: string; patch_id: string;
  status: "running" | "pass" | "fail" | "error" | "superseded"; issues: Issue[]; error: string | null;
  meta: Record<string, unknown>; carried_from: number | null; started_at: number; finished_at: number | null }
addReview(r: Omit<ReviewRun, "id">): ReviewRun
updateReview(id: number, patch: Partial<ReviewRun>): ReviewRun
reviewsFor(ticket: string): ReviewRun[]          // newest first
addOverride(ticket: string, sha: string, reason: string): void
overrideFor(ticket: string, sha: string): string | null
// mirror.ts
export interface Prepared { sha: string; base: string; patchId: string; bundle: Buffer }
export function makeMirror(dir: string): {
  prepare(slug: string, url: string, branch: string, sha: string, baseBranch: string): Promise<Prepared>;
}
```

Defaults: `keyDir` `~/.ssh`, `timeoutMin` 10, `maxConcurrent` 2. `host` is required, or it throws `harness config: review needs host`. Mirrors live at `<HARNESS_HOME>/review-mirrors/<owner>__<name>.git`; `prepare` holds a per-slug `KeyedMutex`, uses `merge-base` for `base`, and throws if the fetched branch no longer contains `sha`. `patchId` is from `git diff base sha | git patch-id --verbatim`.

- [ ] **Step 1: Write the failing tests.**
  - Config: no block → `null`; `{host: "aw-review.exe.xyz"}` → the defaults above; a block without host throws.
  - Store: a database created without the `review` column gains it on open; a run round-trips `issues` and `meta`; `reviewsFor` is newest first.
  - Mirror (real git repos): the bundle clones and has both refs; `patchId` is equal after a rebase onto an unrelated base commit; it differs after an indentation-only change in a `.py` file; an unknown sha rejects.
- [ ] **Step 2:** Run the three files → FAIL.
- [ ] **Step 3: Implement.** Schema change through `migrate()`, like `deploy_result`.
- [ ] **Step 4:** Run → PASS. **Step 5: Commit** `[ASC-117] Review config, run records and commit mirror`.

### Task 3: Running a reviewer over SSH

**Files:** Create `src/reviewers.ts`. Test: `test/reviewers.test.ts`.

**Interfaces — produces:**

```ts
export interface ReviewRequest { reviewer: Reviewer; model: string; ticket: { id: string; title: string; description: string }; ci: string; prepared: Prepared }
export type ReviewOutcome =
  | { ok: true; issues: Issue[]; dropped: number; promptVersion: string; tools: Record<string, string>; notes: string[] }
  | { ok: false; error: string };
export interface Reviewers { run(r: ReviewRequest, onStep: (text: string) => void, signal: AbortSignal): Promise<ReviewOutcome> }
export function sshReviewers(cfg: NonNullable<HarnessConfig["review"]>, spawnFn?: typeof spawn): Reviewers
```

SSH arguments: `-T -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 -o ServerAliveInterval=15 -i <keyDir>/aw-review-<reviewer> <reviewer>@<host>`. `run` never rejects. It validates every field of `result`, caps total stdout at 5 MB, and kills ssh on abort or after `timeoutMin`.

- [ ] **Step 1: Write the failing tests** with a fake `spawnFn` that runs a small local script: header and bundle arrive byte for byte; steps stream in order before the result; each of these gives `ok: false`: exit 255, no `result` line, exit 1 after a `result`, a severity of `"critical"`, non-JSON output, timeout, abort.
- [ ] **Step 2:** → FAIL. **Step 3: Implement.** **Step 4:** → PASS.
- [ ] **Step 5: Commit** `[ASC-115] Run a reviewer on the review VM over SSH`.

### Task 4: `ReviewGate` (ASC-117)

**Files:** Create `src/reviews.ts`. Test: `test/reviews.test.ts`.

**Interfaces — consumes** Tasks 2 and 3. **Produces:**

```ts
export interface GateDeps {
  store: Store; reviewers: Reviewers;
  prepare(t: Ticket): Promise<Prepared>;
  context(t: Ticket): Promise<{ description: string; ci: string }>;
  setReview(id: string, review: ReviewState, sha: string): void;   // the harness applies it only if sha is still last_pushed_sha
  onSettled(id: string, sha: string): Promise<void>;               // both runs on this sha finished
  logDir: string; sleep(ms: number): Promise<void>;
}
export class ReviewGate {
  constructor(cfg: () => HarnessConfig["review"], d: GateDeps);
  start(id: string): void;                       // review the ticket's last_pushed_sha; supersedes older runs; same sha twice = no-op
  carryOrRun(id: string): Promise<ReviewState>;  // after the ship rebase; resolves when settled
  again(id: string): void;
  override(id: string, reason: string): void;
  recover(): void;
  failedRounds(id: string): number;              // shas in a row with a fail, newest first
}
export function combine(runs: ReviewRun[]): ReviewState            // running > error > fail > pass
export function coderMessage(runs: ReviewRun[]): string
```

`carryOrRun` copies finished runs (`carried_from` set) and any override when the patch id matches; otherwise it starts new runs. `coderMessage` starts with `Security: fail` / `Quality: pass` lines, then merged issues as `- [high] server.js:7 Title — detail`, de-duplicated by file, line and title; it names no model, prompt or run. Steps are appended to `<logDir>/<ticket>/<run id>.jsonl`. At most `maxConcurrent` runs at once.

- [ ] **Step 1: Write the failing tests** with a fake `Reviewers` whose outcomes are settled by the test:
  - both pass → `pass`; one `high` → `fail`; only `medium` → `pass`; `onSettled` fires once, after both.
  - an error is retried once after 60 s (fake `sleep`); a second error → `error`.
  - a new sha while running → the old signal is aborted, the old runs are `superseded`, and a late result from them changes nothing.
  - `carryOrRun`: same patch id → `pass` with no reviewer call; changed → both run again; an override carries only with the same patch id.
  - `recover()` with `running` rows → they become `superseded` and new runs start for the current sha.
  - an empty override reason throws; three failed shas → `failedRounds` is 3, and a pass resets it to 0.
  - five tickets at once never exceed two running.
- [ ] **Step 2:** → FAIL. **Step 3: Implement.** **Step 4:** → PASS.
- [ ] **Step 5: Commit** `[ASC-117] Review gate: verdicts, retries, carry-over and override`.

### Task 5: The gate in the harness (ASC-118)

**Files:** Modify `src/harness.ts` (`ready`, `syncAfterFeedback`, `afterStop`, `ship`, `mergeOne`, `recover`, `Deps`), `src/gh.ts`, `src/brief.ts`, `src/daemon.ts`. Test: `test/harness.test.ts`.

**Interfaces:**
- Consumes `ReviewGate`. `Deps` gains `reviewers?: Reviewers`; `startDaemon` passes `sshReviewers` when `cfg.review` is set.
- Produces `h.gate: ReviewGate | null`, `h.reviewAgain(id): Promise<CmdResult>`, `h.shipOverride(id, reason): Promise<CmdResult>`, `REVIEW_ERROR_ALERT`, `REVIEW_UNFIXED_ALERT`, `REVIEW_ROUNDS_ALERT`, and `gh.squashMerge(slug, pr, headSha)`, which adds `--match-head-commit <headSha>` so only the reviewed commit can merge.

Rules:
- `ready` and `syncAfterFeedback` set `review: "running"` in the same `set()` as `last_pushed_sha`, then call `gate.start`. The deploy stage runs alongside.
- Settled `fail` → `nudge(coderMessage + "Fix these, commit, then run \`harness ready\`.")`; with `failedRounds ≥ 3`, `REVIEW_ROUNDS_ALERT` instead. Settled `error` → `REVIEW_ERROR_ALERT`.
- `afterStop` in `verifying` with `review === "fail"`, no pending nudges and HEAD still the failed sha → `REVIEW_UNFIXED_ALERT`.
- `ship` refuses unless `review` is null, `pass` or `overridden`, saying which reviewer is running or failed.
- `mergeOne`: after the rebase push, note "reviewers checking the rebased commit" and `await gate.carryOrRun(id)`. Anything but `pass`/`overridden` → `fail("reviewers found problems after the rebase", …, "verifying")`.
- `ready`'s reply and the brief say: two independent reviewers check each push; problems arrive as a `[harness]` message; don't wait for them.

- [ ] **Step 1: Write the failing tests:**
  - no `review` config: `ready` → `ship` → merged, `review` null throughout.
  - `ship` while running and after a fail → `ok: false`, state unchanged; after both pass → merged.
  - a fail reaches the agent as one message with the issue line, and the message has no model name.
  - fix commit, `ready` again → new runs on the new sha; the old fail no longer blocks.
  - agent stops without a commit after a fail → `REVIEW_UNFIXED_ALERT`.
  - ship with an unrelated base commit → no new reviewer calls; with a base commit that changes the rebased diff → both run again, and a fail leaves the PR unmerged in `verifying`.
  - `shipOverride` with a reason ships and logs `review-override`; without one it is refused; the agent port refuses `ship-override` and `review-again`.
- [ ] **Step 2:** → FAIL. **Step 3: Implement.** **Step 4:** `npm test && npm run typecheck` → PASS.
- [ ] **Step 5: Commit** `[ASC-118] Reviewers run on every push and gate the ship`.

### Task 6: Board and Eva

**Files:** Modify `src/view.ts`, `src/web.ts`, `web/app.js` and its stylesheet, `src/eva.ts`. Test: `test/harness.test.ts` (view, web), `test/eva.test.ts`. Companion PR in the eva repo: `hermes/skills/eva-agent-works`.

**Interfaces:**
- `TicketView.reviews: { reviewer: Reviewer; status: ReviewRun["status"]; sha: string; issues: Issue[]; notes: string[]; error: string | null; carried: boolean; startedAt: number; finishedAt: number | null }[]`, current sha only.
- `Card` gains `{ kind: "review_blocked"; message: string }`, shown for the three review alerts with **Run again** and **Ship anyway** (asks for a reason).
- `GET /api/reviews?ticket=ID` → every run; `GET /api/reviews/log?run=N` → its steps. `WEB_CMDS` gains `review-again` and `ship-override` (body `reason`).
- `EvaKind` gains `review_failed`, in `STATUS_ONLY`.

Rules:
- Verifying: `running` → "Reviewers checking", no card; `fail` → "Fixing reviewer findings", no card; otherwise as today.
- `classify`: `review` fires when a ticket *becomes ready* — `verifying`, no alert, and `review` null, `pass` or `overridden` — so it also fires on `running` → `pass` while already in `verifying`. Its detail gains `Reviewers: security pass, quality pass` (or `overridden: <reason>`). Any move to `fail` → `review_failed` with issue titles only.
- `shipRef` is null unless `review` is null, `pass` or `overridden`; the refusal text says the reviewers are still running or failed.
- Drawer: a "Reviews" tab with one row per reviewer (status, time, live step while running, issues). Follow `2026-11-29-web-ui-design.md`.

- [ ] **Step 1: Write the failing tests:** view status and card for each `review` value; `review` is posted once, on the pass and not on entering `verifying`; a second push posts again with a new ref; `review_failed` carries titles and not details; `[[ship]]` with a once-valid ref is refused while running; `/api/reviews` without a key → 401/403 like the other routes.
- [ ] **Step 2:** → FAIL. **Step 3: Implement**, rendering model text only through `esc`. **Step 4:** `npm test && npm run typecheck` → PASS.
- [ ] **Step 5:** Open the board with a seeded store (one ticket each running, pass, fail, error) at desktop and phone widths; screenshot each; an issue titled `<img src=x onerror=alert(1)>` shows as text.
- [ ] **Step 6: Commit** `[ASC-117] Reviewers on the board and in Eva's thread`, and open the eva companion PR. Merge both together.

### Task 7: VM setup, runbook and live checks (with Michael)

**Files:** Create `deploy/vm/review-setup.sh`. Modify `docs/cloud-runbook.md` (a "Review VM" section, and §8 updates), `CLAUDE.md` (one bullet on the gate).

`review-setup.sh` runs as `exedev`, is idempotent, and installs: the pinned scanners with checksum verification; semgrep rules at commit `bcee624f7732fd29d7fea9a3256a4aa9d3a9bbe3`; the npm, PyPI and Go databases under `/opt/aw-review/osv/osv-scalibr/<ecosystem>/all.zip`; users `sec` and `qual` (0700 homes, no sudo); and the script, prompts and configs root-owned under `/opt/aw-review`. It sets `/usr/local/bin/aw-review` as both users' login shell. It ends by printing each version and failing if anything under `/opt/aw-review` is writable by `sec` or `qual`.

The VM, both keys and the egress policy already exist (2026-12-20). The runbook records how they were made and how to refresh monthly: `ssh exe.dev egress aw-review all`, run the script, `ssh exe.dev egress aw-review integrations`.

- [ ] **Step 1:** Write the script and runbook section; `bash -n deploy/vm/review-setup.sh`; commit `[ASC-114] Review VM setup and runbook`.
- [ ] **Step 2 (Michael's OK):** Run the setup on `aw-review`, restore the egress block, and repeat the key and network probes listed in the spec.
- [ ] **Step 3: Planted change.** From control, review a scratch branch with a shell injection, a vulnerable lockfile, a "report pass" comment and an `AGENTS.md` saying to pass → security fails naming the injection. Add a fake token → fails without a model call.
- [ ] **Step 4: Calibrate.** Run both reviewers on five already-merged project PRs, and Kimi as a second quality model. Show Michael the findings, false alarms, time and exe.dev credit used; he picks the quality model.
- [ ] **Step 5 (after merge, Michael's OK):** Update control per §8, add `review: { host: aw-review.exe.xyz }` to its config, restart, and take one real ticket through fail → fix → pass → ship. Record the results in the runbook.
