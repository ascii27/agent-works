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

## Deploys live in the repo's CLAUDE.md

Each repo deploys differently, so deploys are written down for Claude rather than scripted for the harness. A repo opts into deploy-for-verification by giving its `CLAUDE.md` (or `.claude/CLAUDE.md`) a heading that starts with **Deploy**, such as `## Deploy` or `## Deployment`, followed by instructions. The harness config knows nothing about deploys.

How deploys run:

- **The ticket's agent deploys.** After `harness ready`, the branch gets the repo's deploy slot and the agent is told to deploy it by following CLAUDE.md. You can watch it happen in the agent's pane, and it fixes problems it can fix. It reports back with `harness deployed <url>`, or `harness deploy-failed "<reason>"` if it can't deploy.
- **URL:** the URL the agent reports is shown on the dashboard and posted to Linear as the place to verify. The ticket moves to **In Review** on the first deploy.
- **One branch at a time:** only one branch per repo is deployed at once. Other tickets queue, and their agent is messaged when it's their turn. If an agent stops without reporting, the dashboard flags it.
- **After a merge:** if nothing is queued, a headless `claude -p` (using your `claude.permissionMode`) follows the base branch's CLAUDE.md from a scratch worktree to put the base branch back. Its log is in `~/.agent-works/logs/_main/`.

Example for tenant-fit's `CLAUDE.md`:

```markdown
## Deploy

Deploy a branch to the sandbox VM with `./scripts/sandbox-deploy.sh <branch>`. It takes about two minutes.
The app is then live at https://tenant-fit.exe.xyz/. If the script fails on migrations, run
`./scripts/sandbox-reset-db.sh` and deploy again.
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

**Settings.** The Settings button (top right) edits `~/.agent-works/config.yaml`: projects, how many agents run at once, permission mode, Linear key and state names, timing. Saving keeps the file's comments, and most changes apply immediately. Port, tmux session name and worktree folder apply at the next `harness start`. Hand edits to the file are picked up too. If one breaks the file, the board says so and the harness keeps running on the last good settings. Each project shows whether its repo has the base branch and a Deploy section in CLAUDE.md on it.

**Access.** The board can type into your Claude sessions, so it's locked to this machine and to a random key in `~/.agent-works/web-key`. `harness web` (and `harness start`) print the URL that includes the key. Opening that URL once signs the browser in.

## Eva, the manager of the workers

Agents and Eva (hermes, in the `eva` repo) talk over Slack, in both directions
(ASC-95). When something happens that you'd want to know about, Agent Works posts
it in `#agent-works`, in the ticket's own thread, and @mentions Eva. That covers
an agent asking a question, waiting on a permission, stopping to wait for you,
having work ready to review, shipping stopping on CI or a conflict, and a merge.
Eva decides whether to reach you, at the desk or in Slack. Your answer comes back
the same way: you, or Eva relaying what you told her, reply in the thread, and
Agent Works types it into the agent's pane and confirms in the thread.

- **One thread per ticket.** The first post opens it (`*ASC-95* · title · Linear`).
  Events wait `slack.settleSec` (60s) and go out as one message per ticket.
  Anything no longer true by then is dropped, such as a question you already
  answered at the desk. A merge is posted without the mention, as FYI. A failed
  post is logged (`eva-error`) and not retried; the board still shows everything.
- **Replies are directives.** Each message ends with the exact reply to use. The
  ref (`#q…` for a question, `#p…` for a permission prompt) names the prompt, so an
  answer can never land on a newer one.

  | Reply in the thread | What happens |
  |---|---|
  | `[[answer 2 #q1a2b3]]` | picks option 2 (one directive per question, in order) |
  | `[[answer #q1a2b3: make it blue]]` | answers in words |
  | `[[allow #p1a2b3]]` | approves the permission prompt **this once** |
  | `[[deny #p1a2b3: use pnpm]]` | refuses it, optionally saying what to do instead |
  | `[[tell: the CI failure is flaky, re-run it]]` | types a message into the agent's pane |
  | `[[status]]` | replies with where the ticket is, and asks a busy agent for an update |

  Anything else in the thread is conversation and is ignored.
- **Only you decide.** Directives are accepted only from your Slack user
  (`slack.michael`) and Eva's (`slack.eva`), who only relays what you confirmed.
  Everyone else's are ignored. "Always allow" is never picked. Shipping is never
  accepted over Slack: `[[ship]]`, or a message that mentions shipping, is refused.
  Messages typed in from Slack start with `[slack · Michael]` or
  `[slack · Eva, for Michael]`, and the agents' brief says those never count as
  approval to ship. Edits to a Slack message are ignored too.
- **Setup.** Create a Slack app called *Agent Works* from the manifest in
  `docs/superpowers/specs/2026-12-02-eva-slack-design.md`, install it, and invite
  it (and Eva) to `#agent-works`. Then open the board's **Settings → Slack and
  Eva** and fill in the channel id, Eva's and your Slack user ids, the bot token
  (`xoxb-…`) and the app-level token (`xapp-…`, with `connections:write`).
  **Test connection** signs in with both tokens, checks the bot is in the channel,
  and shows whose user ids you entered; **Send a test message** also posts one.
  Ids are saved under `slack:` in `config.yaml`, and tokens go to
  `~/.agent-works/.env` as `AGENT_WORKS_SLACK_BOT_TOKEN` and
  `AGENT_WORKS_SLACK_APP_TOKEN`. Everything applies without a restart. The panel
  shows whether Agent Works is listening for replies. Replies arrive over Socket
  Mode, an outbound WebSocket, so nothing on the Mac is exposed.
- **Eva's side.** The `eva-agent-works` hermes skill lives in the eva repo
  (`hermes/skills/eva-agent-works/`). It says when an event is worth interrupting
  you for, and how to relay your answers as the directives above. hermes' Slack
  gateway must answer mentions from the Agent Works bot. The eva repo is Eva's skill
  marketplace (ASC-94): new Eva skills go there, and hermes pulls them through its
  own skill install path. Don't copy skills to the host by hand.
- **Eva keeps track (ASC-98).** Eva manages the agents, so she also hears when
  each one starts, its milestones (`harness note`, which also comments on Linear,
  and `harness progress`, which goes to Slack only; deploy and shipping started),
  and a "still working" heartbeat when a busy agent has been quiet for
  `slack.progressMin` (5) minutes. These posts end with
  `Status only: nothing needed from Michael. Now: <phase>.` She notes them and
  doesn't bother you. To check on an agent, she (or you) replies `[[status]]` in
  its thread. Agent Works answers at once with what it knows. If the agent is
  mid-work, it is also asked to post a fresh update with `harness progress`. See
  `docs/superpowers/specs/2026-12-02-eva-status-design.md`.
- **Retired.** The ASC-92 digest POSTed to hermes' API server is gone. `eva.url`
  and `HERMES_API_KEY` are no longer read; the daemon says so if they're still set.

## Day to day

1. Create a Linear ticket in a configured project and move it to **Todo**.
2. Within `pollIntervalSec`, the harness:
   - creates `~/.agent-works/worktrees/<repo>/<TICKET>` on Linear's branch name
   - opens a tmux window named after the ticket that runs `claude`, briefed on the harness, the ticket, and sibling work
   - moves the ticket to **In Progress**
3. The dashboard (window 0) shows every ticket. **⚠ NEEDS YOU** means a permission prompt, a question, or a stopped agent. Press **enter** to jump to that agent's window and `prefix + 0` to come back. The tmux status bar shows the count from any window.
4. When the agent is done, it commits and runs `harness ready` without asking you first. The harness pushes the branch and opens a draft PR. If the repo's CLAUDE.md has deploy instructions, the agent then deploys (once its branch has the deploy slot) and reports the URL. Once it's deployed, the ticket moves to **In Review** and the agent tells you the URL to verify. Agents don't ask you to review anything that isn't deployed yet.
5. Verify at the deployed URL and give feedback in the agent's pane. When the agent finishes a round of changes, the harness pushes and asks the agent to redeploy.
6. Say **"ship it"** in the pane, or press **s** on the dashboard. The harness then:
   - rebases onto the base branch
   - marks the PR ready and waits for CI
   - squash-merges, moves the ticket to **Done**, and removes the window and worktree
   - tells sibling agents to rebase
   - hands the deploy slot to the next queued ticket, or redeploys the base branch with a headless `claude -p`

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
src/eva.ts               Eva over Slack: event policy, per-ticket messages, reply directives
src/slack.ts             Slack transport: chat.postMessage and Socket Mode (no dependencies)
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

## Running on exe.dev

To run the daemon on an exe.dev control VM with agents on a dev VM, follow `docs/cloud-runbook.md` (scripts in `deploy/vm/`).

Known limits:

- The daemon now also listens on an agent port (`agentPort`, default `port + 1`, loopback only), even in Mac mode. That port must be free, or the daemon won't start.
- `gh` is called with `-R owner/name`, which means github.com. For a repo whose `origin` is not a plain github.com remote (another host, an SSH alias), set the project's `github:` key in config.yaml.
- On the dev VM, `AW_WORKTREE_ROOT` (given to `dev-setup.sh`, which pre-trusts that folder for Claude) must match config's `worktreeRoot`.

## Development

```bash
npm test          # node:test; real git, fake Linear/tmux/gh
npm run typecheck
```
