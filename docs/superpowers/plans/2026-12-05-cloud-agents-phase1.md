# Cloud Agents, Phase 1: daemon on a control VM, agents on a dev VM — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Agent Works runs with Michael's Mac closed: the daemon, board and Slack link on an always-on exe.dev **control** VM, every coding agent on an exe.dev **dev** VM, and agents able to reach the daemon only through a narrow agent port.

**Architecture:** Everything the daemon does on "the machine the agents run on" (git, tmux, session files, CLAUDE.md reads, transcripts, the headless base redeploy) goes through one new seam, a `Host`: `localHost` (today's behaviour, used by tests and Mac mode) or `sshHost` (one persistent SSH connection to dev). `gh` runs on control with `--repo owner/name`. Transcripts are mirrored from dev into control so the board and Eva keep reading them synchronously. A reverse SSH tunnel carries hooks and agent `harness` commands from dev to a second, agent-only listener on control.

**Tech Stack:** Node ≥24 + tsx (no build), `node:test`, OpenSSH (ControlMaster, `-R`), tmux, exe.dev VMs, systemd.

**Spec:** `docs/superpowers/specs/2026-12-05-cloud-agents-design.md` (Phase 1 = Migration step 1). Phases 2–4 (board activity view, reviewers + gate, red-team) get their own plans.

## Global Constraints

- Mac mode keeps working unchanged: with no `dev:` block in config, every code path uses `localHost` and today's tests pass untouched (except where a signature changes).
- Tests use fakes behind injectable deps and a real local git repo, as `test/harness.test.ts` does today; no test opens an SSH connection.
- `bin/harness-hook.mjs` stays plain JS and never blocks Claude (2 s timeout, spool on failure).
- Every board request still passes `sameOrigin()` and the web key.
- Agent-allowed commands on the agent port: exactly `ready`, `deployed`, `deploy-failed`, `no-deploy`, `note`, `progress`, `status`, `siblings`, plus `POST /hook`. Nothing else is served there.
- `HARNESS_ALLOW` gains `no-deploy`.
- Claude on dev authenticates only with `CLAUDE_CODE_OAUTH_TOKEN`; never set `ANTHROPIC_API_KEY` or `apiKeyHelper` on dev. Always pass `--model` (config `claude.extraArgs` must include `--model opus` or the chosen model).
- Secrets are copied to VMs by piping a file over SSH into a 0600 file; never echoed, never in a command line, never committed.
- No exe.dev capacity upgrade: start on 2 vCPU / 8 GB shared; `maxConcurrentAgents` starts at 1.
- Run `npm test` and `npm run typecheck` before every commit.

## Review Focus

1. **Dev VM unreachable or SSH connection dropped mid-operation** → the command fails with a clear message (ticket alert or `CmdResult.ok=false`), nothing is marked done, and the next tick retries; the daemon never crashes. Test in Task 1 (`sshHost` maps exit 255 to an error naming the host) and Task 4 (start fails → ticket `failed` with that message).
2. **Arguments with quotes, spaces, `$` or newlines** (ticket titles, PR bodies, the redeploy prompt, file contents) survive the SSH hop byte-for-byte. Test in Task 1 (round-trip quoting against `/bin/sh` locally).
3. **Hooks fired while the tunnel is down** are spooled on dev and replayed exactly once after reconnect. Test in Task 7.
4. **A request on the agent port for anything but the allowed set** (`ship`, `deploy`, `/state`, `/api/*`, `/shutdown`) is refused with 403. Test in Task 7.
5. **Transcript grows while mirrored, or is replaced by a new session file** (`--resume` vs new session id) → the mirror appends only new bytes, and restarts from 0 when the remote path changes or shrinks. Test in Task 6.

---

### Task 1: The `Host` seam

**Files:**
- Create: `src/host.ts`
- Test: `test/host.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface Host {
    /** "local" or the ssh destination, for messages. */
    name: string;
    exec(cmd: string, args: string[], opts?: ExecOpts): Promise<ExecResult>; // never throws
    run(cmd: string, args: string[], opts?: ExecOpts): Promise<string>;      // throws like exec.ts run()
    readFile(path: string): Promise<string | null>;                          // null if missing
    writeFile(path: string, content: string, mode?: number): Promise<void>;  // creates parent dirs
    exists(path: string): Promise<boolean>;
    size(path: string): Promise<number | null>;
    /** Bytes [from, end) of a file, as utf8. */
    readFrom(path: string, from: number): Promise<string>;
    rm(path: string): Promise<void>;
    /** Absolute paths on the host. */
    paths: { home: string; harnessHome: string; agentWorks: string; node: string };
  }
  export const localHost: Host;
  export function sshHost(o: { dest: string; userHome: string; node?: string; exec?: typeof import("./exec.ts").exec }): Host;
  export function shq(s: string): string; // single-quote for POSIX sh (moved here from harness.ts)
  export function remoteCommand(cmd: string, args: string[], opts?: { cwd?: string; env?: Record<string, string> }): string;
  ```
  `sshHost` paths: `harnessHome = <userHome>/.agent-works`, `agentWorks = <userHome>/agent-works`, `node = o.node ?? "node"`. `localHost.paths`: `HARNESS_HOME`, the repo root (`BIN_DIR/..`), `process.execPath`.

- [ ] **Step 1: Write the failing tests** in `test/host.test.ts`:
  - `remoteCommand quotes every argument`: `remoteCommand("printf", ["%s|", "a b", "it's", "$HOME", "x\ny"], { cwd: "/tmp/a b", env: { K: "v w" } })` run through `/bin/sh -c` locally prints exactly `a b|it's|$HOME|x\ny|`, and the string starts with `cd '/tmp/a b' && env 'K=v w' `.
  - `sshHost runs ssh with ControlMaster and BatchMode`: with an injected `exec` recorder, `h.exec("git", ["status"], { cwd: "/w" })` calls `ssh` with args containing `-o BatchMode=yes`, `-o ControlMaster=auto`, `-o ControlPersist=600`, `-o ServerAliveInterval=15`, then `dev.example`, then `--`, then `remoteCommand("git", ["status"], { cwd: "/w" })`.
  - `sshHost passes input through stdin`: `writeFile("/p/f", "x'y\n", 0o600)` makes one exec whose `input` is `x'y\n` and whose remote command runs `mkdir -p '/p' && umask 077 && cat > '/p/f' && chmod 600 '/p/f'`.
  - `sshHost connection failure names the host`: recorder returns `{code:255, stderr:"Connection refused"}`; `run(...)` rejects with a message containing `dev.example` and `unreachable`.
  - `localHost readFile/writeFile/size/readFrom/exists/rm` round-trip in a temp dir (`readFrom(f, 3)` of `"abcdef"` is `"def"`; missing file → `readFile` null, `size` null).
- [ ] **Step 2: Run** `node --import tsx --test test/host.test.ts` — Expected: FAIL (module not found).
- [ ] **Step 3: Implement `src/host.ts`.** ControlPath `~/.ssh/aw-%C`. `readFrom` remote = `tail -c +<from+1> <path>`; `size` remote = `stat -c %s`; exit 255 from ssh → error `"<dest> unreachable: <stderr>"`. Move `shq` from `src/harness.ts:192` here and import it there.
- [ ] **Step 4: Run** `node --import tsx --test test/host.test.ts && npm run typecheck` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Host seam: run commands and files locally or over one SSH connection"`

### Task 2: git and tmux over a Host

**Files:**
- Modify: `src/git.ts`, `src/tmux.ts`
- Test: `test/host.test.ts` (add), existing `test/harness.test.ts` must still pass

**Interfaces:**
- Consumes: `Host` (Task 1).
- Produces: `export function makeGit(host: Host): Git` and `export type Git = ReturnType<typeof makeGit>`; `export const git = makeGit(localHost)`. `export function makeTmux(host: Host): Tmux`; `export const tmux = makeTmux(localHost)`. Same method names and signatures as today; `Deps.git` becomes `Git`.

- [ ] **Step 1: Write failing tests:** `makeGit(recorder).pushBranch("/w", "b")` issues `git push --force-with-lease -u origin HEAD:refs/heads/b` with `cwd "/w"` through the host; `makeTmux(recorder).paste("%1", "hi\nthere")` issues `tmux load-buffer -b <buf> -` with `input "hi\nthere"`, then `paste-buffer -p -d`, then `send-keys -t %1 Enter`.
- [ ] **Step 2: Run** — Expected: FAIL (`makeGit` not exported).
- [ ] **Step 3: Implement:** replace direct `exec`/`run` imports with `host.exec`/`host.run`; `tmux.windowExists` inside `newAgentPane` calls the instance, not the module constant.
- [ ] **Step 4: Run** `npm test && npm run typecheck` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "git and tmux run through a Host"`

### Task 3: Config for a remote dev VM

**Files:**
- Modify: `src/config.ts`, `config.example.yaml`
- Test: `test/config.test.ts` (create)

**Interfaces:**
- Produces on `HarnessConfig`:
  ```ts
  dev: { ssh: string; userHome: string; node: string } | null; // null = agents run locally (Mac mode)
  agentPort: number;   // default port + 1 (7879)
  publicHost: string | null; // e.g. "aw-control.exe.xyz": extra Host allowed by sameOrigin; null = loopback only
  ```
  With `dev` set, `~` in `worktreeRoot` and `projects.*.repo` expands against `dev.userHome` (not the local home) and paths are not `resolve()`d locally; `worktreeRoot` defaults to `<dev.userHome>/.agent-works/worktrees`.
  YAML: `dev: { ssh: exedev@aw-dev.exe.xyz, userHome: /home/exedev }`.

- [ ] **Step 1: Write failing tests:** no `dev` → `dev === null`, `agentPort === 7879`, repo `~/dev/x` resolves under the local homedir (today's behaviour); with `dev: {ssh: "exedev@aw-dev.exe.xyz", userHome: "/home/exedev"}` → repo `~/dev/x` becomes `/home/exedev/dev/x`, `worktreeRoot` is `/home/exedev/.agent-works/worktrees`, `dev.node === "node"`; `dev` without `ssh` or `userHome` throws `harness config: dev needs ssh and userHome`.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement** in `normalizeConfig`; add `dev` and `agentPort` to the restart-required keys in `Harness.applyConfig` (`src/harness.ts:290`). Document the block in `config.example.yaml`.
- [ ] **Step 4: Run** `npm test && npm run typecheck` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Config: optional dev VM, agent port, public host"`

### Task 4: Harness does all agent-machine I/O through the Host

**Files:**
- Modify: `src/harness.ts`, `src/deploy.ts`, `src/permissions.ts`, `src/settings.ts`, `src/store.ts`, `src/daemon.ts`
- Test: `test/harness.test.ts`, `test/permissions.test.ts`

**Interfaces:**
- Consumes: `Host`, `makeGit`, `makeTmux`, `HarnessConfig.dev`.
- Produces:
  - `Deps.host?: Host` (default `localHost`); `Harness.host: Host`. `daemon.ts` builds `sshHost({dest: cfg.dev.ssh, userHome: cfg.dev.userHome, node: cfg.dev.node})` when `cfg.dev` is set and passes `host`, `git: makeGit(host)`, `tmux: makeTmux(host)`.
  - `deploy.ts`: `export async function readClaudeMds(host: Host, dir: string): Promise<string[]>` (contents of the `CLAUDE_MD_PATHS` that exist); `hasDeployInstructions(dir)` is replaced by `hasDeploySection` over those strings.
  - `permissions.ts`: `sessionAllowRules(claudeMds: string[]): string[]` (takes contents, not a dir); `HARNESS_ALLOW` gains `no-deploy`.
  - `store.ts`: ticket column `deployable INTEGER NOT NULL DEFAULT 0` (migration like `transcript_path`, `src/store.ts:161`). Set at start and in `refreshTouched` from `readClaudeMds(this.host, t.worktree)`; `snapshot()` and line 691/1147 read the column instead of the filesystem.
  - `Harness.sessionDir(id)` → `join(this.host.paths.harnessHome, "sessions", id)` (on the agent machine). `logFile` stays on control (`this.home`).
  - `writeHookSettings`/`writeSessionFiles` become async and write through `host.writeFile`; the hook command is `HARNESS_TICKET=<id> HARNESS_PORT=<agentPort> <host.paths.node> <host.paths.agentWorks>/bin/harness-hook.mjs <Event>`; `launchWindow` sets `PATH=<host.paths.agentWorks>/bin:$PATH`, `HARNESS_PORT=<agentPort>`. Locally (`dev === null`) `agentPort` is served by the same daemon (Task 7), so Mac mode keeps working.
  - `launch.sh` on dev starts with `export CLAUDE_CODE_OAUTH_TOKEN="$(cat ~/.agent-works/claude-oauth-token)"` when the file exists (no-op on the Mac).
  - `startTicket`: `.git` check via `host.exists`; `mkdir` via `host.run("mkdir", ["-p", …])`.
  - Base redeploy: default `shell` runs `host.exec("bash", ["-lc", cmd], {cwd, env, timeoutMs: 30*60_000})` and writes `$ cmd`, stdout, stderr and `# exit N` to the control-side log file. The scratch checkout dir is `join(host.paths.harnessHome, "deploy-main", basename(repo))`.
  - `settings.ts` repo check runs its `git` probes through `h.host` (async).

- [ ] **Step 1: Write failing tests** in `test/harness.test.ts`, using a `recordingHost` that wraps `localHost` but rebases `paths.harnessHome` to `join(root, "devhome")` and records `writeFile` paths:
  - `session files land on the agent host`: after `startTicket`, `join(root,"devhome","sessions/TF-1/launch.sh")` exists and contains `--permission-mode auto`; `settings.json` hook commands contain `HARNESS_PORT=<agentPort>` and `<agentWorks>/bin/harness-hook.mjs`.
  - `deployable is cached on the ticket`: ticket in a repo with a `## Deploy` heading has `deployable === 1` after start; `snapshot()` reports `deployable: true` without touching the filesystem (host `readFile` call count unchanged by `snapshot()`).
  - `start fails cleanly when the agent host is unreachable`: host whose `exists` rejects with `aw-dev unreachable: …` → ticket `failed`, alert contains `unreachable`.
  - `base redeploy runs on the agent host`: existing redeploy test asserts the `claude -p` command ran via `host.exec` with `cwd` under `devhome/deploy-main/`.
  - `permissions.test.ts`: `sessionAllowRules([md])` equals the previous dir-based results for the existing fixtures; `HARNESS_ALLOW` includes `Bash(harness no-deploy:*)`.
- [ ] **Step 2: Run** `npm test` — Expected: FAIL on the new tests.
- [ ] **Step 3: Implement** per the Interfaces block. Update existing tests that call `sessionAllowRules(dir)` or `hasDeployInstructions(dir)` to the new signatures.
- [ ] **Step 4: Run** `npm test && npm run typecheck` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Harness reaches the agent machine only through its Host"`

### Task 5: gh by repo slug

**Files:**
- Modify: `src/gh.ts`, `src/harness.ts`
- Test: `test/harness.test.ts`, `test/host.test.ts`

**Interfaces:**
- Produces: every `gh` method takes `slug: string` ("owner/name") where it took `cwd`/`repo`, and passes `-R <slug>`: `ensureDraftPr(slug, branch, base, title, body)`, `markReady(slug, pr)`, `checks(slug, pr)`, `failedLogTail(slug, branch)`, `squashMerge(slug, pr)`. `deleteRemoteBranch(repo, branch)` moves to `Git` (it's a `git push`, so it runs on dev). `export function parseSlug(remoteUrl: string): string | null` (handles `git@github.com:o/n.git`, `https://github.com/o/n(.git)`, `ssh://git@github.com/o/n`, and exe.dev's `https://git.int.exe.xyz/o/n` form). `ProjectConfig.github?: string` (optional `github: owner/name` per project in config.yaml) overrides detection. `Harness.slug(project): Promise<string>` returns `project.github` if set, else parses `git remote get-url origin` on the host once per repo and caches it.

- [ ] **Step 1: Write failing tests:** `parseSlug` cases above → `"o/n"`, garbage → null; in harness tests the project config sets `github: "o/tf"` and the fake gh asserts every call receives `"o/tf"`; a second test with no `github` and a local-path origin makes `ready` fail with `Can't tell the GitHub repo from origin`.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement.** A repo whose origin doesn't parse makes `ready` fail with `Can't tell the GitHub repo from origin <url>`.
- [ ] **Step 4: Run** `npm test && npm run typecheck` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "gh runs on the daemon's machine, by repo slug"`

### Task 6: Transcript mirror

**Files:**
- Create: `src/mirror.ts`
- Modify: `src/harness.ts` (hook handling, `tick`, `lastWords`), `src/web.ts:121,290`
- Test: `test/mirror.test.ts`

**Interfaces:**
- Produces: `export class TranscriptMirror { constructor(host: Host, dir: string); localPath(id: string): string; sync(id: string, remotePath: string | null): Promise<void> }`. State per ticket: `{ remotePath, offset }`. `Harness.transcriptFile(t: Ticket): string | null` → `t.transcript_path` when `host === localHost`, else `mirror.localPath(id)`. `web.ts` and the Eva `lastWords` dep call `h.transcriptFile(t)` instead of `t.transcript_path`. `onHook` calls `mirror.sync` (not awaited by the hook response) on every event that carries or follows a transcript; `tick()` syncs tickets in `CODING_STATES` and `verifying`/`deploying`.

- [ ] **Step 1: Write failing tests** (host = `localHost`, files in a temp dir): appends only new bytes on the second `sync`; a different `remotePath` restarts from 0 and replaces the local file; a remote file that shrank restarts from 0; a missing remote file leaves the local file as is; `readTimeline(mirror.localPath(id))` parses the mirrored content.
- [ ] **Step 2: Run** `node --import tsx --test test/mirror.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** with `host.size` + `host.readFrom`; local files under `join(home, "transcripts", "<id>.jsonl")`; concurrent `sync` for one id is serialized (reuse `KeyedMutex`).
- [ ] **Step 4: Run** `npm test && npm run typecheck` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Mirror agent transcripts from the dev VM for the board and Eva"`

### Task 7: Agent port, tunnel, and spool replay

**Files:**
- Create: `src/agentport.ts`, `src/tunnel.ts`
- Modify: `src/daemon.ts`, `src/web.ts` (`sameOrigin`, `webUrl`)
- Test: `test/agentport.test.ts`

**Interfaces:**
- Produces:
  - `export const AGENT_COMMANDS = ["ready","deployed","deploy-failed","no-deploy","note","progress","status","siblings"] as const`.
  - `export function agentHandler(h: Harness): (req, res) => Promise<void>`: `POST /hook` → `h.onHook`; `POST /cmd` with `cmd` in `AGENT_COMMANDS` → `runCommand(h, cmd, ticket, args, true)`; anything else → 403 `{ok:false,message:"not allowed from an agent"}`. A `/cmd` must name a ticket (`body.ticket`), and it must be an active ticket.
  - `daemon.ts`: always starts the agent listener on `127.0.0.1:<agentPort>`; the board listener binds `0.0.0.0:<port>` only when `publicHost` is set, else `127.0.0.1`. The `/hook` route is removed from the board listener (hooks now always go to `agentPort`).
  - `sameOrigin(req, port, publicHost)`: also accepts `Host: <publicHost>` and `Origin: https://<publicHost>`; `webUrl` uses `https://<publicHost>/?key=…` when set.
  - `export function superviseTunnel(o: { dest: string; agentPort: number; onUp: () => Promise<void>; spawn?: typeof import("node:child_process").spawn; log: (s: string) => void }): { stop(): void }`: runs `ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o BatchMode=yes -R 127.0.0.1:<agentPort>:127.0.0.1:<agentPort> <dest>`, restarts it 5 s after exit, and calls `onUp` 3 s after each start that is still running.
  - `onUp` = `replayRemoteSpool(h)`: on the host, `mv <harnessHome>/spool/events.jsonl <…>.replaying` (no-op if missing), read it, `h.onHook` each line in order, then `rm`. The local `replaySpool` keeps working for Mac mode.
- [ ] **Step 1: Write failing tests:** agent handler returns 403 for `cmd: "ship"`, `"deploy"`, `"abandon"`, for `GET /state`, `GET /api/tickets`, `POST /shutdown`; 200 for `note` on an active ticket; 403 for `note` on an unknown ticket. `sameOrigin` accepts `Host: aw-control.exe.xyz` + `Origin: https://aw-control.exe.xyz` only when `publicHost` matches, and still rejects `Origin: https://evil.example`. `replayRemoteSpool` with a `localHost` rooted in a temp dir replays two events in order, deletes the file, and replays nothing on a second run. `superviseTunnel` with a fake `spawn` that exits immediately respawns (fake timers via `node:test` `mock.timers`).
- [ ] **Step 2: Run** `node --import tsx --test test/agentport.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** per Interfaces; `daemon.ts` starts `superviseTunnel` only when `cfg.dev` is set.
- [ ] **Step 4: Run** `npm test && npm run typecheck` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Agents reach the daemon only through the agent port, over a reverse tunnel"`

### Task 8: VM setup scripts and runbook

**Files:**
- Create: `deploy/vm/dev-setup.sh`, `deploy/vm/control-setup.sh`, `deploy/vm/agent-works.service`, `docs/cloud-runbook.md`
- Modify: `README.md` (short "Running on exe.dev" pointer)

**Interfaces:**
- `dev-setup.sh` (run on dev as `exedev`, idempotent): installs `tmux`, `jq`; clones/updates `~/agent-works` and runs `npm ci`; `mkdir -p ~/.agent-works/{sessions,spool,worktrees}`; merges into `~/.claude.json` with `jq`: `hasCompletedOnboarding: true`, `theme: "dark"`, and `projects["<worktreeRoot>"].hasTrustDialogAccepted: true`; writes `~/.gitconfig` user from `$GIT_NAME`/`$GIT_EMAIL`; asserts `ANTHROPIC_API_KEY` is unset in login shells and no `apiKeyHelper` in `~/.claude/settings.json`.
- `control-setup.sh` (run on control): installs `gh`, Node deps, `~/agent-works`; installs `agent-works.service` (systemd user unit: `ExecStart=node bin/harness.mjs daemon`, `Restart=always`, `EnvironmentFile=%h/.agent-works/.env`); `loginctl enable-linger`.
- `docs/cloud-runbook.md` — the one-time manual steps, in order, each with its check:
  1. `ssh exe.dev new --name=aw-control --tag=aw` and `--name=aw-dev --tag=aw`; `ssh exe.dev share port aw-control 7878` (private).
  2. Keys: on control, `ssh-keygen -t ed25519 -f ~/.ssh/aw-dev`; from the Mac, `ssh exe.dev ssh-key add --vm=aw-dev '<pub>'`. On dev, `ssh-keygen -f ~/.ssh/deploy`; `ssh exe.dev ssh-key add --tag=deploy '<pub>'`; `ssh exe.dev tag tenant-fit deploy` (and cadence-fitness, trove-app, spruce-cedar; **not** eva-board).
  3. GitHub: on dev, attach exe.dev's GitHub integration for the project repos (push, not admin) and confirm `git push` of a scratch branch works; if the integration can't push, a fine-grained PAT (contents + pull requests, project repos only) stored via `gh auth login --with-token` is the fallback. On control, `gh auth login --with-token` with a token that can create/merge PRs.
  4. Clone each project repo on dev at the path in config.
  5. Copy secrets from the Mac (never printed): `ssh aw-dev.exe.xyz 'umask 077; cat > ~/.agent-works/claude-oauth-token' < ~/.agent-works/claude-oauth-token`; `.env` (Linear, Slack) to control the same way; nihongo-practice passcode to dev `~/.agent-works/secrets/nihongo-passcode`.
  6. `config.yaml` on control: `dev`, `publicHost: aw-control.exe.xyz`, `maxConcurrentAgents: 1`, `claude.extraArgs: ["--model", "opus"]`.
  7. Other repos (separate PRs there): tenant-fit and cadence-fitness CLAUDE.md "Michael's key" → "the dev VM's deploy key"; trove drops `ssh exe.dev share port trove-app 8000` and gains its deploy notes from memory; nihongo-practice says where the passcode file is; eva's Deploy heading is removed (no agent deploys until hermes moves).
  8. Updating Agent Works itself (never by an agent): `ssh aw-control.exe.xyz 'cd ~/agent-works && git pull --ff-only && npm ci && systemctl --user restart agent-works'`, and the same pull + `npm ci` on dev for the hook and CLI. (A board button for this comes in Phase 2.)
  9. Stop the Mac daemon (`harness stop` / quit the tmux session) once control is live; remove the stale exe.dev keys `cherry-chores-devcontainer`, `ona@cherry-chores` ×2.
- [ ] **Step 1:** Write the scripts and runbook. **Step 2:** `bash -n deploy/vm/*.sh` and `shellcheck deploy/vm/*.sh` (if installed) — Expected: no errors. **Step 3:** Commit `git commit -m "exe.dev setup scripts and runbook for control and dev VMs"`.

### Task 9: Cutover and measurement (with Michael)

No code. Done when each check passes; record results in `docs/cloud-runbook.md` under "Phase 1 results".

- [ ] Run the runbook on fresh `aw-control` and `aw-dev`. Check: `https://aw-control.exe.xyz/?key=…` shows the board behind exe.dev login; Slack status line says "listening for replies".
- [ ] One real Todo ticket end to end: picked up → agent runs on dev (`ssh aw-dev.exe.xyz tmux ls` shows it) → `harness note` reaches the board → `harness ready` opens the draft PR → deploy via the deploy key → review post in Slack → ship from the board → squash-merge → base redeploy on dev.
- [ ] Prove the narrow channel: from the agent's pane on dev, `curl -s -XPOST 127.0.0.1:7879/cmd -d '{"cmd":"ship","ticket":"<id>"}'` → 403; `ssh -o BatchMode=yes eva-board.exe.xyz true` with the deploy key → refused; `ssh aw-control.exe.xyz` → refused.
- [ ] Kill the tunnel (`pkill -f 'ssh -N .*-R'` on control) while an agent works; hooks spool on dev; after restart they replay once (board catches up, no duplicate Slack posts).
- [ ] Measure with 1, 2, 3 concurrent agents (`maxConcurrentAgents` 1→3): `ssh exe.dev billing usage`, `uptime`/`free -m` on dev during builds, and board/pane responsiveness. Set `maxConcurrentAgents` from it and write down whether a capacity upgrade is needed.
