#!/usr/bin/env bash
# Set up the Agent Works "dev" VM (where the coding agents run). Run on dev as exedev. Idempotent.
#   GIT_NAME="..." GIT_EMAIL="..." bash dev-setup.sh
set -euo pipefail

REPO_URL="${AW_REPO_URL:-https://github.com/ascii27/agent-works}"
AW_DIR="${AW_DIR:-$HOME/agent-works}"
STATE="$HOME/.agent-works"
WORKTREE_ROOT="${AW_WORKTREE_ROOT:-$STATE/worktrees}"
: "${GIT_NAME:?set GIT_NAME for the git identity}"
: "${GIT_EMAIL:?set GIT_EMAIL for the git identity}"

# Checked before anything is changed. Prints only the names of what is wrong, never values.
echo "== auth hygiene (token only; no API key, auth token, base URL or key helper)"
fail=0
ANTHROPIC_VARS="ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL"
# Marked lines only: a login shell may print its own chatter.
set_vars="$(bash -lc 'for v in '"$ANTHROPIC_VARS"'; do [ -n "${!v:-}" ] && echo "AW-SET:$v"; done; true' 2>/dev/null | sed -n 's/^AW-SET://p' || true)"
for v in $set_vars; do
  echo "FAIL: $v is set in login shells; remove it (dev authenticates with CLAUDE_CODE_OAUTH_TOKEN only)" >&2
  fail=1
done
for f in "$HOME/.claude/settings.json" "$HOME/.claude/settings.local.json"; do
  [ -f "$f" ] || continue
  if command -v jq >/dev/null 2>&1; then
    if ! jq -e 'type == "object"' "$f" >/dev/null 2>&1; then
      echo "FAIL: $f is not a JSON object; fix it so it can be checked" >&2
      fail=1
      continue
    fi
    helper="$(jq -r 'has("apiKeyHelper")' "$f")"
    envs="$(jq -r '(.env // {}) | keys[] | select(startswith("ANTHROPIC_"))' "$f")"
  else
    helper="$(grep -qE '"apiKeyHelper"[[:space:]]*:' "$f" && echo true || echo false)"
    envs="$(grep -oE '"ANTHROPIC_[A-Z0-9_]+"[[:space:]]*:' "$f" | grep -oE 'ANTHROPIC_[A-Z0-9_]+' || true)"
  fi
  if [ "$helper" != "false" ]; then
    echo "FAIL: apiKeyHelper is set in $f; remove it" >&2
    fail=1
  fi
  for v in $envs; do
    echo "FAIL: $f sets $v in its env block; remove it" >&2
    fail=1
  done
done
[ "$fail" -eq 0 ] || exit 1

echo "== packages"
need=()
for p in jq git; do command -v "$p" >/dev/null 2>&1 || need+=("$p"); done
if [ "${#need[@]}" -gt 0 ]; then
  sudo apt-get update -y
  sudo apt-get install -y "${need[@]}"
fi
if ! command -v node >/dev/null 2>&1 || [ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -lt 24 ]; then
  # The exeuntu image has no node. NodeSource's apt repo, signed keyring (not a piped install script).
  sudo mkdir -p -m 755 /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | sudo gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  sudo chmod go+r /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_24.x nodistro main" \
    | sudo tee /etc/apt/sources.list.d/nodesource.list >/dev/null
  sudo apt-get update -y
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y nodejs
fi
for c in claude node npm; do
  command -v "$c" >/dev/null 2>&1 || { echo "missing on PATH: $c" >&2; exit 1; }
done

echo "== sshd keepalive (drop a dead control connection, and with it a stale agent-port forward)"
if [ "$(systemctl is-enabled ssh 2>/dev/null || true)" = masked ] || ! command -v sshd >/dev/null 2>&1; then
  # exe.dev VMs: SSH is served by exe.dev's own guest daemon, not OpenSSH, so there is nothing to configure.
  echo "skipped: no OpenSSH server on this VM"
else
  SSHD_DROPIN=/etc/ssh/sshd_config.d/agent-works.conf
  want="$(printf '# Agent Works: notice a gone client within ~45 s so the reverse tunnel can re-bind the agent port.\nClientAliveInterval 15\nClientAliveCountMax 3\n')"
  if [ "$(sudo cat "$SSHD_DROPIN" 2>/dev/null || true)" != "$want" ]; then
    printf '%s\n' "$want" | sudo tee "$SSHD_DROPIN" >/dev/null
    sudo chmod 644 "$SSHD_DROPIN"
    sudo sshd -t
    sudo systemctl reload ssh 2>/dev/null || sudo systemctl reload sshd
    echo "installed $SSHD_DROPIN and reloaded sshd"
  fi
  grep -qE '^[[:space:]]*Include[[:space:]]+/etc/ssh/sshd_config\.d/\*\.conf' /etc/ssh/sshd_config \
    || echo "WARN: /etc/ssh/sshd_config does not Include sshd_config.d/*.conf; add ClientAliveInterval 15 / ClientAliveCountMax 3 there" >&2
fi

echo "== agent-works checkout"
if [ -d "$AW_DIR/.git" ]; then
  git -C "$AW_DIR" pull --ff-only
else
  git clone "$REPO_URL" "$AW_DIR"
fi
(cd "$AW_DIR" && npm ci)

echo "== harness command (agents run \`harness ready\`, \`harness deployed …\`; their PATH is fixed)"
sudo ln -sfn "$AW_DIR/bin/harness.mjs" /usr/local/bin/harness

echo "== state directories"
mkdir -p "$STATE"/{sessions,worktrees,secrets}
chmod 700 "$STATE" "$STATE/secrets"
mkdir -p "$WORKTREE_ROOT"

echo "== browser checks (Playwright + headless Chromium, shared by every agent; the brief points agents here)"
PW="$STATE/tools/playwright"
mkdir -p "$PW"
[ -f "$PW/package.json" ] || (cd "$PW" && npm init -y >/dev/null)
(cd "$PW" && npm install --silent --no-fund --no-audit playwright@1 && npx playwright install --with-deps chromium)

echo "== Expo eas-cli, pinned, behind the /usr/local/bin/eas wrapper (agents publish over-the-air updates; ASC-200)"
# Bump on purpose, after checking the changelog: a new CLI can change what a fingerprint covers.
EAS_VERSION="${AW_EAS_VERSION:-28.5.0}"
EAS_DIR="$STATE/tools/eas"
mkdir -p "$EAS_DIR"
[ -f "$EAS_DIR/package.json" ] || (cd "$EAS_DIR" && npm init -y >/dev/null)
if [ "$(cd "$EAS_DIR" && node -p 'require("eas-cli/package.json").version' 2>/dev/null || true)" != "$EAS_VERSION" ]; then
  (cd "$EAS_DIR" && npm install --silent --no-fund --no-audit --save-exact "eas-cli@$EAS_VERSION")
fi
sed -e "s|@EAS@|$EAS_DIR/node_modules/.bin/eas|g" -e "s|@TOKEN@|$STATE/secrets/expo-token|g" "$AW_DIR/deploy/vm/eas.sh" \
  | sudo tee /usr/local/bin/eas >/dev/null
sudo chmod 755 /usr/local/bin/eas
if [ ! -s "$STATE/secrets/expo-token" ]; then
  echo "NOTE: $STATE/secrets/expo-token is missing; agents can't publish Expo updates until it is in place (docs/cloud-runbook.md, Expo token)"
elif [ -n "$(find "$STATE/secrets/expo-token" -perm /077 2>/dev/null)" ]; then
  chmod 600 "$STATE/secrets/expo-token"
  echo "fixed: $STATE/secrets/expo-token is now mode 0600"
fi

echo "== claude onboarding (for resuming a session by hand; agent sessions run through the Agent SDK)"
CJ="$HOME/.claude.json"
[ -s "$CJ" ] || echo '{}' > "$CJ"
tmp="$(mktemp)"
jq '.hasCompletedOnboarding = true | .theme = "dark"' "$CJ" > "$tmp"
chmod 600 "$tmp"
mv "$tmp" "$CJ"

echo "== git identity"
git config --global user.name "$GIT_NAME"
git config --global user.email "$GIT_EMAIL"

echo "== runner service (systemd user unit)"
# Control's config (dev.runnerPort) is the source of truth for the port; keep AW_RUNNER_PORT equal to it.
RUNNER_PORT="${AW_RUNNER_PORT:-7880}"
case "$RUNNER_PORT" in ''|*[!0-9]*) echo "AW_RUNNER_PORT must be a port number" >&2; exit 1;; esac
mkdir -p "$HOME/.config/systemd/user"
NODE="$(readlink -f "$(command -v node)")"
sed -e "s|@NODEDIR@|$(dirname "$NODE")|g" -e "s|@NODE@|$NODE|g" -e "s|@PORT@|$RUNNER_PORT|g" \
  "$AW_DIR/deploy/vm/agent-works-runner.service" > "$HOME/.config/systemd/user/agent-works-runner.service"
chmod 644 "$HOME/.config/systemd/user/agent-works-runner.service"
sudo loginctl enable-linger "$USER"
systemctl --user daemon-reload
systemctl --user enable agent-works-runner.service
if [ ! -f "$STATE/runner-token" ] || [ -n "$(find "$STATE/runner-token" -perm /077 2>/dev/null)" ]; then
  echo "NOTE: $STATE/runner-token is missing or not mode 0600; the runner will not start until it is in place (docs/cloud-runbook.md step 5)."
  echo "      Then: systemctl --user restart agent-works-runner"
else
  systemctl --user restart agent-works-runner.service
  echo "runner restarted on 127.0.0.1:$RUNNER_PORT"
fi

if [ ! -s "$STATE/claude-oauth-token" ]; then
  echo "NOTE: $STATE/claude-oauth-token is missing; copy it from the Mac (see docs/cloud-runbook.md step 5)"
fi
echo "dev setup done"
