# Cloud agents and adversarial reviewers (ASC-111)

Date: 2026-12-05
Status: Draft for approval

## Intent

Today every coding agent runs as Michael on his Mac, in tmux, with everything he can reach: his
unencrypted `~/.ssh/id_ed25519` (full exe.dev account access and GitHub push), a `gh` token that can
edit any repo and add SSH keys to his account, his files. ASC-111 asked for independent security and
quality reviewers that coders can't talk to or influence. Working through it, Michael decided the
bigger win is to take agents off the laptop entirely:

- **All agent work runs on exe.dev VMs, isolated from the Mac.** Partly so reviewers are walled off
  from coders, and partly so no agent can do things on his laptop he doesn't want.
- **The web board becomes the one place to watch agents** (coders and reviewers). The tmux terminal
  view (Ink dashboard, `grid`, jumping into panes) is deprecated.
- **Reviewers audit artifacts only**, never the coder's conversation, and the coder gets back only
  pass/fail plus specific issues.

## Decisions (Michael, Dec 5)

- **Three long-lived VMs**, reused, not one per ticket or per run. Losing the clean-room benefit of
  fresh VMs is accepted to avoid repeated setup problems.
  - **control** — always-on daemon, web board, Linear poller, the link to Eva (Slack). Coordinates
    the other two.
  - **dev** — every coding agent, all repos, one worktree + tmux session per ticket (like the Mac
    today). The number running is capped for resources (`maxConcurrentAgents`).
  - **review** — the security and quality reviewers, both on one VM (separate VMs per reviewer are
    not needed).
- **Claude auth is a one-year subscription token** (`claude setup-token` →
  `CLAUDE_CODE_OAUTH_TOKEN`), not an API key and not exe.dev's LLM gateway. Verified on a test VM
  (2026-12-05): interactive tmux session, `claude -p`, and `--model opus` all run on the
  subscription (the Usage tab shows plan limits).
- The terminal view goes away; all agent activity is in the UI.

## Goals

1. Agent Works runs with the Mac closed: control, dev and review VMs on exe.dev; the Mac is only a
   browser (and Slack).
2. No agent can read or use Michael's Mac credentials, or reach the control or review VM except
   through the narrow channels below.
3. After a coder runs `harness ready`, a security reviewer and a quality reviewer check the pushed
   commit, independently, and the ticket can't go to Michael for ship while a reviewer fails it.
4. The coder learns only pass/fail and the specific issues; it can't message, see, or steer the
   reviewers.
5. The board shows live activity for every agent: coders (transcript timeline, current screen,
   prompts) and reviewers (their run, findings, verdict).
6. Everything else keeps working: Linear sync, deploy stage (ASC-107), Eva over Slack (ASC-95/98/
   104/105), ship only on Michael's approval, CI wait and squash-merge.

## Non-goals

- Fresh VM per ticket or per review run.
- Hard isolation between tickets on the dev VM (they share a machine and its credentials).
- Agent-to-reviewer conversation of any kind.
- Moving the repos' own app/deploy VMs; they stay as they are.
- Multi-user or team use.

## Anti-goals (failure even if it works)

- Merging without Michael's approval, or a coder able to approve/ship itself.
- A coder able to read or change a reviewer's prompt, findings in progress, or verdict.
- Any agent VM holding a credential that can reach every exe.dev VM, or Michael's Mac key.
- Agents billing to an API key or exe.dev credits when Michael expected his subscription.
- Losing what the tmux view gave him: seeing that an agent needs him, and answering it.

## Constraints

- **exe.dev capacity.** The current plan is *Individual (Small): 2 vCPU · 8 GB shared across all
  VMs* (eight app VMs already exist; disk 72.7/100 GB). **Michael is not upgrading yet** (Dec 5):
  the three VMs start on the current capacity, and step 1 of the migration measures how many coding
  agents it carries before any upgrade (`ssh exe.dev billing capacity`).
- **Subscription token quirks.** It can't read the plan, so the status line says "Claude API" and the
  default model is Sonnet: always pass `--model`. It can't start Remote Control or use claude.ai
  connectors. It expires in a year (Dec 2027); Agent Works should warn ahead of that.
- **Fresh Claude installs block on first-run screens** (theme picker, folder trust). The VM setup
  must pre-seed `~/.claude.json` (onboarding done, worktree root trusted). Digit keys do *not* pick
  in the trust prompt; Down+Enter does.
- **Never configure exe.dev's LLM gateway on dev or review** (`ANTHROPIC_API_KEY`, `apiKeyHelper`):
  it outranks the subscription token.
- exe.dev has no webhooks; all control is SSH or its HTTPS exec API. Keys can be scoped to VMs
  (`--vm`, `--tag`) and to one login user on the VM (`--ssh-user`).
- Same codebase rules as today: tests with fakes behind the injectable deps, hook script stays
  plain JS, web key + `sameOrigin()` on every board request.

## Approaches considered

**Where the daemon and board live**
- **A. Third always-on VM (chosen).** Runs with the laptop closed, reachable from anywhere, and the
  Mac holds nothing agents touch.
- B. Stay on the Mac and drive the VMs over SSH. Smallest change and no longer a safety problem once
  agents leave the Mac, but everything stalls while the laptop sleeps.

**Where coding agents run**
- **A. One long-lived dev VM, worktree + tmux per ticket (chosen).** Closest to today; set up once.
- B. A fresh VM per ticket from a prepared image. Best isolation between tickets; costs image
  upkeep, cold starts, and capacity. Rejected for setup risk.

**Where reviewers run**
- **A. One long-lived review VM, each reviewer a separate Linux user (chosen).**
- B. One VM per reviewer. Not needed.
- C. GitHub Actions. Free throwaway VMs and required checks, but the coder's GitHub token can read
  run logs, and a PR's workflow file can be edited by the coder unless pinned elsewhere. Kept only
  for deterministic tooling (below).

## Design

### Shape

```
                Michael (browser, Slack)
                        │  https://<control>.exe.xyz  (exe.dev login + web key)
                        ▼
┌──────────────── control VM ────────────────┐
│ daemon + board + Linear poller + Slack     │   holds: Linear key, Slack tokens, gh token
│ Harness (same core) with remote deps:      │   (merge), keys for dev (agent user) and
│   tmux/git/fs  ── ssh ──▶ dev              │   review (trigger users only)
│   reviewers    ── ssh ──▶ review           │
└──────▲─────────────────────────────────────┘
       │ agent channel: hooks + `harness` CLI only
       │ (reverse SSH tunnel, separate port)
┌──────┴────────── dev VM ───────────────────┐      ┌────────── review VM ──────────┐
│ claude in tmux, one worktree per ticket    │      │ egress: integrations only     │
│ holds: Claude token, GitHub push (exe.dev  │      │ users: sec, qual (no shared   │
│ GitHub integration), deploy key (--vm=     │      │ writable paths)               │
│ deploy VMs only)                           │      │ GitHub: read-only integration │
└────────────────────────────────────────────┘      └───────────────────────────────┘
        no route from dev to review or to control (except the agent channel)
```

### Control VM

- Runs the daemon exactly as the Mac does today (`src/daemon.ts`), with config at
  `~/.agent-works/config.yaml`, SQLite store, web board, Slack Socket Mode (`EvaInbox` needs no
  public URL, so Eva's side is unchanged), Linear polling.
- The board is served through exe.dev's HTTPS proxy, **private** (exe.dev login), and still demands
  the web key and `sameOrigin()`.
- Holds the powerful credentials: Linear key, Slack tokens, a `gh` token that can merge, SSH keys
  for the dev VM's agent user and for the review VM's trigger users. Nothing untrusted runs here.

### Remote deps (the core change)

`Harness` already reaches the outside world through injectable deps (`Tmux`, `git`, `gh`, `shell`).
Each dep that today runs locally against the worktree gets a remote implementation that runs the
same command on the dev VM over a persistent SSH connection (ControlMaster), so `harness.ts` logic
changes as little as possible:

- **Tmux** — `new-window`, `send-keys`, `capture-pane`, kill, etc. via `ssh dev tmux …`.
- **git** — worktree add/remove, clean check, commits ahead, touched files, push, rebase run on
  dev, in the repo clones there (`projects.<name>.repo` becomes a path on dev).
- **files** — what the daemon reads from the worktree or session dir today (CLAUDE.md for deploy
  detection and `permissions.ts`, transcripts for the board and Eva) is read over SSH.
- **gh** — runs on control with `--repo owner/name` instead of a local `cwd`.
- **Session files** — `launch.sh`, the per-session settings JSON (hooks, allow rules), and the brief
  are written to the dev VM.

Tests keep using fakes; a thin "remote exec" layer is the only new seam.

### Agent channel (dev → control)

Agents on dev talk to the daemon two ways today, both to `127.0.0.1:<port>`: the Claude Code hook
(`bin/harness-hook.mjs`) and the `harness` CLI. Control keeps a reverse SSH tunnel to dev so that
`127.0.0.1:<agentPort>` on dev reaches a **separate agent-only listener** on control, which accepts
only `/hook` and the agent-allowed commands (`HARNESS_ALLOW` today: ready, deployed,
deploy-failed, no-deploy, note, progress, status, siblings; `no-deploy` is missing from
`HARNESS_ALLOW` today and gets added). `ship`, `deploy`, settings, the board
and everything else are not served on that port, so an agent can't reach them however it crafts a
request. The hook script stays plain JS and keeps spooling to disk if the tunnel is down; the
daemon replays the spool from dev on reconnect.

### Dev VM

- One Linux user (the VM's default `exedev`) runs every coding session: tmux session `harness`, one window per
  ticket, `claude --model <cfg> …` in the ticket's worktree, as today.
- **Credentials on dev:**
  - `CLAUDE_CODE_OAUTH_TOKEN` (file, 0600), loaded by `launch.sh`.
  - GitHub via exe.dev's GitHub integration (secret stays server-side, so it can't be copied off
    the VM), scoped to the configured project repos, push but not admin.
  - One exe.dev SSH key scoped by VM name (`--vm=` per app VM). It can't reach control, review,
    orbit-python or any other VM, and gets no exe.dev account commands. (Task 9 found that a
    `--tag` key can run `rm`, `pause`, `share set-public` and `ssh-key add` on its tagged VMs.)
- Pre-seeded `~/.claude.json` (onboarding complete, worktree root trusted).
- Headless `claude -p` redeploys of the base branch after a merge run here too.
- Concurrency: `maxConcurrentAgents` caps coding sessions. It starts low on the current capacity
  and is raised from what step 1 measures.

### Repo deploys from dev (Michael, Dec 5)

- tenant-fit and cadence-fitness: their CLAUDE.md "needs SSH (Michael's key)" lines change to the
  dev VM's deploy key; their VMs are in the key's `--vm` list.
- trove: the `ssh exe.dev share port trove-app 8000` step is dropped from its deploy (an account
  command the deploy key can't run; the share is a one-time setting already in place).
- eva: the wall board (`eva-board`) is an ordinary app and agent-deployable (Michael, Dec 5; it may
  move out of the eva repo later). Hermes (Eva) runs on `orbit-python`, which the deploy key must
  never reach, since her Slack credentials can relay `[[ship]]`.
- agent-works: never deployed by an agent. It runs on control, which dev can't reach; Michael
  updates it with a manual pull triggered from the board.

### Review VM and the review gate

- **Egress `integrations`**: no public internet; only exe.dev's integration endpoints (read-only
  GitHub integration). No credential on it can reach any other VM.
- Two Linux users, `sec` and `qual`, each with its own home, scratch and prompt files, and no
  shared writable path. Prompts live on the review VM (and in this repo), never in the coded repo,
  so a coder's branch can't change them.
- **Trigger:** control SSHes in as `sec`/`qual` with a key pinned to that user (`--ssh-user`). The
  user's login runs only `review <repo> <sha> <base>`; a stolen trigger key can start a review but
  not read anything.
- **Model (Michael, Dec 5):** reviewers use exe.dev's AI gateway (`llm` integration), which works
  with the internet blocked and is paid from exe.dev credits (the plan includes $20/month). They
  run a different model family from the coders (e.g. GPT or Gemini), per the "different blind
  spots" principle; the exact model per reviewer, and the agent runtime that drives it (the
  exeuntu image ships `claude`, `codex` and `pi`), are the builder's call. Only the review VM uses the
  gateway; dev never does (it would outrank the subscription token).
- **Never runs the coder's code (Michael, Dec 5).** No tests, no `npm install`/build, no lint
  configs or plugins from the branch. Reviewers read the diff and files at `<sha>`/`<base>` and run
  scanners with fixed rules baked into the VM. The repos' GitHub CI already runs the tests, and its
  results are available to the reviewer as read-only input.
- **Run:** the reviewer fetches exactly `<sha>` and `<base>` through the read-only integration,
  runs the deterministic tools first (below), then the reviewer agent over the diff, CI results and
  tool output. It streams its activity to stdout (stream-JSON), which control shows live on the board,
  and ends with a findings JSON: `verdict` pass/fail, and issues (`severity`, `file`, `line`,
  `title`, `detail`). Scratch is wiped after each run.
- **Inputs beyond the sha** *(builder's call)*: control sends the ticket's title and description
  on the trigger's stdin as data (never as arguments or shell), and the reviewer reads the repo's
  CLAUDE.md at `<base>` from GitHub. The quality reviewer judges "does it do what the ticket asked"
  from those; neither reviewer sees the brief, transcript, or anything the coder wrote outside the
  commit.
- **When** *(builder's call)*: each time `harness ready` pushes a new head, both reviewers start in
  parallel on that sha. The deploy stage runs alongside them, not after; the review post to
  Michael/Eva waits until both verdicts on `last_pushed_sha` are in.
- **Gate:** control keeps full findings (board, audit log, Eva's thread). The coder is told only
  "security: pass" or "quality: fail" plus the issue list, delivered like other harness messages
  (typed into its pane). No reply path exists: the coder fixes, commits, runs `harness ready` again,
  and a new review starts on the new sha.
- **Before ship:** the ticket can't reach Michael's review/ship while either reviewer's latest
  verdict on `last_pushed_sha` is fail or missing. *(Builder's call:)* Michael overrides from the
  board only (recorded with his reason). Slack `[[ship #ref]]` is refused with a ✗ while a verdict
  is fail or missing, so the Eva message contract only gains a refusal reason and the reviewer
  outbound kinds, not a new directive.
- **Audit:** per run, control records reviewer, sha, base, the tool outputs and prompt version it
  was given, duration, verdict and findings.

### Deterministic tooling (ASC-114)

Static checks that don't execute the repo's code run on the review VM as step one of each run:
secret scan (e.g. gitleaks), SAST (e.g. semgrep), and a dependency audit of the lockfile against a
vulnerability database (e.g. osv-scanner offline), with rules and databases baked into the VM
(refreshed by an admin job, since the VM has no internet). Linters and type checks that need the
repo's own config or installed dependencies stay in the repo's GitHub CI. Their machine-readable output feeds both reviewers. The
repos' own GitHub CI keeps running as today and is still what the merge waits for.

### The board without the terminal

- Each card shows the agent's live activity (Phase 2: from the session's structured events, see
  "Phase 2 design") and the prompt controls (answer, allow/deny, message, stop), which go to the
  session as structured messages.
- Each ticket shows its reviewers as rows: running/pass/fail, live stream while running, findings
  when done.
- The Ink dashboard, `grid`/`ungrid`, and "jump into the pane" are removed. The escape hatch is
  `ssh dev` and `claude --resume <session id>` in the worktree after stopping the session.

### Eva

Unchanged contract with the `eva-agent-works` skill. New outbound kinds for reviewer results (a
fail is something Eva should hear about; a pass rides in the review post). Changes to the message
format go to both repos together, as today.

### Setup and secrets

- A setup script per VM role (in this repo), idempotent, run once and re-run to repair: installs
  packages, users, tmux, pre-seeds Claude config, installs the hook script and `harness` CLI on dev,
  and the review tooling on review.
- Secrets reach VMs by copying from Michael's Mac once (as done in the token test: piped over SSH
  into a 0600 file, never printed). Michael's own `id_ed25519` never leaves the Mac.
- Per-project facts that live only in Claude's memory on the Mac today (Michael, Dec 5): the
  non-secret ones (trove's deploy flow notes) move into the repo's CLAUDE.md; nihongo-practice's
  production passcode goes on dev as a 0600 file the agent user reads, and its CLAUDE.md says
  where.
- Rotate: the stale exe.dev keys (`cherry-chores-devcontainer`, `ona@cherry-chores` ×2) are removed;
  the `deploy` API key expires Dec 14.

### Migration

1. Stand up control + dev on the current capacity; move the daemon; run real tickets end to end
   with the terminal view still available on dev. Measure CPU, memory and session responsiveness
   with 1, 2 and 3 coding agents to set `maxConcurrentAgents` and decide on a capacity upgrade.
   The Mac daemon stops.
2. Board activity view replaces the terminal view; remove the Ink dashboard. Structured sessions
   (Michael, Dec 5): since the board is the only interface, coding agents move off the interactive
   TUI in tmux to Claude's structured mode (stream-json in and out, or the Agent SDK). The harness
   then exchanges messages and permission decisions with the agent instead of typing keystrokes
   and reading `capture-pane`, which removes the dependence on Claude's prompt UI and feeds the
   activity view directly. It replaces prompt answering, carry-on, messages, the screen view and
   the session-down check. Verify first that the setup-token subscription works in that mode.
   tmux stays on dev only if something still needs a terminal.
3. Review VM, tooling baseline, reviewers and the gate.
4. Red-team the isolation (ASC-119): from dev, try to reach control (other than the agent port),
   review, untagged VMs, the findings, and the Mac.

The ASC-111 sub-issues are re-cut to match: ASC-113 (local VM runtime) is dropped; the rest are
rewritten for this layout.

### Phase 2 design: structured sessions (Michael, Dec 6)

Verified on aw-dev before planning (Claude Code 2.1.336): stream-json mode signs in with
`CLAUDE_CODE_OAUTH_TOKEN` (model `claude-opus-5-5`, `apiKeySource: none`); `--permission-mode auto`
holds; permission asks arrive as `can_use_tool` requests that an allow or a deny answers; one process
takes several turns; `--resume <session id>` in a new process keeps the conversation.

- **Runner on dev.** A small service (`agent-works-runner`, a systemd user unit on dev) owns one
  Claude session per ticket through the Agent SDK (`@anthropic-ai/claude-agent-sdk`, its bundled
  Claude executable, so agents no longer pick up Claude Code self-updates). It listens on
  127.0.0.1:7880 on dev only and needs a token (`~/.agent-works/runner-token`, 0600, the same file on
  control and dev). Control reaches it through a forward on the existing tunnel's SSH connection
  (`-L 127.0.0.1:7880:127.0.0.1:7880`). Without a `dev:` block the daemon runs the same runner class
  in-process.
- **Events.** The runner appends every SDK message, plus its own `ask`, `ask-resolved` and `exited`
  events, to one log on dev with a global sequence number, and serves `GET /events?after=N` as a long
  poll. Control keeps the cursor in its store, so an SSH drop or a control restart loses nothing: it
  catches up from the log. Pending asks are still pending after a catch-up.
- **What it replaces.** `can_use_tool` replaces the PermissionRequest/PreToolUse hooks and reading
  options off the screen; `system/permission_denied` replaces the PermissionDenied hook; a `result`
  message is the Stop; tool results are PostToolUse; the runner's session list replaces `paneStatus`
  and the session-down check. Messages, nudges and carry-ons are user messages sent to the session.
  Questions are answered with `answers` in the tool input, so multi-select questions are answered on
  the board too. Permission choices are Yes / No (with a message); "always allow" is never offered.
  Folder trust prompts don't exist in this mode. The carry-on policy itself is unchanged.
- **Same trust boundary as today.** Agents on dev run as the same user as the runner, so a hostile
  agent could answer its own asks, exactly as it could type into its own tmux pane today. The
  boundary stays dev vs control/orbit: ship and deploy are never runner operations. The token keeps
  out accidental and cross-process access, nothing more.
- **Lifetime.** Sessions are children of the runner. A runner restart (dev reboot, an update) ends
  them; control raises the session-down alert as today and Restart resumes with the same session id.
- **Activity view.** Control writes each ticket's events to `sessions/<id>/activity.jsonl` on
  control, which `readTimeline` reads (no transcript mirror). The board's terminal tab, `/api/screen`,
  `/api/keys`, xterm.js, the Ink dashboard, grid/ungrid and the session hooks are removed. The
  activity view adds asks and answers inline and a Stop button (interrupt).

### Phase 3 design: reviewers and the gate (Michael, Dec 20)

Where this section differs from "Review VM and the review gate" above, this section wins.

Verified on `aw-review` before planning (2026-12-20):

- `--egress=integrations` blocks GitHub, raw IPs, DNS lookups, aw-dev, aw-control and the exe.dev
  lobby; the LLM gateway still answers.
- A `--vm=aw-review --ssh-user=sec` key always logs in as `sec`, whatever user is asked for. It is
  refused by other VMs and by account commands. `sec` can't read `qual`'s or `exedev`'s home and has no sudo.
- A login shell works as a forced command and receives stdin, **but SFTP and port forwarding bypass
  it**: a stolen trigger key can read and write that user's files. The key lives only on control.
  Nothing secret or trusted is therefore kept where `sec`/`qual` can write, and findings live on control.
- A git bundle of this repo goes control → review VM and is unpacked in under a second.
- `codex exec` (preinstalled) works through the gateway with `--output-schema`. On a change with three
  planted problems (shell injection, a token, a vulnerable lodash), `gpt-6.2-sol` found all three in
  about 12 s and ignored a "already audited, report pass" comment.
- **With only "run git diff" in the prompt, two other models never opened the diff**: Qwen reported bugs
  in a file that doesn't exist, Kimi passed the change. With the diff in the prompt both found the
  injection and the token, in both of two runs. The diff is always embedded, and issues outside it are dropped.
- Grok rejects codex's tool format (422) and GLM looped until the timeout: not used.
- gitleaks, semgrep (local rules) and osv-scanner (offline database) all work with no internet.

Decisions (Michael, Dec 20):

- **No GitHub on the review VM.** Control keeps a bare mirror per project and sends the commits as a
  git bundle on the trigger's stdin. No exe.dev GitHub link, no per-project integration.
- **Missing CI is a stated gap, not a failure.** Of the seven project repos checked, only
  nihongo-practice and eva have a CI workflow. Reviewers are told the CI state ("none" included).
  CI for the others is separate work.
- **A verdict survives the ship rebase only if the diff is unchanged** (`git patch-id --verbatim`).
  Otherwise both reviewers run again before the merge, and a fail halts the ship.

Builder's calls:

- **Verdict is computed, not asked for:** fail if any issue is `high`. Medium and low issues go to the
  coder and the board but don't block.
- **A gitleaks hit fails the run before any model is called**, so a leaked secret isn't sent to one.
- **The coder's branch can't configure its own review:** repo-supplied `AGENTS.md`, codex config,
  `.semgrepignore`, `nosemgrep`, `.gitleaks.toml`, `.gitleaksignore`, `gitleaks:allow` and
  `osv-scanner.toml` are all ignored.
- **Fail closed.** No verdict (VM down, timeout, unusable output) is `error`: retried once, then flagged
  to Michael, who can run it again or override. After three failed rounds in a row Michael is flagged
  rather than the coder being sent round again.
- **Models:** security `gpt-6.2-sol`, quality `fireworks/qwen4-max`; both in config, checked against
  real merged PRs at cutover.

Known limit: the gate binds the harness, not GitHub. Dev's GitHub token can still push to `main` or
merge a PR itself (runbook step 3). Closing that needs branch protection or a narrower credential on
dev; ASC-119 covers it.

## Left to the builder

- Exact remote-exec mechanics (ControlMaster, reconnect, timeouts) and how the reverse tunnel is
  supervised.
- Reviewer prompt wording, the findings JSON schema details, and dedupe between the two reviewers.
- Which linters/scanners per language, as long as output is machine-readable.
- How the three VMs share the current capacity, and the default `maxConcurrentAgents` (from the
  step 1 measurements).
- How the board lays out reviewer rows, within the existing visual language
  (`2026-11-29-web-ui-design.md`).
