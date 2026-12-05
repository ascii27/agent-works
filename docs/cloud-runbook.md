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
```

Check: `ssh aw-control.exe.xyz 'ssh -i ~/.ssh/aw-dev -o BatchMode=yes exedev@aw-dev.exe.xyz true'` exits 0.

Dev gets a deploy key for the project VMs:

```bash
ssh aw-dev.exe.xyz 'ssh-keygen -t ed25519 -N "" -f ~/.ssh/deploy && cat ~/.ssh/deploy.pub'
ssh exe.dev ssh-key add --tag=deploy '<paste that public key>'
ssh exe.dev tag tenant-fit deploy
ssh exe.dev tag cadence-fitness deploy
ssh exe.dev tag trove-app deploy
ssh exe.dev tag spruce-cedar deploy
# NOT eva-board: no agent deploys it until hermes moves.
```

Check: `ssh aw-dev.exe.xyz 'ssh -i ~/.ssh/deploy -o BatchMode=yes tenant-fit.exe.xyz true'` exits 0, and the same for `eva-board.exe.xyz` fails.

## 3. GitHub

- Dev: attach exe.dev's GitHub integration for the project repos (push access, not admin). Check: on dev, push a scratch branch to a project repo and delete it. If the integration cannot push, use a fine-grained PAT (contents + pull requests, project repos only) and store it with `gh auth login --with-token < tokenfile` on dev.
- Control: `gh auth login --with-token` with a token that can create and merge PRs. Pipe it from a local file over ssh, do not type it into a command line.

Check: `ssh aw-control.exe.xyz 'gh auth status'`.

## 4. Run the setup scripts and clone project repos

On each VM, the first run needs the repo; clone it, then run the script (re-running is safe):

```bash
ssh aw-control.exe.xyz 'git clone https://github.com/ascii27/agent-works ~/agent-works; bash ~/agent-works/deploy/vm/control-setup.sh'
ssh aw-dev.exe.xyz 'git clone https://github.com/ascii27/agent-works ~/agent-works; GIT_NAME="Your Name" GIT_EMAIL=you@example.com bash ~/agent-works/deploy/vm/dev-setup.sh'
```

(`AW_REPO_URL` overrides the repo URL.) `dev-setup.sh` fails loudly if `ANTHROPIC_API_KEY` or `apiKeyHelper` is present; fix that, never work around it. Control's service is enabled but not started until step 6.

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
  ssh: exedev@aw-dev.exe.xyz     # uses ~/.ssh/aw-dev on control (add an ~/.ssh/config Host entry with IdentityFile)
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
ssh aw-control.exe.xyz 'cd ~/agent-works && git pull --ff-only && npm ci && systemctl --user restart agent-works'
ssh aw-dev.exe.xyz 'cd ~/agent-works && git pull --ff-only && npm ci'    # hook and CLI
```

A board button for this comes in Phase 2.

## 9. Retire the Mac daemon

Once control is live: `harness stop` (or quit the tmux session) on the Mac. Remove the stale exe.dev keys `cherry-chores-devcontainer` and the two `ona@cherry-chores` keys (`ssh exe.dev ssh-key list`, then `ssh exe.dev ssh-key rm ...`).

Check: only one daemon is running (`ssh aw-control.exe.xyz 'systemctl --user is-active agent-works'`; none on the Mac).

## Known limits

- Any process on dev can act as any active ticket for the agent commands (red-team in ASC-119).
- The tunnel ssh may be orphaned if the daemon is killed by signal; kill it before restarting (`pkill -f 'ssh.*aw-dev'` on control).
- Spool replay is at-most-once if a replayed hook throws.

## Phase 1 results

(Filled in by Task 9.)
