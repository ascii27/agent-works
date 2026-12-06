#!/usr/bin/env bash
# Set up the Agent Works "control" VM (where the daemon and board run). Run on control as exedev. Idempotent.
#   bash control-setup.sh
set -euo pipefail

REPO_URL="${AW_REPO_URL:-https://github.com/ascii27/agent-works}"
AW_DIR="${AW_DIR:-$HOME/agent-works}"
STATE="$HOME/.agent-works"

echo "== packages"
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
for c in node npm git; do
  command -v "$c" >/dev/null 2>&1 || { echo "missing on PATH: $c" >&2; exit 1; }
done
if ! command -v gh >/dev/null 2>&1; then
  sudo mkdir -p -m 755 /etc/apt/keyrings
  curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
    | sudo tee /etc/apt/keyrings/githubcli-archive-keyring.gpg >/dev/null
  sudo chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
    | sudo tee /etc/apt/sources.list.d/github-cli.list >/dev/null
  sudo apt-get update -y
  sudo apt-get install -y gh
fi

echo "== agent-works checkout"
if [ -d "$AW_DIR/.git" ]; then
  git -C "$AW_DIR" pull --ff-only
else
  git clone "$REPO_URL" "$AW_DIR"
fi
(cd "$AW_DIR" && npm ci)

echo "== state directory"
mkdir -p "$STATE"
chmod 700 "$STATE"

echo "== systemd user unit"
mkdir -p "$HOME/.config/systemd/user"
NODE="$(command -v node || true)"
[ -n "$NODE" ] || { echo "node not found on PATH" >&2; exit 1; }
NODE="$(readlink -f "$NODE")"
sed -e "s|@NODEDIR@|$(dirname "$NODE")|g" -e "s|@NODE@|$NODE|g" \
  "$AW_DIR/deploy/vm/agent-works.service" > "$HOME/.config/systemd/user/agent-works.service"
chmod 644 "$HOME/.config/systemd/user/agent-works.service"
sudo loginctl enable-linger "$USER"
systemctl --user daemon-reload
systemctl --user enable agent-works.service

if [ ! -s "$STATE/.env" ] || [ ! -s "$STATE/config.yaml" ]; then
  echo "NOTE: $STATE/.env and $STATE/config.yaml are not in place yet; the service is enabled but not started."
  echo "      Finish docs/cloud-runbook.md steps 3-6, then: systemctl --user start agent-works"
else
  systemctl --user restart agent-works.service
  echo "service restarted"
fi
if [ ! -f "$STATE/runner-token" ]; then
  echo "NOTE: $STATE/runner-token is missing; create it once (docs/cloud-runbook.md step 5) and copy it to dev."
elif [ -n "$(find "$STATE/runner-token" -perm /077 2>/dev/null)" ]; then
  echo "NOTE: $STATE/runner-token has group/other permissions; run: chmod 600 $STATE/runner-token"
fi
echo "control setup done"
