# Running Agent Works on exe.dev (control + dev VMs)

The daemon and board run on `aw-control`; the coding agents run on `aw-dev`. Agents reach the daemon only through a reverse SSH tunnel to `127.0.0.1:<agentPort>`. Design: `docs/superpowers/specs/2026-12-05-cloud-agents-design.md`.

Do these once, in order. Each step has a check. Secrets are always piped from a local file into a 0600 file; never paste them on a command line.

Both VMs use the `boldsoftware/exeuntu` image, user `exedev`, home `/home/exedev`, with `claude`, `tmux`, `git` and `node` preinstalled.

## 1. Create the VMs

From the Mac:

```bash
ssh exe.dev new --name=aw-control --tag=aw
ssh exe.dev new --name=aw-dev --tag=aw
ssh exe.dev share port aw-control 7878     # private; do NOT use `share set-public`
```

Check: `ssh aw-control.exe.xyz true && ssh aw-dev.exe.xyz true`, and `ssh exe.dev ls` lists both. The board at `https://aw-control.exe.xyz` will answer only after step 6.

## 2. Keys

Control reaches dev:

```bash
ssh aw-control.exe.xyz 'ssh-keygen -t ed25519 -N "" -f ~/.ssh/aw-dev && cat ~/.ssh/aw-dev.pub'
ssh exe.dev ssh-key add --vm=aw-dev '<paste that public key>'
ssh aw-control.exe.xyz 'mkdir -p ~/.ssh && chmod 700 ~/.ssh && { grep -q "^Host aw-dev.exe.xyz$" ~/.ssh/config 2>/dev/null || cat >> ~/.ssh/config; } && chmod 600 ~/.ssh/config' <<'CFG'
Host aw-dev.exe.xyz
  IdentityFile ~/.ssh/aw-dev
  IdentitiesOnly yes
  StrictHostKeyChecking accept-new
CFG
```

Dev gets a deploy key for the project VMs:

```bash
ssh aw-dev.exe.xyz 'ssh-keygen -t ed25519 -N "" -f ~/.ssh/deploy && cat ~/.ssh/deploy.pub'
ssh exe.dev ssh-key add --tag=deploy '<paste that public key>'
ssh exe.dev tag tenant-fit deploy
ssh exe.dev tag cadence-fitness deploy
ssh exe.dev tag trove-app deploy
ssh exe.dev tag spruce-cedar deploy
# NOT eva-board: no agent deploys it until hermes moves.
ssh aw-dev.exe.xyz 'mkdir -p ~/.ssh && chmod 700 ~/.ssh && { grep -q "^Host \*.exe.xyz$" ~/.ssh/config 2>/dev/null || cat >> ~/.ssh/config; } && chmod 600 ~/.ssh/config' <<'CFG'
Host *.exe.xyz
  IdentityFile ~/.ssh/deploy
  IdentitiesOnly yes
  StrictHostKeyChecking accept-new
CFG
```

The config only selects the key. What the deploy key can reach is enforced by its exe.dev tag scoping, so it must not reach control or eva-board (checked below).

Checks (each uses BatchMode, IdentitiesOnly, accept-new and an explicit -i key). Run the positive ones and confirm they exit 0; each negative check prints a verdict and must print `PASS: refused` (the ssh must fail with "Permission denied"; a timeout or DNS error prints FAIL, not PASS). The inner ssh uses `-n` so it does not read the rest of the check script from stdin. A FAIL that says it reached the VM is a scoping bug. The config blocks are guarded, so re-running this step does not duplicate them.

```bash
# positive: control -> dev with the aw-dev key
ssh aw-control.exe.xyz 'ssh -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -i ~/.ssh/aw-dev exedev@aw-dev.exe.xyz true'
# positive: dev -> a deploy VM with the deploy key
ssh aw-dev.exe.xyz 'ssh -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -i ~/.ssh/deploy tenant-fit.exe.xyz true'
# negative (must print PASS): deploy key -> eva-board
ssh aw-dev.exe.xyz bash -s <<'CHK'
out=$(ssh -n -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 -i ~/.ssh/deploy eva-board.exe.xyz true 2>&1); rc=$?
if [ $rc -ne 0 ] && grep -q "Permission denied" <<<"$out"; then echo "PASS: refused"; else echo "FAIL: reached it, or couldn't tell (rc=$rc): $out"; fi
CHK

# negative (must print PASS): deploy key -> control
ssh aw-dev.exe.xyz bash -s <<'CHK'
out=$(ssh -n -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 -i ~/.ssh/deploy aw-control.exe.xyz true 2>&1); rc=$?
if [ $rc -ne 0 ] && grep -q "Permission denied" <<<"$out"; then echo "PASS: refused"; else echo "FAIL: reached it, or couldn't tell (rc=$rc): $out"; fi
CHK

# negative (must print PASS): aw-dev key (on control) -> a deploy VM
ssh aw-control.exe.xyz bash -s <<'CHK'
out=$(ssh -n -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 -i ~/.ssh/aw-dev tenant-fit.exe.xyz true 2>&1); rc=$?
if [ $rc -ne 0 ] && grep -q "Permission denied" <<<"$out"; then echo "PASS: refused"; else echo "FAIL: reached it, or couldn't tell (rc=$rc): $out"; fi
CHK
```

## 3. GitHub

- Dev: attach exe.dev's GitHub integration for the project repos (push access, not admin). Check: on dev, push a scratch branch to a project repo and delete it. If the integration cannot push, use a fine-grained PAT (contents + pull requests, project repos only) and store it the same way: `ssh aw-dev.exe.xyz 'gh auth login --with-token' < <path-to-pat-file>`.
- Control: a token that can create and merge PRs, in a file on the Mac:
  `ssh aw-control.exe.xyz 'gh auth login --with-token' < <path-to-token-file>`

Check: `ssh aw-control.exe.xyz 'gh auth status'`.

## 4. Run the setup scripts and clone project repos

The agent-works repo is public, so cloning it needs no credentials. On each VM, the first run needs the repo; clone it, then run the script (re-running is safe):

```bash
ssh aw-control.exe.xyz 'git clone https://github.com/ascii27/agent-works ~/agent-works; bash ~/agent-works/deploy/vm/control-setup.sh'
ssh aw-dev.exe.xyz 'git clone https://github.com/ascii27/agent-works ~/agent-works; GIT_NAME="Your Name" GIT_EMAIL=you@example.com bash ~/agent-works/deploy/vm/dev-setup.sh'
```

(`AW_REPO_URL` overrides the repo URL.) `dev-setup.sh` checks auth before it changes anything, and fails loudly (naming what it found, never its value) if a login shell sets `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_BASE_URL`, or `~/.claude/settings.json` / `settings.local.json` has `apiKeyHelper` or an `env` block setting any `ANTHROPIC_*`; fix that, never work around it. It also installs an sshd drop-in (`/etc/ssh/sshd_config.d/agent-works.conf`: `ClientAliveInterval 15`, `ClientAliveCountMax 3`) so a dead control connection, and its reverse forward of the agent port, is dropped within about 45 s. Control's service is enabled but not started until step 6.

Then clone each project repo on dev at the path the config will name (`projects.*.repo`), for example `ssh aw-dev.exe.xyz 'git clone git@github.com:<owner>/tenant-fit.git ~/tenant-fit'`.

Check: `ssh aw-dev.exe.xyz 'jq .hasCompletedOnboarding ~/.claude.json; ls ~/.agent-works'` shows `true` and `sessions spool worktrees secrets`.

Folder trust: setup pre-trusts the worktree root (`~/.agent-works/worktrees`). Whether Claude honors trust on a parent folder for per-ticket worktrees must be verified on the first ticket. If Claude still asks per worktree, the daemon already raises an alert on the trust prompt; answer it from the board and extend setup to seed trust per worktree.

## 5. Secrets (never printed)

From the Mac:

```bash
ssh aw-dev.exe.xyz 'umask 077; mkdir -p ~/.agent-works; cat > ~/.agent-works/claude-oauth-token' < ~/.agent-works/claude-oauth-token
ssh aw-control.exe.xyz 'umask 077; mkdir -p ~/.agent-works; cat > ~/.agent-works/.env' < ~/.agent-works/.env      # LINEAR_API_KEY, Slack tokens
ssh aw-dev.exe.xyz 'umask 077; mkdir -p ~/.agent-works/secrets; cat > ~/.agent-works/secrets/nihongo-passcode' < <local passcode file>
```

The Claude token is `CLAUDE_CODE_OAUTH_TOKEN`; `launch.sh` reads it from `~/.agent-works/claude-oauth-token`. Dev never gets `ANTHROPIC_API_KEY` or `apiKeyHelper`.

Check: `ssh aw-dev.exe.xyz 'stat -c "%a %n" ~/.agent-works/claude-oauth-token ~/.agent-works/secrets/*'` shows `600`, and `ssh aw-control.exe.xyz 'stat -c "%a" ~/.agent-works/.env'` shows `600`.

## 6. Config on control

Write `~/.agent-works/config.yaml` on control (same shape as the Mac's, with repo paths as they are on dev) plus:

```yaml
dev:
  ssh: exedev@aw-dev.exe.xyz
  userHome: /home/exedev
publicHost: aw-control.exe.xyz
maxConcurrentAgents: 1
claude:
  extraArgs: ["--model", "opus"]
```

Then `ssh aw-control.exe.xyz 'systemctl --user restart agent-works'` (or `start`).

Check: `ssh aw-control.exe.xyz 'systemctl --user is-active agent-works; journalctl --user -u agent-works -n 30 --no-pager'` shows active and a connected tunnel; the board loads at `https://aw-control.exe.xyz`; a Todo ticket gets an agent on dev.

## 7. Changes in other repos (separate PRs there)

- tenant-fit and cadence-fitness CLAUDE.md: "Michael's key" becomes "the dev VM's deploy key".
- trove: drop `ssh exe.dev share port trove-app 8000` and add its deploy notes (from memory).
- nihongo-practice: say where the passcode file is (`~/.agent-works/secrets/nihongo-passcode` on dev).
- eva: remove the Deploy heading (no agent deploys until hermes moves).

## 8. Updating Agent Works itself (never by an agent)

```bash
ssh aw-control.exe.xyz 'cd ~/agent-works && bash deploy/vm/control-setup.sh'   # pulls, re-renders the unit (picks up a new node path), npm ci, restarts
ssh aw-dev.exe.xyz 'cd ~/agent-works && git pull --ff-only && npm ci'    # hook and CLI
```

A board button for this comes in Phase 2.

## 9. Retire the Mac daemon

Once control is live: `harness stop` (or quit the tmux session) on the Mac. Remove the stale exe.dev keys `cherry-chores-devcontainer` and the two `ona@cherry-chores` keys (`ssh exe.dev ssh-key list`, then `ssh exe.dev ssh-key rm ...`).

Check: only one daemon is running (`ssh aw-control.exe.xyz 'systemctl --user is-active agent-works'`; none on the Mac).

## Before cutover (Task 9) checks

Check these on the real VMs before retiring the Mac daemon:

- [ ] The exe.dev HTTPS proxy as the board sees it: log a request's `Host`, remote address and any `X-Forwarded-*` headers. `fromThisMachine` must be false for every request that came through the proxy (`curl https://aw-control.exe.xyz/state` returns 403), while `harness status` on control itself still works.
- [ ] The token and model on a real base redeploy: after a merge, the headless `claude -p` on dev signs in with `CLAUDE_CODE_OAUTH_TOKEN` from `~/.agent-works/claude-oauth-token`, uses the configured `--model`, and its log on control ends with `DEPLOYED <url>`.
- [ ] Dev reboot recovery: reboot dev with a ticket active. The next agent start (or `r` restart) recreates the tmux session; the tunnel re-binds the agent port on dev (`ssh aw-dev.exe.xyz 'ss -ltn | grep <agentPort>'`); hooks spooled meanwhile are replayed; the board showed one "host-unreachable" event, not a session-down alert per ticket, while dev was down.
- [ ] Folder trust: whether the worktree-root trust from `dev-setup.sh` covers each per-ticket worktree (no trust prompt on the first ticket). See step 4.
- [ ] sshd keepalive on dev: `ssh aw-dev.exe.xyz 'sudo sshd -T | grep -i clientalive'` shows `clientaliveinterval 15` and `clientalivecountmax 3`.

## Known limits

- Any process on dev can act as any active ticket for the agent commands (red-team in ASC-119).
- The tunnel ssh may be orphaned if the daemon is killed by signal; stop the service, then kill it before restarting: `ssh aw-control.exe.xyz "systemctl --user stop agent-works; pkill -f '[s]sh .*-R 127.0.0.1'"` (the bracket keeps pkill from matching its own command line).
- Spool replay is at-most-once if a replayed hook throws.
- Spool replay can replay a stale `PermissionRequest` while the agent is already working again (the prompt it asked about is gone).
- Spool replay removes the file only after replaying it: if the daemon dies between the two, the next replay repeats those events (a small duplicate window).

## Phase 1 results

(Filled in by Task 9.)
