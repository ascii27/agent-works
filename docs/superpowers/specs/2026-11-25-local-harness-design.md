# Local Harness — Design

Date: 2026-11-25
Status: Draft for approval

## Intent

Today the flow is manual: create a Linear ticket, `cd` into the repo, start `claude`, ask it to read the ticket and work on it, then shepherd the branch, PR, CI, merge and deploy by hand.

The harness automates all of that and gives **one pane of glass** — a tmux session — where every running agent is visible, and where the user can jump into any agent's live Claude session to answer questions or give feedback.

It runs **local interactive `claude`** sessions so the work is billed to the user's Claude subscription, never the Claude API.

It is a standalone TypeScript project the user builds and iterates on — not a bundle of Claude skills that needs Claude to install it (the main objection to Cyrus). Cyrus is fair game for inspiration.

## Goals

1. Poll Linear for tickets in **Todo** in configured projects and start an agent for each, up to a concurrency limit.
2. Each ticket gets its own **git worktree + branch** and its own **tmux window** running interactive `claude` in that worktree.
3. A **dashboard** (tmux window 0) shows every ticket's state, highlights agents that need the user, and lets the user jump into any agent's pane.
4. **Linear is kept current**: state transitions and progress comments.
5. When an agent finishes, the harness pushes the branch, opens a **draft PR**, and — if the repo has an exe.dev VM — **deploys the branch to the VM** so the user can verify the real experience and give feedback in the agent's pane.
6. After the user **explicitly approves** ("ship"), the harness rebases, marks the PR ready, waits for CI, **squash-merges** on green, and cleans up.
7. The harness is **aware of concurrent work in the same repo**: it tells agents about overlapping files, serializes merges per repo, nudges other branches to rebase after a merge, and arbitrates who holds a shared exe.dev VM.
8. **Claude knows it is inside the harness**: each session is briefed on the harness, its purpose, its ticket, sibling work, and the `harness` CLI it can call.

## Non-goals

- Using the Claude API / Agent SDK for the agents. (The harness itself may use the Linear API and `gh`.)
- Multi-user or team use; running anywhere but the user's Mac.
- A web UI. The terminal is the interface.
- Tickets that span multiple repos. One Linear project = one repo.
- Production-grade deploy safety (blue/green, rollback). These are personal projects; deploying is safe.

## Anti-goals (failure even if it "works")

- Merging anything the user has not explicitly approved. Approval = the user pressing `s` on the dashboard, running `harness ship`, or telling the agent "ship it" in its pane (the agent is trusted to relay that).
- Two agents silently clobbering each other — same files, same VM, or racing merges.
- An agent that needs input sitting unnoticed. "Needs you" must be loud on the dashboard.
- The harness losing track of a session after a crash/restart, leaving orphaned worktrees or tmux windows.
- Requiring Claude to set up or operate the harness.

## Constraints

- macOS, zsh, Node 25 available; `tmux`, `gh` (authenticated), `claude` on PATH.
- `claude` CLI supports `--session-id`, `--resume`, `--settings <file|json>`, `--append-system-prompt`, `--permission-mode`, `--name`. The harness relies on these.
- Linear access via a personal API key (`LINEAR_API_KEY`) and `@linear/sdk`.
- GitHub operations via the `gh` CLI (already authenticated) — no separate token management.
- exe.dev is managed over SSH. Each repo deploys differently today (e.g. `tenant-fit/scripts/sandbox-deploy.sh [branch]`, `eva/wallboard/deploy/deploy.sh`, `cherry-chores` does `git pull` + build on the VM), so the deploy step is **a per-repo command**, not harness logic.

## Approaches considered

- **A. TypeScript daemon + tmux + Claude Code hooks + SQLite (chosen).** One Node process polls Linear, drives tmux, receives hook callbacks on a local HTTP port, and renders an Ink dashboard. Matches Cyrus's stack so ideas port directly; Linear's official SDK is TS.
- **B. Go daemon, same architecture.** Single binary, but no official Linear SDK and harder to borrow from Cyrus.
- **C. Shell scripts + tmux.** Fastest to start; falls apart under concurrency, conflict tracking and CI polling.

User chose **A (TypeScript)**.

## Decided by the user

- Standalone TS project, iterated on independently.
- tmux is the pane of glass; the user talks to agents directly in their panes.
- Claude Code hooks are how the harness learns session state.
- **One Linear project per repo.**
- **Deploy to exe.dev happens before merge**, right after the agent finishes, so the user verifies on the real deployed experience and gives feedback. Deploying is always safe (personal projects).
- Merge only after the user verifies.

## Design

### Components

```
harness (single Node process, runs in tmux window 0)
├── config        harness.config.ts — projects → repos, exe.dev, limits
├── store         SQLite (~/.local-harness/state.db) — tickets, sessions, leases, events
├── linear        poller + updater (@linear/sdk)
├── workspace     git worktree + branch lifecycle
├── sessions      tmux windows running `claude`; send-keys nudges
├── hooks server  127.0.0.1:<port> — receives Claude Code hook events
├── ship          PR / CI / merge pipeline, per-repo merge queue
├── deploy        exe.dev deploy runner + per-VM lease
├── dashboard     Ink TUI in window 0
└── cli           `harness` binary — used by the user AND by agents
```

### Config (`harness.config.ts`, in the harness repo or `~/.local-harness/`)

```ts
export default {
  pollIntervalSec: 30,
  maxConcurrentAgents: 3,
  worktreeRoot: "~/.local-harness/worktrees",
  claude: { permissionMode: "auto", extraArgs: [] },
  projects: [
    {
      linearProject: "Tenant Fit",
      repo: "~/dev/tenant-fit",
      baseBranch: "main",
      exe: {
        vm: "tenant-fit",                                   // → https://tenant-fit.exe.xyz
        deploy: "./scripts/sandbox-deploy.sh {branch}",     // run with cwd = worktree
        deployMain: "./scripts/sandbox-deploy.sh main",     // optional; restore VM after merge
        paths: ["web/**", "train/**"],                      // optional; deploy only if diff touches these
      },
    },
    { linearProject: "Cherry Chores", repo: "~/dev/cherry-chores" }, // no exe.dev
  ],
};
```

Placeholders available in deploy commands: `{branch}`, `{worktree}`, `{vm}`, `{ticket}`.

### Ticket lifecycle (harness state)

```
queued → starting → working ⇄ needs_input
                      ↓ (agent runs `harness ready`)
                 publishing (push, draft PR)
                      ↓
           [has exe?] waiting_vm → deploying → verifying ⇄ working (feedback)
           [no exe ]                          → verifying
                      ↓ (user: `harness ship`)
                 merge_queued → rebasing → ci_running → merging
                      ↓                       ↓ CI fail → working (failure sent to agent)
                 [deployMain] → done (cleanup)
any → failed / paused (user can retry, resume, or abandon)
```

### Linear mapping

| Harness event | Linear |
|---|---|
| picked up | → **In Progress**, comment "Picked up by local harness, branch `X`" |
| `harness note "…"` from agent | comment |
| publishing done | comment with PR link |
| deployed to VM | comment with `https://<vm>.exe.xyz` |
| ready to verify | → **In Review** |
| CI failed | comment with failing check |
| merged | → **Done**, comment with merge commit |
| failed / abandoned | comment with reason; state left for the user |

State names resolved per team via the Linear API at startup; config may override names if a team uses different ones.

Pick-up rule: Todo issues in configured projects, oldest first by priority then created date, skipping any already tracked in the store. A comment from the harness is the idempotency marker if the store is lost.

### Starting a session

1. `git -C <repo> fetch` then `git worktree add <worktreeRoot>/<repo>/<TICKET-ID> -b <ticket-branch-name> origin/<baseBranch>`. Branch name = Linear's suggested `branchName` for the issue.
2. Write a session settings file (outside the worktree, e.g. `~/.local-harness/sessions/<TICKET>/settings.json`) containing **hooks** for `Notification`, `Stop`, `UserPromptSubmit`, `SessionStart`, each invoking `harness hook <event>` (reads hook JSON on stdin, posts to the daemon with `HARNESS_TICKET`).
3. Write the **brief** (below) to `~/.local-harness/sessions/<TICKET>/brief.md`.
4. `tmux new-window -t harness -n <TICKET-ID> -c <worktree>` with env `HARNESS_TICKET`, `HARNESS_PORT`, running:
   `claude --session-id <uuid> --name <TICKET-ID> --settings <settings.json> --permission-mode <mode> --append-system-prompt "$(cat brief.md)" "<kickoff prompt>"`
5. Session uuid stored so a dead window can be restarted with `claude --resume <uuid>`.

### The brief (what makes Claude harness-aware)

Appended system prompt, regenerated at start and summarized into nudges later:

- You are running inside **local-harness**, which automates Linear tickets → worktree → PR → verify → merge → deploy for this user. The user watches all agents from a tmux dashboard and may type into this pane at any time.
- Your ticket: ID, title, description, comments, linked attachments.
- Your worktree/branch; base branch; repo.
- **Sibling work** in this repo: other active tickets, their branches, and files they've touched so far. Avoid gratuitous edits in overlapping files; mention overlaps to the user.
- exe.dev: whether this repo deploys, the VM URL, that the harness deploys for you.
- What the harness does vs. what you do: you write code, tests, and commit. **Do not push, open PRs, merge or deploy yourself** — call the CLI.
- CLI available to you:
  - `harness ready` — "my work is done": harness pushes, opens a draft PR, deploys if configured, flags the user to verify.
  - `harness note "<text>"` — post a progress comment to Linear.
  - `harness siblings` — current sibling work & touched files.
  - `harness deploy` — redeploy current branch (after feedback fixes).
  - `harness status` — this ticket's harness state.
- When the user says something like "ship it" in your pane, run `harness ship`.

Kickoff prompt: "Work on ticket <ID>. Read the brief, plan, implement, test, commit, then run `harness ready`. Ask me if anything is unclear."

### Hooks → state

| Hook | Effect |
|---|---|
| `SessionStart` | session alive |
| `UserPromptSubmit` | `working` |
| `Notification` | `needs_input` (permission prompt or idle waiting) — dashboard alert, optional macOS notification via `osascript` |
| `Stop` | turn ended. If state was `working`, becomes `idle`. If the ticket holds its VM lease and branch HEAD moved since last deploy, auto-push + redeploy. |

`idle` without `harness ready` = agent stopped and is probably asking a question → shown as needs-you.

### Nudges (harness → agent)

The harness types into an agent's pane with `tmux send-keys` **only when the agent is idle** (after `Stop`); otherwise messages queue. Used for: CI failure output, deploy failure output, "main moved, please rebase onto origin/<base> and resolve conflicts", sibling overlap warnings. Each nudge is prefixed `[harness]` so the user can tell it apart.

### Concurrency awareness

- **Touched files**: after every `Stop`, the harness computes `git diff --name-only origin/<base>...HEAD` plus uncommitted changes for each active ticket and stores it. New overlaps between siblings trigger a nudge to both agents and a dashboard marker.
- **Merge queue**: one merge in flight per repo. Ship requests queue FIFO.
- **After a merge**: every other active ticket in that repo gets a rebase nudge. Tickets already in `verifying` are rebased by the agent then redeployed if they hold the VM.
- **Pre-merge rebase**: the ship pipeline rebases the ticket's branch on latest base. If that conflicts, the harness aborts the rebase, nudges the agent to resolve, and returns the ticket to `working`.

### exe.dev VM lease

A VM can show only one branch at a time, so each VM has a **lease**:

- On `harness ready` for a ticket whose diff touches `paths` (or any diff if `paths` is unset): if the VM is free, acquire and deploy; else state `waiting_vm`, FIFO queue.
- Dashboard shows the lease holder per VM. User can press `v` on any row to take the VM (preempts; previous holder goes back to `waiting_vm`).
- Lease is released when the holder merges, is abandoned, or the user releases it. On release: deploy the next queued ticket, else run `deployMain` if configured.
- All deploys to a VM are serialized (one process at a time). Deploy output is logged to `~/.local-harness/logs/<TICKET>/deploy-*.log`; failures are nudged to the agent.

### Ship pipeline (`harness ship <ticket>`, from dashboard `s`, CLI, or the agent)

1. Enqueue in repo merge queue. When at head:
2. `git fetch`; rebase on `origin/<base>`; force-push-with-lease. Conflict → back to agent.
3. `gh pr ready`; wait on `gh pr checks` (poll). No checks configured = pass.
4. Fail → nudge agent with the failing check summary and log tail; state `working`. User re-ships after fix.
5. Pass → `gh pr merge --squash --delete-branch`.
6. Linear → Done. Release VM lease. Rebase-nudge siblings.
7. Cleanup: close tmux window, `git worktree remove`, keep logs and session uuid.

### Dashboard (window 0, Ink)

```
 local-harness   3/3 agents   polling in 12s                                 
 TICKET    PROJECT       STATE          AGE   PR    VM            NOTE
▶ TF-41    Tenant Fit    ⚠ NEEDS YOU    12m   —     —             permission: Bash(npm i)
  TF-39    Tenant Fit    verifying      48m   #88   ● tenant-fit  overlaps TF-41: web/app.tsx
  CC-12    Cherry Chores working        5m    —     —
  TF-38    Tenant Fit    waiting_vm     1h    #87   queued(1)
 ─────────────────────────────────────────────────────────────────────────────
 enter jump · s ship · v take VM · d redeploy · r restart session · x abandon · q quit
```

Enter = `tmux select-window` to that agent. A tmux status-line segment shows the count of needs-you agents so it's visible from any window; `prefix + 0` returns to the dashboard.

### CLI

`harness start` (create/attach tmux session, start daemon in window 0) · `harness stop` · `harness status` · `harness ship|ready|note|deploy|siblings|abandon|restart <ticket>` · `harness hook <event>` (internal). CLI talks to the daemon over its local HTTP port; ticket defaults to `$HARNESS_TICKET`.

### Recovery

On daemon start: load store; for each non-terminal ticket, check tmux window exists and worktree exists. Missing window → mark `paused`, user can `r` to `claude --resume <uuid>` in a new window. In-flight ship/deploy steps are re-entrant (each step checks real state — PR status, branch HEAD — before acting).

## Revisions after first build (user feedback, 2026-11-25)

These replace the "Config" and "exe.dev VM lease" sections below.

- **Config is YAML**: `~/.local-harness/config.yaml`. `projects` maps each Linear project name to `{ repo, baseBranch? }`. Every other setting is optional.
- **Deploys live in the repo, not the config.** A repo opts in by committing an executable `.harness/deploy`. The harness runs `./.harness/deploy <branch>` with `cwd` set to the worktree and these environment variables: `HARNESS_BRANCH`, `HARNESS_BASE_BRANCH`, `HARNESS_TICKET`, `HARNESS_WORKTREE`, and `HARNESS_MODE` (`branch` or `main`).
  - Exit code 0 means success.
  - The last URL the script prints is treated as the verify URL.
  - The VM details live in the script.
- **Lease per repo instead of per VM.** Only one branch per repo is deployed at a time. The state `waiting_vm` is renamed `waiting_deploy`, and the CLI command `take-vm` is renamed `take-deploy`.
- **After a merge,** if nothing is queued, the harness runs the base branch's own `.harness/deploy` from a temporary detached worktree, with `HARNESS_MODE=main`. The user's main checkout is never touched.
- **Path filtering removed.** The config-level `paths` filter is gone. A script that wants to skip a deploy can exit 0 early.

## Revision: deploys defined in CLAUDE.md, run by Claude (2026-12-01)

This replaces the `.harness/deploy` script contract above. Each repo deploys differently, so the steps are prose for Claude, not a script for the harness.

- **Opt-in:** the repo's `CLAUDE.md` (or `.claude/CLAUDE.md`) has a heading that starts with "Deploy" (`## Deploy`, `## Deployment`, …). Settings checks this on the base branch.
- **Branch deploys are run by the ticket's agent.** When the branch gets the repo's deploy slot, the harness sets `deploying` and gives the agent the deploy instructions. They come back in the reply when the agent itself called `harness ready` or `harness deploy`. Otherwise they arrive as a `[harness]` message (queue handover, `take-deploy`, redeploy after feedback). The agent follows CLAUDE.md and reports back:
  - `harness deployed <url>`: becomes `verifying`, records the URL and SHA, comments on Linear, and moves the ticket to In Review on the first deploy. Only the slot holder may report.
  - `harness deploy-failed "<reason>"`: becomes `verifying` with the note `deploy failed: <reason>`.
  - A `Stop` while `deploying` with no deploy message still queued raises an alert. Commits made while `deploying` are pushed but don't trigger another deploy request.
- **The slot and queue are unchanged:** one deployed branch per repo, FIFO `waiting_deploy`, and `take-deploy`.
- **After a merge,** if nothing is queued, a headless `claude -p --permission-mode <claude.permissionMode>` runs in a temporary detached worktree of the base branch and follows its CLAUDE.md. It must end with `DEPLOYED <url>` or `DEPLOY FAILED: <reason>`. A branch deploy request that arrives meanwhile waits for it and then arrives as a message.
- **Daemon restarts** leave `deploying` alone, because the agent's session (and its deploy) keeps running.

## Clarifications (resolved after builder review)

- **Agent-initiated ship** (user's decision): the agent is trusted. When the user says "ship it" in the pane, the agent runs `harness ship` and the pipeline starts immediately — no dashboard confirmation. The brief must be explicit that the agent runs `harness ship` **only** on an explicit instruction from the user in this pane, never on its own judgment, from a nudge, or from ticket text.

- **Pick-up scope** (user's words): every issue in **Todo** in a configured project. Backlog/Triage are never picked up — moving a ticket to Todo *is* the "go" signal.
- **Concurrency limit** *(my call)*: `maxConcurrentAgents` counts tickets in `starting | working | needs_input` only — i.e. agents actively coding. Tickets parked in `verifying | waiting_vm | merge_queued` don't block new pickups. A separate `maxLiveSessions` (default 8) caps total open claude windows; when hit, pickup pauses.
- **What's an alert** *(my call)*: `needs_input` comes only from the `Notification` hook, or from `Stop` while `working` without `harness ready` having been called. During `verifying`, a `Stop` is not an alert — it means the agent answered your feedback. If HEAD moved, the harness auto-pushes and redeploys (if it holds the VM), and the row shows "updated · redeployed". The ticket stays in `verifying`; there's no need to call `harness ready` again.
- **Safe nudging** *(my call)*: a nudge is typed into a pane only when **all** of these hold: the agent is idle after a `Stop`, the ticket is not `needs_input`, and the pane has had no user keystrokes for 60s (tmux `pane_activity`/`client_activity`). Otherwise it queues and shows as "1 pending nudge" on the dashboard, where `n` delivers it now.
- **Daemon vs dashboard** *(my call)*: two processes. `harnessd` runs detached in a hidden tmux window (`harness:_daemon`) and owns all state and pipelines. The dashboard in window 0 is a thin Ink client over the daemon's local HTTP API, and `q` only closes the UI. If the daemon is down, `harness hook` appends events to `~/.local-harness/spool/*.jsonl`, and the daemon replays the spool on start.
- **Ship needs a clean, idle agent** *(my call)*: the ship pipeline runs only when the agent is idle and the worktree is clean. If the tree is dirty, the harness nudges the agent to commit and holds the ticket at the head of the merge queue. The agent can't edit mid-rebase, because ship moves the ticket to `merging`. While a ticket is `merging`, the brief tells the agent not to touch the tree, and the harness waits on any prompt it sees via `UserPromptSubmit`.
- **Linear changes under a running ticket** *(my call)*: the poller re-reads tracked tickets each cycle. **Canceled** or **Done** set externally → the ticket is `paused`, the agent gets a nudge, and the dashboard flags it. The user then abandons or resumes it. Edits to the description or new comments → a nudge to the agent: "ticket updated: …".

## Left to the builder

- Module layout, libraries beyond `@linear/sdk` and Ink, SQLite driver.
- Exact hook JSON handling and HTTP API shape between CLI and daemon.
- Test strategy (expect fakes for Linear/gh/tmux/ssh behind small interfaces).
- Whether to also fire macOS notifications.
- Log retention.
