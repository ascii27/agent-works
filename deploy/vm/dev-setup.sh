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

echo "== auth hygiene (token only; no API key)"
fail=0
if bash -lc '[ -n "${ANTHROPIC_API_KEY:-}" ]'; then
  echo "FAIL: ANTHROPIC_API_KEY is set in login shells; remove it (dev authenticates with CLAUDE_CODE_OAUTH_TOKEN only)" >&2
  fail=1
fi
if [ -f "$HOME/.claude/settings.json" ] && jq -e 'has("apiKeyHelper")' "$HOME/.claude/settings.json" >/dev/null 2>&1; then
  echo "FAIL: apiKeyHelper is set in ~/.claude/settings.json; remove it" >&2
  fail=1
fi
[ "$fail" -eq 0 ] || exit 1

if [ ! -s "$STATE/claude-oauth-token" ]; then
  echo "NOTE: $STATE/claude-oauth-token is missing; copy it from the Mac (see docs/cloud-runbook.md step 5)"
fi
echo "dev setup done"
