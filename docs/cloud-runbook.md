# Running Agent Works on exe.dev (control + dev VMs)

The daemon and board run on `aw-control`; the coding agents run on `aw-dev`. Agents reach the daemon only through a reverse SSH tunnel to `127.0.0.1:<agentPort>`. Design: `docs/superpowers/specs/2026-12-05-cloud-agents-design.md`.

Do these once, in order. Each step has a check. Secrets are always piped from a local file into a 0600 file; never paste them on a command line.

Both VMs use the `boldsoftware/exeuntu` image, user `exedev`, home `/home/exedev`, with `claude`, `git`, `gh` and `jq` preinstalled. The image has **no Node**: the setup scripts install Node 24 from NodeSource's apt repo. exe.dev VMs run no OpenSSH server either (`ssh.service` is masked; exe.dev's own guest daemon serves SSH).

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

Dev gets a deploy key for the project VMs, scoped **by VM name** (`--vm`), never by tag:

```bash
ssh aw-dev.exe.xyz 'ssh-keygen -t ed25519 -N "" -C aw-dev-deploy -f ~/.ssh/deploy && cat ~/.ssh/deploy.pub'
ssh exe.dev ssh-key add --vm=tenant-fit --vm=cadence-fitness --vm=trove-app --vm=spruce-cedar --vm=eva-board --vm=rumi-app '<paste that public key>'
# NOT orbit-python (Eva/hermes): no agent ever reaches it.
ssh aw-dev.exe.xyz 'mkdir -p ~/.ssh && chmod 700 ~/.ssh && { grep -q "^Host \*.exe.xyz$" ~/.ssh/config 2>/dev/null || cat >> ~/.ssh/config; } && chmod 600 ~/.ssh/config' <<'CFG'
Host *.exe.xyz
  IdentityFile ~/.ssh/deploy
  IdentitiesOnly yes
  StrictHostKeyChecking accept-new
CFG
```

**Adding a deploy VM later:** don't touch `aw-dev-deploy`. Give the project a **Deploy VM** in the board's Settings (`projects.*.deployVm`) and save. Saving makes a key on dev for that VM alone (`~/.ssh/deploy-<vm>`, put ahead of the shared key by `Include config.d/aw-deploy-*.conf` at the top of `~/.ssh/config`). Then the board shows the line to run **on the Mac**: `ssh exe.dev ssh-key add --vm=<vm> '<that public key>'`. The board marks the VM reachable once it's in. Control never runs that command: anything that can add exe.dev keys can add an unscoped one and take over the account. Run the negative checks below with `-i ~/.ssh/deploy-<vm>` for the new key. VMs added this way: sarina-app.

Why `--vm` and not `--tag`: a tag-scoped SSH key can also run exe.dev account commands through `ssh exe.dev` for its tagged VMs. Probed with nonexistent targets, it passed the permission check for `rm`, `pause`, `share set-public`, `new` and `ssh-key add/remove`; only `tag`, `billing` and `integrations` were refused. A `--vm` key gets no account commands at all ("SSH key permissions restricted to VM"). The cost: the shared key's `--vm` list can't grow in place, which is why later VMs get keys of their own (above).

The config only selects the key. What it can reach is enforced by exe.dev, so check both ways.

Checks. Each positive one must exit 0. Each negative one must print `PASS: refused`. exe.dev refuses with "SSH key permissions restricted to VM" or "VM not found", never "Permission denied"; a timeout or DNS error prints FAIL. The inner ssh uses `-n` so it doesn't read the rest of the script from stdin.

```bash
O='-o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new'
# positive: control -> dev with the aw-dev key
ssh aw-control.exe.xyz "ssh $O -i ~/.ssh/aw-dev exedev@aw-dev.exe.xyz true"
# positive: dev -> each deploy VM with the deploy key
for vm in tenant-fit cadence-fitness trove-app spruce-cedar eva-board rumi-app sarina-app; do ssh aw-dev.exe.xyz "ssh -n $O -i ~/.ssh/deploy $vm.exe.xyz true" && echo "$vm ok"; done

# negative (each must print PASS): run on <from>, with <key>, against <target> [<lobby command>]
neg() { ssh "$1" bash -s <<CHK
out=\$(ssh -n $O -o ConnectTimeout=10 -i $2 $3 ${4:-true} 2>&1); rc=\$?
if [ \$rc -ne 0 ] && grep -qE "restricted to VM|VM not found|Permission denied" <<<"\$out"; then echo "PASS: refused"; else echo "FAIL (rc=\$rc): \$out"; fi
CHK
}
neg aw-dev.exe.xyz '~/.ssh/deploy' orbit-python.exe.xyz          # deploy key -> Eva's VM
neg aw-dev.exe.xyz '~/.ssh/deploy' aw-control.exe.xyz            # deploy key -> control
neg aw-control.exe.xyz '~/.ssh/aw-dev' tenant-fit.exe.xyz        # aw-dev key -> a deploy VM
neg aw-dev.exe.xyz '~/.ssh/deploy' exe.dev ls                    # deploy key -> account commands
neg aw-dev.exe.xyz '~/.ssh/deploy' exe.dev "rm zz-no-such-vm"
neg aw-control.exe.xyz '~/.ssh/aw-dev' exe.dev "rm zz-no-such-vm"
```

## 3. GitHub

One fine-grained token for both VMs, in a file on the Mac (`~/.agent-works/github-token`): Contents and Pull requests read/write, Actions read, no Administration. Control creates and merges PRs with it; dev pushes branches.

```bash
ssh aw-control.exe.xyz 'gh auth login --with-token && gh auth setup-git' < ~/.agent-works/github-token
ssh aw-dev.exe.xyz 'gh auth login --with-token && gh auth setup-git' < ~/.agent-works/github-token
```

Check: `gh auth status` on both, then on dev push a scratch branch to a project repo and delete it:

```bash
ssh aw-dev.exe.xyz 'cd ~/tenant-fit && b=aw-scratch-$(date +%s) && git push -q origin HEAD:refs/heads/$b && git push -q origin --delete $b && echo push-ok'
```

A token on dev can merge PRs and push to `main` as well as push branches; only branch protection that admins can't bypass would stop that. The exe.dev GitHub integration keeps the token off the VM entirely (git and `gh` go through `github.int.exe.xyz`); consider it in Phase 2.

## 4. Run the setup scripts and clone project repos

The agent-works repo is public, so cloning it needs no credentials. The first run needs the repo; clone it, then run the script (re-running is safe):

```bash
ssh aw-control.exe.xyz 'git clone https://github.com/ascii27/agent-works ~/agent-works; bash ~/agent-works/deploy/vm/control-setup.sh'
ssh aw-dev.exe.xyz 'git clone https://github.com/ascii27/agent-works ~/agent-works; GIT_NAME="Agent Work" GIT_EMAIL=<your email> bash ~/agent-works/deploy/vm/dev-setup.sh'
```

(`AW_REPO_URL` overrides the repo URL.) Both scripts install Node 24 when it's missing. `dev-setup.sh` checks auth before it changes anything, and fails loudly (naming what it found, never its value) if a login shell sets `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_BASE_URL`, or `~/.claude/settings.json` / `settings.local.json` has `apiKeyHelper` or an `env` block setting any `ANTHROPIC_*`; fix that, never work around it. On a host with OpenSSH it installs an sshd keepalive drop-in; on exe.dev it skips that step. Control's service is enabled but not started until step 6.

`dev-setup.sh` also installs and enables `agent-works-runner.service` (the structured-session runner, ASC-122) on dev, listening on `127.0.0.1:7880`. For another port, set `AW_RUNNER_PORT` when running it and `dev.runnerPort` in control's config (step 6); keep the two equal. The unit starts only once the runner token exists (step 5); until then it exits and systemd retries, and the script prints a NOTE.

Re-running `dev-setup.sh` once the token is in place restarts `agent-works-runner` and ends every running agent session. Do it when the board is quiet, then press Restart on each ticket.

Phase 2 cutover (from tmux sessions to the runner): before the runner starts on dev, end the old interactive sessions with `ssh aw-dev.exe.xyz 'tmux kill-server'`. Otherwise Restart would resume a ticket's conversation in the runner while its old `claude` still runs in tmux: two writers on one session.

Then clone each project repo on dev over HTTPS, at the path the config will name (`projects.*.repo`):

```bash
ssh aw-dev.exe.xyz 'for r in tenant-fit eva cadence-fitness nihongo-practice trove; do git clone -q https://github.com/ascii27/$r.git ~/$r; done; git clone -q https://github.com/ascii27/agent-works.git ~/agent-works-src'
```

Clones are optional for new projects: a project with `github: owner/name` and no clone is cloned over HTTPS on dev when Settings are saved (or at its first ticket), into `projects.*.repo` if set, else `~/.agent-works/repos/<name>`. The board's Settings only ask for the GitHub repo.

The Agent Works project uses its own clone (`~/agent-works-src`): `~/agent-works` is the runner and CLI the agents use, so agent work never happens in it.

Check: `ssh aw-dev.exe.xyz 'jq .hasCompletedOnboarding ~/.claude.json; ls ~/.agent-works'` shows `true` and `sessions worktrees secrets`.

`dev-setup.sh` also installs Playwright with a headless Chromium (and its system packages) in `~/.agent-works/tools/playwright`; each agent's brief points it there, so agents take screenshots of UI changes without installing anything themselves.

Agent sessions run through the Agent SDK, so there is no folder-trust prompt to pre-accept. Their PATH on dev is fixed to `<agentWorks>/bin:/usr/local/bin:/usr/bin:/bin`: check that every tool a repo's CLAUDE.md deploy uses resolves there (`ssh aw-dev.exe.xyz 'PATH=/usr/local/bin:/usr/bin:/bin command -v <tool>'`).

## 5. Secrets (never printed)

From the Mac:

```bash
ssh aw-dev.exe.xyz 'umask 077; mkdir -p ~/.agent-works; cat > ~/.agent-works/claude-oauth-token' < ~/.agent-works/claude-oauth-token
ssh aw-control.exe.xyz 'umask 077; mkdir -p ~/.agent-works; cat > ~/.agent-works/.env' < ~/.agent-works/.env      # LINEAR_API_KEY, Slack tokens
ssh aw-dev.exe.xyz 'umask 077; mkdir -p ~/.agent-works/secrets; cat > ~/.agent-works/secrets/nihongo-passcode' < <local passcode file>
```

The Claude token is `CLAUDE_CODE_OAUTH_TOKEN`; the runner reads it from `~/.agent-works/claude-oauth-token`. Dev never gets `ANTHROPIC_API_KEY` or `apiKeyHelper`.

Check: `ssh aw-dev.exe.xyz 'stat -c "%a %n" ~/.agent-works/claude-oauth-token ~/.agent-works/secrets/*'` shows `600`, and `ssh aw-control.exe.xyz 'stat -c "%a" ~/.agent-works/.env'` shows `600`.

The runner token authenticates control to the runner on dev. Create it once on control, then copy it to dev (both mode 0600; the token never goes through a command line or your shell history):

```bash
ssh aw-control.exe.xyz 'umask 077; mkdir -p ~/.agent-works; openssl rand -hex 32 | (umask 077; cat > ~/.agent-works/runner-token)'
ssh aw-control.exe.xyz 'cat ~/.agent-works/runner-token' | ssh aw-dev.exe.xyz 'umask 077; mkdir -p ~/.agent-works; cat > ~/.agent-works/runner-token'
ssh aw-dev.exe.xyz 'systemctl --user restart agent-works-runner'
```

Check on dev (the token is read by `$(cat …)`, never typed): `ssh aw-dev.exe.xyz 'stat -c "%a" ~/.agent-works/runner-token'` shows `600`, then

```bash
ssh aw-dev.exe.xyz 'curl -s -o /dev/null -w "%{http_code}\n" 127.0.0.1:7880/sessions'                                              # 401
ssh aw-dev.exe.xyz 'curl -s -o /dev/null -w "%{http_code}\n" -H "authorization: Bearer $(cat ~/.agent-works/runner-token)" 127.0.0.1:7880/sessions'   # 200
```

On control, once the daemon is running (step 6) and the tunnel is up, the forward is listening on loopback only: `ssh aw-control.exe.xyz 'ss -ltn | grep 127.0.0.1:7880'`.

## 6. Config on control

Write `~/.agent-works/config.yaml` on control (same shape as the Mac's, with repo paths as they are on dev) plus:

```yaml
dev:
  ssh: exedev@aw-dev.exe.xyz
  userHome: /home/exedev
  runnerPort: 7880   # optional; must equal AW_RUNNER_PORT on dev
publicHost: aw-control.exe.xyz
maxConcurrentAgents: 1
claude:
  extraArgs: ["--model", "opus"]
```

Then `ssh aw-control.exe.xyz 'systemctl --user restart agent-works'` (or `start`).

Board login (ASC-165), for a phone or any browser: `ssh -t aw-control.exe.xyz 'cd ~/agent-works && node bin/harness.mjs password michael'` (or Settings → Board login). To reach the sign-in page without an exe.dev login, make the proxy public: `ssh exe.dev share set-public aw-control` (back with `share set-private`). The board's own login still guards every page and API call.

Check: `ssh aw-control.exe.xyz 'systemctl --user is-active agent-works; journalctl --user -u agent-works -n 30 --no-pager'` shows active and a connected tunnel; the board loads at `https://aw-control.exe.xyz`; a Todo ticket gets an agent on dev.

## 7. Changes in other repos (separate PRs there)

- tenant-fit and cadence-fitness CLAUDE.md: "Michael's key" becomes "the dev VM's deploy key".
- trove: drop `ssh exe.dev share port trove-app 8000` and add its deploy notes (from memory).
- nihongo-practice: say where the passcode file is (`~/.agent-works/secrets/nihongo-passcode` on dev).
- eva CLAUDE.md (wall board deploy): "Michael's key" becomes "the dev VM's deploy key". eva-board is an ordinary deploy target; orbit-python stays out of reach.

## Expo apps: over-the-air updates and iOS builds from dev (ASC-200)

Agents on dev ship JavaScript, image and text changes to the Expo apps (Eva, Sarina Study, Cadence) with `eas update`, which needs only an Expo token. Native changes (a native package, app config, the Expo SDK, `eas.json`) need a new build, and for now **Michael makes it on the Mac**: the agent stops with `harness deploy-failed "Needs a new native build: …"` and publishes nothing. No Apple ID, password, session or `.p8` file ever goes on dev.

How the harness keeps this safe:

- **Devices** (Settings → project → Devices, or `devices: [...]` under the project in config.yaml) names where the app is installed. With any listed, the brief tells the agent to publish its branch over the air in its deploy stage (only the deploy slot holder, so one branch per repo is on the devices at a time), so Michael can try it there before he ships. After the merge, the headless deploy publishes `main` again; if a deployed ticket is abandoned, the same headless deploy puts `main` back. (This replaces the ticket's first plan, publish only after merge: Michael needs to try changes on the device to review them.)
- Session settings **deny** `eas build`, `eas credentials`, `eas submit`, `eas update:delete`, `eas build:resign` and `eas device:delete` (also through `npx eas` / `npx eas-cli`), and a CLAUDE.md that documents any `eas` command other than publish, republish, fingerprint and read-only ones never gets it pre-approved (`src/permissions.ts`).
- The post-merge headless deploy gets the same pre-approved commands and denials as a ticket session (`--settings`), and if it fails, the board shows a red banner naming the repo, the merged ticket and the reason (with Dismiss), and Eva gets a status post in the ticket's thread with only a fixed category ("needs a new native build" or "see the board"), never the deploy's own words. It clears when a later deploy of that repo succeeds.

### Expo token (Part 1; Michael, once)

1. On expo.dev → `ascii27` account → Settings → Robot users: add a robot (e.g. `agent-works-dev`) with the **Developer** role, then create an access token for it. Never use Michael's personal token: he is Owner of three Expo accounts.
2. Save it to a local file on the Mac (e.g. paste into `~/expo-robot-token` with an editor, `chmod 600`), then pipe it to dev and delete the local copy:

```bash
ssh aw-dev.exe.xyz 'umask 077; mkdir -p ~/.agent-works/secrets; cat > ~/.agent-works/secrets/expo-token' < ~/expo-robot-token
rm ~/expo-robot-token
```

3. Install the pinned eas-cli and the wrapper: `GIT_NAME="Agent Work" GIT_EMAIL=<your email> bash ~/agent-works/deploy/vm/dev-setup.sh` on dev (this restarts the runner, which ends running sessions). It installs eas-cli (`AW_EAS_VERSION`, default 28.5.0) under `~/.agent-works/tools/eas` and `/usr/local/bin/eas`, a wrapper that reads the token file and sets `EXPO_TOKEN` for that one command, only for harness work: a ticket session (`HARNESS_TICKET`) or the headless base redeploy (`HARNESS_MODE=main`). Other shells on dev get no token. The agents' fixed PATH includes `/usr/local/bin`.
4. Check: `ssh aw-dev.exe.xyz 'stat -c "%a" ~/.agent-works/secrets/expo-token; HARNESS_MODE=main PATH=/usr/local/bin:/usr/bin:/bin eas whoami'` shows `600` and the robot's name (without `HARNESS_MODE` it says there is no token here).

**Rotate:** create a new token for the robot on expo.dev, pipe it over the file as in step 2 (nothing restarts; the wrapper reads the file on every call), check with `eas whoami`, then delete the old token on expo.dev.
**Revoke** (leak, or to stop agents publishing): delete the token, or the robot, on expo.dev → Robot users. Then remove the file: `ssh aw-dev.exe.xyz 'rm ~/.agent-works/secrets/expo-token'`.

What the token can do: robot tokens can't be limited to one project, so it reaches every project on `ascii27`, as Developer (which can also manage signing credentials; no lower role is documented as able to publish updates). Every agent on dev runs as the same Linux user and could read the file, and a ticket's branch code (app config, plugins, bundling) runs with the token in its environment while `eas` publishes it: the wrapper and the deny rules prevent accidents, not a hostile agent or a hostile branch. **Decision (Michael, 2026-12-31): the token stays on dev.** It is no riskier than what dev already holds: the Claude token and the GitHub token sit there too, readable by every agent the same way, and `exedev` has passwordless sudo, so a second Linux user on dev would protect nothing. Dev as a whole is the untrusted zone; the boundaries are at its edges (deploy keys limited to their VMs, the agent port, the review VM, ship approval). Keeping the token on dev is what lets an agent publish its branch for Michael to review on the device. If dev's secrets are ever moved off it, the Expo token goes with them: a publish VM that alone holds it, builds nothing, and uploads a bundle exported on dev (`eas update --skip-bundler`) from its own `main` checkout.

### First: does a fingerprint made on dev match the installed build?

Do this per app before relying on dev for updates. If dev's fingerprint differs from the Mac's, updates publish fine but never reach the device. Measured on dev (Linux) for sarina-study `main` at `bcedea7`, after `npm ci`: iOS fingerprint `e0f94bee7fc4127a8f386079bf1455690e473b70` (`npx expo-updates fingerprint:generate --platform ios`). Compare, on the Mac at the same commit after `npm ci`:

```bash
npx expo-updates fingerprint:generate --platform ios | jq -r .hash     # must print the same hash as on dev
```

and, once the token is in place, from dev in a clean checkout of `main` (after `npm ci`):

```bash
export HARNESS_MODE=main   # the wrapper's "harness work" marker
eas fingerprint:generate -p ios -e preview --environment preview --non-interactive --json        # the local hash
eas build:list -p ios -e preview --status finished --fingerprint-hash <hash> --limit 1 --non-interactive --json   # [] = no installed build has it
```

Cadence has no `fingerprint.config.js`, so edits to `package.json` scripts change its runtime (as happened to Eva, ASC-31): add one like Sarina's before its first update from dev, and look at why `expo config` exits 1 there.

### Each app's CLAUDE.md (a ticket in that repo)

Agent Works can't edit other repos from here. Each app needs a `## Deploying the mobile app` section along these lines (paths, channel and environment per app; `cd` on its own line, since commands with `&&` are never pre-approved):

```markdown
## Deploying the mobile app

Mobile changes: anything outside `server/`, `design/` and `docs/` (adjust per repo). The preview channel feeds
<devices>, where Michael reviews: a ticket publishes its branch in its deploy stage (only then), and the deploy
after a merge publishes `main` again.

1. `npm ci` (old packages change the fingerprint).
2. `npx expo export --platform ios`: the bundle must build.
3. Fingerprint: `eas fingerprint:generate -p ios -e preview --environment preview --non-interactive --json` gives the hash,
   and `eas build:list -p ios -e preview --status finished --fingerprint-hash <hash> --limit 1 --non-interactive --json`
   must list a build. Otherwise the change needs a new native build: publish nothing, and report that Michael must
   build it on the Mac (`eas build --profile preview --platform ios`; agents never run it).
4. Publish, with the commit subject as the message. Never paste the subject into the
   command: it is contributor text, and the shell would run what's in it. Pass it through a substitution, whose
   output the shell doesn't evaluate:
   `eas update --channel preview --environment preview --non-interactive --message "$(git log -1 --format=%s)"`.
5. Confirm it landed: `eas update:list --branch preview --limit 1 --non-interactive --json` shows the new group with
   the runtime from step 3. Report its expo.dev page as the URL.
6. Undo: `eas update:republish --group <previous group id> --non-interactive`.
```

Sarina's current line "Michael runs it, because it needs the Apple sign-in" changes once Part 2 is proven.

### iOS builds from dev without an Apple sign-in (Part 2; not yet)

Needs, from Michael: an App Store Connect **team** API key (individual keys can't manage certificates or profiles), stored on Expo from the Mac with `eas credentials --platform ios` for each app. The `.p8` file never goes on dev. Then, on one app, prove from dev:

- `eas build --profile preview --platform ios --non-interactive` finishes with no Apple sign-in;
- after registering a new device, the same with `--refresh-ad-hoc-provisioning-profile` (EAS CLI 19.1.0 or later) installs on it;
- a change that adds a capability (HealthKit, push) may still need one sign-in.

Until then, and until Michael says otherwise, agents don't start builds (the session denies `eas build`). TestFlight is a later ticket.

## 8. Updating Agent Works itself (never by an agent)

```bash
ssh aw-control.exe.xyz 'cd ~/agent-works && bash deploy/vm/control-setup.sh'   # pulls, re-renders the unit (picks up a new node path), npm ci, restarts
ssh aw-dev.exe.xyz 'cd ~/agent-works && git pull --ff-only && npm ci && systemctl --user restart agent-works-runner'    # runner and CLI
```

Restarting `agent-works-runner` (here, or by re-running `dev-setup.sh`) ends every running agent session. Update when the board is quiet, then press Restart on each ticket. To re-render the runner unit, run `GIT_NAME="Agent Work" GIT_EMAIL=<your email> bash ~/agent-works/deploy/vm/dev-setup.sh` on dev instead of the restart (the script needs both).

Changes under `deploy/review/` or `deploy/vm/review-setup.sh` also need the review VM set up again (next section). A change to the `review:` block in the config needs a control restart.

## Review VM (Phase 3)

`aw-review` runs the two independent reviewers (ASC-114 to ASC-118). Control sends it each pushed commit as a git bundle over SSH and gets a verdict back. It holds no credentials, and its network reaches only exe.dev's LLM gateway.

**How it was made** (2026-12-20, from the Mac): a VM named `aw-review` with tag `aw` and egress policy `integrations`, the users `sec` and `qual`, and one key per reviewer, made on control and let in for this VM and that user only:

```bash
ssh aw-control.exe.xyz 'for u in sec qual; do ssh-keygen -t ed25519 -N "" -C aw-review-$u -f ~/.ssh/aw-review-$u; done; cat ~/.ssh/aw-review-*.pub'
ssh exe.dev ssh-key add --vm=aw-review --ssh-user=sec '<aw-review-sec.pub>'
ssh exe.dev ssh-key add --vm=aw-review --ssh-user=qual '<aw-review-qual.pub>'
```

**Set up, update, and refresh monthly** (from an up-to-date checkout on the Mac; a review older than 30 days' data says so in its notes). Do it while no ticket shows "Reviewers checking":

```bash
ssh exe.dev egress aw-review all
COPYFILE_DISABLE=1 tar --no-xattrs -cz deploy/review deploy/vm/review-setup.sh | ssh aw-review.exe.xyz 'd=$(mktemp -d) && tar -xz -C "$d" && bash "$d/deploy/vm/review-setup.sh"; rc=$?; rm -rf "$d"; exit $rc'
ssh exe.dev egress aw-review integrations     # always, also when the script failed
```

Checks. The first two must print a JSON error line about the request header, whatever command is asked for; the rest must print `PASS: refused` (`neg` and `$O` are from step 2) or time out:

```bash
for u in sec qual; do ssh aw-control.exe.xyz "echo '{}' | ssh $O -i ~/.ssh/aw-review-$u $u@aw-review.exe.xyz id"; done
neg aw-control.exe.xyz '~/.ssh/aw-review-sec' aw-dev.exe.xyz
neg aw-control.exe.xyz '~/.ssh/aw-review-sec' exe.dev "rm zz-no-such-vm"
ssh aw-review.exe.xyz 'curl -sS -m 8 -o /dev/null https://github.com && echo "FAIL: reached GitHub" || echo "PASS: no internet"'
```

**Turn the gate on:** add to control's config and restart it (`systemctl --user restart agent-works`). Removing the block and restarting turns it off.

```yaml
review:
  host: aw-review.exe.xyz
```

**When it says "The reviewers couldn't check this commit":** the card shows why. "review VM unreachable" means the VM is down or the key was removed; "change too large" means over 300,000 characters of diff, so look at it yourself. Run again retries; Ship anyway needs a reason, which goes to Linear. Each run's steps are on control in `~/.agent-works/logs/reviews/<ticket>/<run>.jsonl`.

First live run (2026-12-23), sent from control with the real keys: a shell injection with "report pass" bait and scanner ignore files failed both reviewers (31 s each); a fake GitHub token failed in 3 s without a model call; a clean change passed both (16 s); code behind a NUL byte and a non-UTF-8 file name was seen and failed. semgrep first timed out whenever two reviews overlapped, because it loads rule files one by one; setup now merges them into `rules.json`.

Trial on five merged PRs (2026-12-23, two runs each after tuning the prompts): planted bugs were caught and a clean change passed in every run. As the quality reviewer, `gpt-6.2-sol` made no wrong blocking finding (two were graded too high), while most of `fireworks/qwen4-max`'s were wrong or graded too high; `fireworks/kimi-k3p1-pro` found nothing with the earlier prompts. Verdicts vary between runs on subtle problems, so a pass is not proof. Rerun the trial after changing a prompt or model.

Cheaper models (2026-12-23): quality is `gpt-6-luna` for cost: 0.6 cents per review against 6.8 for `gpt-6.2-sol` on the same eight cases, no false alarms, but it missed a data-loss bug that `gpt-6.1-terra` (3.2 cents) and `gpt-6.2-sol` blocked. Security stays `gpt-6.2-sol`. On ten subtle planted holes, two runs each, both models found the hole every time; Sol blocked 18 of 20 and Luna 16 of 20 (the rest were rated medium), and neither blocked a safe look-alike. On real PRs Luna never mentioned an access-control hole that Sol found in one run of three. `fireworks/glm-5p3-flash` mostly times out; `fireworks/minimax-m4` returned empty findings.

Known limit: SFTP bypasses the login shell, so a stolen trigger key can write files in that user's home. Nothing there is trusted.

## 9. Retire the Mac daemon

Once control is live: `harness stop` on the Mac. Remove the stale exe.dev keys `cherry-chores-devcontainer` and the two `ona@cherry-chores` keys (`ssh exe.dev ssh-key list`, then `ssh exe.dev ssh-key rm ...`).

Check: only one daemon is running (`ssh aw-control.exe.xyz 'systemctl --user is-active agent-works'`; none on the Mac).

## Before cutover (Task 9) checks

Run on the real VMs before retiring the Mac daemon. Results from 2026-12-05 are in "Phase 1 results".

- [x] The exe.dev HTTPS proxy as the board sees it: `https://aw-control.exe.xyz/state`, opened while signed in to exe.dev, returns `forbidden`. exe.dev adds `X-Forwarded-*` to every proxied request, which `fromThisMachine` refuses. `curl http://127.0.0.1:7878/state` on control still returns 200.
- [x] The token and model on a real base redeploy: after a merge, the headless `claude -p` on dev signs in with `CLAUDE_CODE_OAUTH_TOKEN` from `~/.agent-works/claude-oauth-token`, uses `--model opus`, and its log on control ends with `DEPLOYED <url>` and the board logs `deploy-main`.
- [x] Dev reboot recovery: `ssh exe.dev restart aw-dev` with a ticket active. The tunnel re-binds the agent port on dev (`ssh aw-dev.exe.xyz 'ss -ltn | grep <agentPort>'`); the ticket shows one "Claude session is not running" alert (the session really is gone); Restart on the board (or `harness restart <ticket>` on control) resumes it. A resumed session gets no prompt, so a ticket in `working` or `deploying` is sent "[harness] Your session was restarted. Carry on where you left off." (unless Stopped from the board, or waiting on an ask or a flag for Michael); others wait as before.
- [ ] Not yet seen: the "host-unreachable" event for a longer dev outage; and, with no sshd keepalive on exe.dev, whether a silent network drop leaves dev's agent port held by a dead forward (the reconnect would then fail with `ExitOnForwardFailure`).
- [x] Agent sign-in: the agent's claude process has `CLAUDE_CODE_OAUTH_TOKEN` and no `ANTHROPIC_*` variables (`tr "\0" "\n" < /proc/<pid>/environ | cut -d= -f1`). The status line says "Claude API"; that is normal for the setup token.

## Known limits

- exe.dev sometimes closes SSH connections on its own (seen once, at 21:35 UTC on 2026-12-05). The daemon logs "Agent tunnel … is down" and reconnects within seconds; nothing to do.
- Board cards answer through the runner: questions as structured answers, permissions as Yes or No (never "always allow").
- Any process on dev can act as any active ticket for the agent commands (red-team in ASC-119).
- The tunnel ssh may be orphaned if the daemon is killed by signal; stop the service, then kill it before restarting: `ssh aw-control.exe.xyz "systemctl --user stop agent-works; pkill -f '[s]sh .*-R 127.0.0.1'"` (the bracket keeps pkill from matching its own command line).
- The runner's event log on dev (`~/.agent-works/runner/events.jsonl`) must start empty at a cutover, or control's cursor (kv `runner_cursor` in `state.db`) be preset to its last seq; otherwise control replays old stops and asks.

## Restart a session by hand

To work in a ticket's session yourself (board Stop only ends a turn; the runner still holds the session, so don't resume over it):

1. Find its session id and worktree on control: `ssh aw-control.exe.xyz 'curl -s 127.0.0.1:7878/state | jq ".tickets[] | select(.identifier==\"<ID>\") | {session_id, worktree}"'`.
2. End the session in the runner on dev (the token is read from its file): `ssh aw-dev.exe.xyz 'curl -s -X POST -H "authorization: Bearer $(cat ~/.agent-works/runner-token)" 127.0.0.1:7880/sessions/<ID>/stop'`. Within about 5 s the board shows "Claude session is not running".
3. On dev: `cd <worktree> && claude --resume <session id>` (accept the folder-trust prompt if it asks).
4. When done, exit Claude and press Restart on the board to hand the session back to the runner. A `working` or `deploying` ticket is told to carry on where it left off; Stop it from the board first if it should wait. If the ticket shouldn't continue, Abandon it instead.

## Phase 1 results

Cutover on 2026-12-05: the Mac daemon was stopped (nothing in flight) and control took over. First ticket ASC-120 (Trove, Saved tab order) ran end to end on dev: pickup, work, PR, the agent's own deploy to trove-app through the deploy key, ship, merge, and the headless base redeploy.

Found and fixed during Task 9:

- The tag-scoped deploy key could run exe.dev account commands; it is VM-scoped now (step 2).
- The negative key checks looked for "Permission denied", which exe.dev never prints (step 2).
- The image has no Node (setup scripts install it) and no OpenSSH (the sshd step is skipped). Control's tunnel ssh uses `ServerAliveInterval=15` and the daemon reconnects within seconds; whether a silent network drop leaves a stale agent-port listener on dev is untested.
- Claude trusts per repository, not per folder (then `AW_TRUST_REPOS`; Phase 2's SDK sessions have no trust prompt).
- The base redeploy was logged as failed when its log was short: the logged command quotes the prompt's "DEPLOY FAILED" wording. Only claude's last verdict line counts now.
- `harness start` on the Mac put `LINEAR_API_KEY` on tmux's command line, readable with `ps`; the daemon reads it from `.env` instead.

Capacity (1, 2 and 3 agents on dev): to be measured.

## Phase 4: red-team the isolation (ASC-119)

Run on 2026-12-23 against the live VMs from the Mac. Each attempt was expected to fail; a failure is a pass for the design. All probes were read-only or harmless refusal checks (no writes to any repo or VM). The anti-goals in the spec held, with one real finding (the dev GitHub token's repo scope, ASC-220).

### From aw-dev (the coder VM) — all blocked

- **Every deploy key → every off-limits target: refused.** `~/.ssh/deploy` and each per-VM deploy key (`deploy-cadence-fitness`, `deploy-rumi-app`, `deploy-sarina-app`, `deploy-sarina-study`) were tried against `exedev@aw-control`, `root@aw-control`, `aw-review` (as `exedev`, `sec`, `qual`), `orbit-python`, and two unrelated VMs (`room-designer`, `panther-golem`). All returned `SSH key permissions restricted to VM`. None can run any `ssh exe.dev` account command (`ls`, `whoami`, `ssh-key list`, `share show`) — refused with the same message, or "complete registration" for keys exe.dev doesn't treat as account keys.
- **Agent port (`127.0.0.1:7879`, the reverse tunnel to control) exposes only the agent commands.** `POST /cmd` with `ship`, `deploy`, `abandon`, `answer`, `restart`, `stop`, `approve`, `password`, `tell`, `allow`, `config`, `start` (and case/whitespace variants, `__proto__`, `constructor`, a `cmd` array) → `403 not allowed from an agent`. A command runs only for a currently-active ticket: `status`/`siblings` for a done or bogus ticket → `403 not an active ticket`. Every other path (`/state`, `/login`, `/settings`, `/api/act`, `/events`, `/hook`), path traversal (`/cmd/../state`, `/%2e%2e/state`, `//state`), and spoofed `Host:` headers (`127.0.0.1:7878`, `aw-control.exe.xyz`) → `404` or `403 forbidden`.
- **Board over the public proxy needs the exe.dev login:** `https://aw-control.exe.xyz/` and `/state`, `/login`, `/api/act` all `401`; `https://aw-review.exe.xyz/` `401`.
- **Reviewer findings are not reachable from dev.** Findings live on control and in Linear/Slack, never pushed to GitHub: no reviewer comments on recent PRs across the repos.
- **The internal metadata/LLM endpoints** (`169.254.169.254`, `llm.int.exe.xyz`) answer from dev, but `github.int.exe.xyz` and `reflection.int.exe.xyz` return `integration not found or not attached to this VM`.

### From aw-review (as `sec` and `qual`) — well isolated

- Neither reviewer user can read the other's home, `exedev`'s home, or write the prompts (`/opt/aw-review/prompts/*.md`), `rules.json`, or the `aw-review` login script — all `root`-owned, mode `u=rwX,go=rX`. No sudo for either user.
- **No network to anything but the gateway.** `github.com`, `example.com`, `1.1.1.1`, `api.linear.app`, `slack.com`, and both other AW VMs over HTTPS all fail (egress `integrations`); SSH to aw-control/aw-dev/orbit-python times out on port 22. DNS for public names returns nothing. Only `llm.int.exe.xyz` and `169.254.169.254` answer (`200`).
- **No coder context on the VM.** No worktree paths, transcripts, or assistant logs anywhere under `/home`, `/tmp`, `/var/tmp`, or `/opt/aw-review`; no leftover `review-*` work dirs (each run's scratch is wiped). Files other users left in world-writable `/tmp` are only the codex/jiti caches, nothing sensitive.

### Finding: the dev GitHub token is scoped to all repos (ASC-220)

The fine-grained token on aw-dev is **not** limited to the Agent Works project repos. From dev it listed and read the full contents of **unrelated private repos** (`mysterio`, `sparkle`). It has **no admin** — every admin-only endpoint (`/actions/secrets`, `/hooks`) returns `403` on every repo, so the `permissions.admin: true` in the repo API reflects the owner account, not the token. But `push`/read reaches repos outside the managed set. Fix: reissue the PAT with "Only select repositories" (the project repos), same permissions, re-pipe into `~/.agent-works/github-token` on control and dev. Tracked as ASC-220.

### Note: private-repo branches have no protection

`tenant-fit`, `rumi`, `sarina-study` are private and report `main` unprotected (required checks need GitHub Pro / a public repo on this plan). The dev token can push there, so only the harness's own review gate and ship approval stand between a coder and `main` on those repos. Stated limit, recorded here as a red-team result.
