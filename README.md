# Agent Works

Linear tickets → isolated git worktrees → interactive Claude Code sessions in tmux → draft PR → deploy to exe.dev → you verify → CI → squash-merge.

It runs your local `claude` CLI, so all usage is on your Claude subscription. Nothing calls the Claude API.

Design: [`docs/superpowers/specs/2026-11-25-local-harness-design.md`](docs/superpowers/specs/2026-11-25-local-harness-design.md)

## Setup

```bash
npm install
npm link                                   # puts `harness` (and `agent-works`) on your PATH
mkdir -p ~/.agent-works
cp config.example.yaml ~/.agent-works/config.yaml   # map Linear projects → repos
echo 'LINEAR_API_KEY=lin_api_...' > ~/.agent-works/.env         # Linear → Settings → Security & access → API
harness start                              # creates tmux session "harness" and attaches
harness web                                # opens Agent Works, the web board, in your browser
```

Requirements: Node ≥ 24, tmux ≥ 3.2, `gh` (authenticated), and `claude` on PATH.

`~/.agent-works/config.yaml`:

```yaml
projects:
  Tenant Fit:              # Linear project name
    repo: ~/dev/tenant-fit
  Cherry Chores:
    repo: ~/dev/cherry-chores
    baseBranch: main       # optional
```

See `config.example.yaml` for the optional settings.

## Deploys live in the repo

A repo opts into deploy-for-verification by committing an **executable `.harness/deploy`** script. The harness config knows nothing about deploys.

The harness runs `./.harness/deploy <branch>` from the ticket's worktree. The script gets these environment variables:

| variable | value |
|---|---|
| `HARNESS_BRANCH` | the ticket's branch (or the base branch after a merge) |
| `HARNESS_BASE_BRANCH` | the repo's base branch |
| `HARNESS_TICKET` | the ticket ID (branch deploys only) |
| `HARNESS_WORKTREE` | the worktree path (branch deploys only) |
| `HARNESS_MODE` | `branch` when deploying a ticket's branch for you to verify; `main` when restoring the base branch after a merge (only if nothing else is queued) |

How the harness treats the script:

- **Exit code:** 0 means success. Anything else fails the deploy, and the log tail is sent to the agent.
- **URL:** the last `http(s)://` URL the script prints is shown on the dashboard and posted to Linear as the place to verify.
- **One branch at a time:** only one branch per repo is deployed at once. Other tickets queue.

Example for tenant-fit:

```bash
#!/usr/bin/env bash
# .harness/deploy
set -euo pipefail
./scripts/sandbox-deploy.sh "$1"
echo "https://tenant-fit.exe.xyz/"
```

**Folder trust.** Claude Code asks you to trust each new folder. Every ticket gets a new worktree under `~/.agent-works/worktrees`, so each new session may stop on that prompt. The dashboard flags these sessions as **⚠ NEEDS YOU**. Press enter on the row, then accept the prompt.

## Agent Works (web board)

`harness web` opens the board at `http://127.0.0.1:<port>/` in your browser. The tmux session stays as the engineering view, and both work at the same time.

- **The line.** Each ticket is a robot on one of four stations: Building, Deploying, Your review, Shipping. Its hard hat is the project's colour, and its face shows what it's doing. A flashing orange beacon means it needs you.
- **Waiting on you.** The right-hand column holds a card for everything that needs you:
  - **A question:** click an option or type your own answer.
  - **A permission prompt:** shows the command and the same choices as the terminal.
  - **A deploy ready to try:** link, the agent's notes on what to check, feedback, and Ship it.
  - **A stopped agent:** its last message, with a reply box.
  - **A session that isn't running:** Restart.
- **Robot detail.** Click a robot for its timeline (a readable log of its messages and steps), a live terminal (the real tmux pane; type into it as you would in tmux), and the files it changed. The box at the bottom sends the agent a message.

Cards answer prompts by pressing the matching keys in the agent's tmux pane, so answering in tmux instead works too. Multi-select questions need the terminal tab.

**Settings.** The Settings button (top right) edits `~/.agent-works/config.yaml`: projects, how many agents run at once, permission mode, Linear key and state names, timing. Saving keeps the file's comments, and most changes apply immediately. Port, tmux session name and worktree folder apply at the next `harness start`. Hand edits to the file are picked up too. If one breaks the file, the board says so and the harness keeps running on the last good settings. Each project shows whether its repo has the base branch and an executable `.harness/deploy` on it.

**Access.** The board can type into your Claude sessions, so it's locked to this machine and to a random key in `~/.agent-works/web-key`. `harness web` (and `harness start`) print the URL that includes the key. Opening that URL once signs the browser in.

## Eva, the manager of the workers

Agent Works can report to Eva (hermes, in the `eva` repo) whenever something
happens that you'd want to know about. That covers an agent asking a question,
waiting on a permission, stopping to wait for you, having work ready to review,
shipping stopping on CI or a conflict, and a merge. Eva then decides whether to
reach you, at the desk or over Slack.

- **What hermes is told.** Events wait `eva.settleSec` (60s), then go out as one
  digest to hermes' OpenAI-compatible API (`POST {eva.url}/chat/completions`,
  `X-Hermes-Session-Key: agent-works`, one session id per day). Anything no longer
  true by then is dropped, such as a question you already answered at the desk.
  It's fire-and-forget: a failed send is logged (`eva-error`) and not retried.
  Eva's one-line reply is logged as `eva-reply`.
- **Notify only.** Eva can't answer the agents. You still answer in the pane or
  on the board. The board URL is sent to her without its key.
- **Setup.** Add the following to `config.yaml`:
  ```yaml
  eva:
    url: https://orbit-python.exe.xyz/v1   # hermes' API server, ending in /v1
  ```
  Put `HERMES_API_KEY=…` (hermes' `API_SERVER_KEY`) in `~/.agent-works/.env`, then
  restart the daemon. `harness daemon` prints whether Eva is on.
- **Eva's side.** The `eva-agent-works` hermes skill lives in the eva repo
  (`hermes/skills/eva-agent-works/`, ASC-93). It tells Eva what each event means
  and when it's worth interrupting you. The eva repo is Eva's skill marketplace
  (ASC-94): new Eva skills go there, and hermes pulls them through its own skill
  install path. Don't copy skills to the host by hand.

## Day to day

1. Create a Linear ticket in a configured project and move it to **Todo**.
2. Within `pollIntervalSec`, the harness:
   - creates `~/.agent-works/worktrees/<repo>/<TICKET>` on Linear's branch name
   - opens a tmux window named after the ticket that runs `claude`, briefed on the harness, the ticket, and sibling work
   - moves the ticket to **In Progress**
3. The dashboard (window 0) shows every ticket. **⚠ NEEDS YOU** means a permission prompt, a question, or a stopped agent. Press **enter** to jump to that agent's window and `prefix + 0` to come back. The tmux status bar shows the count from any window.
4. When the agent is done, it commits and runs `harness ready` without asking you first. The harness pushes the branch, opens a draft PR, and runs the repo's `.harness/deploy` if it has one. Once the deploy succeeds, the ticket moves to **In Review** and the agent tells you the URL to verify. Agents don't ask you to review anything that isn't deployed yet.
5. Verify at the deployed URL and give feedback in the agent's pane. When the agent finishes a round of changes, the harness pushes and redeploys automatically.
6. Say **"ship it"** in the pane, or press **s** on the dashboard. The harness then:
   - rebases onto the base branch
   - marks the PR ready and waits for CI
   - squash-merges, moves the ticket to **Done**, and removes the window and worktree
   - tells sibling agents to rebase
   - deploys the next queued ticket, or redeploys the base branch (`HARNESS_MODE=main`)

### Dashboard keys

| key | action |
|---|---|
| enter | jump to the agent's window |
| s | ship |
| v | deploy this ticket now (whoever is currently deployed goes back in the queue) |
| d | redeploy |
| n | deliver queued `[harness]` messages now |
| r | restart/resume the claude session (or retry a failed start) |
| x x | abandon the ticket (branch is kept) |
| g / G | grid view on / off (tile all agents in one `agents` window) |
| p | poll Linear now |
| q | quit the UI (the daemon keeps running) |

### Seeing agents side by side

Press **g** on the dashboard, or run `harness grid`, to tile every agent into one `agents` window. Each pane is labeled with its ticket ID, and new agents join the grid automatically. **G** or `harness ungrid` puts each agent back in its own window.

In the grid:

- **Click** a pane to type into it (mouse support is on for the harness session).
- **Ctrl‑b z** zooms the current pane to full screen and back.
- **Ctrl‑b 0** returns to the dashboard.

The harness tracks agents by tmux pane ID, so moving panes around by hand doesn't confuse it either.

### Concurrency rules

- `maxConcurrentAgents` counts only agents that are actively coding. Tickets waiting on you to verify or merge don't block new pickups. `maxLiveSessions` caps the total number of open sessions.
- After every turn, the harness records which files each ticket has touched. When two tickets touch the same file, both agents get a `[harness]` heads-up.
- Merges are serialized per repo. After each merge, the other agents in that repo are told to rebase.
- Only one branch per repo is deployed at a time. Other tickets wait as `waiting_deploy`, shown as `queued(n)` on the dashboard.
- The harness only types `[harness]` messages into a pane when all of these hold:
  - the agent is idle
  - the agent isn't waiting on you
  - the pane has been quiet for `nudgeQuietSec`

  Otherwise the messages queue on the dashboard until you press **n**.

## Layout

```
bin/harness.mjs          CLI entry (tsx)
bin/harness-hook.mjs     Claude Code hook → daemon (spools to disk if daemon is down)
bin/harness-alerts.mjs   tmux status-line helper
src/harness.ts           core orchestration (pickup, hooks, ready, deploy lease, ship queue, nudges)
src/daemon.ts            HTTP API on 127.0.0.1:<port>, poll + tick loops
src/dashboard.tsx        Ink TUI (tmux engineering view)
src/web.ts               web board server: auth, /api/* routes
src/view.ts              ticket → station, robot face, status, card
src/transcript.ts        Claude transcript (JSONL) → timeline
web/                     Agent Works front end (vanilla JS, xterm.js from node_modules)
src/eva.ts               tells Eva (hermes) what needs you: event policy, digest, send
src/brief.ts             system-prompt brief that makes Claude harness-aware
src/{linear,gh,git,tmux,store,config}.ts
```

State is kept in `~/.agent-works/`:

| path | contents |
|---|---|
| `state.db` | SQLite state |
| `sessions/<TICKET>/` | brief, hook settings, `launch.sh` |
| `logs/<TICKET>/` | deploy logs |
| `spool/` | hook events received while the daemon was down |
| `web-key` | key for the web board (delete it and restart the daemon to sign every browser out) |

## Development

```bash
npm test          # node:test; real git, fake Linear/tmux/gh
npm run typecheck
```
