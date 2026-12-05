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
for p in tmux jq git; do command -v "$p" >/dev/null 2>&1 || need+=("$p"); done
if [ "${#need[@]}" -gt 0 ]; then
  sudo apt-get update -y
  sudo apt-get install -y "${need[@]}"
fi
for c in claude node npm; do
  command -v "$c" >/dev/null 2>&1 || { echo "missing on PATH: $c" >&2; exit 1; }
done

echo "== sshd keepalive (drop a dead control connection, and with it a stale agent-port forward)"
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

echo "== agent-works checkout"
if [ -d "$AW_DIR/.git" ]; then
  git -C "$AW_DIR" pull --ff-only
else
  git clone "$REPO_URL" "$AW_DIR"
fi
(cd "$AW_DIR" && npm ci)

echo "== state directories"
mkdir -p "$STATE"/{sessions,spool,worktrees,secrets}
chmod 700 "$STATE" "$STATE/secrets"
mkdir -p "$WORKTREE_ROOT"

echo "== claude onboarding and folder trust"
CJ="$HOME/.claude.json"
[ -s "$CJ" ] || echo '{}' > "$CJ"
tmp="$(mktemp)"
jq --arg root "$WORKTREE_ROOT" '
  .hasCompletedOnboarding = true
  | .theme = "dark"
  | .projects = (.projects // {})
  | .projects[$root] = ((.projects[$root] // {}) + {hasTrustDialogAccepted: true})
' "$CJ" > "$tmp"
chmod 600 "$tmp"
mv "$tmp" "$CJ"

echo "== git identity"
git config --global user.name "$GIT_NAME"
git config --global user.email "$GIT_EMAIL"

if [ ! -s "$STATE/claude-oauth-token" ]; then
  echo "NOTE: $STATE/claude-oauth-token is missing; copy it from the Mac (see docs/cloud-runbook.md step 5)"
fi
echo "dev setup done"
