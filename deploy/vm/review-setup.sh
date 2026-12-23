#!/usr/bin/env bash
# Set up the "aw-review" VM, where the two reviewers run. Run on it as exedev, from a copy of this repo's
# deploy/ folder (docs/cloud-runbook.md, "Review VM"). Idempotent; re-run monthly to refresh the vulnerability
# databases. Needs the internet, which the VM normally doesn't have: open its egress first, close it after.
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/../review" && pwd)"
cd / # sec and qual can't enter exedev's home, and `find` run as them must be able to return to where it started
ROOT=/opt/aw-review
SHELL_PATH=/usr/local/bin/aw-review
GITLEAKS=8.30.1
GITLEAKS_SHA=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
OSV=2.8.0
OSV_SHA=8ef2f8645e489d8801cfa658c6e7baca2a51e8972170a09e80bedd4ccb768494
SEMGREP=1.190.0
RULES=bcee624f7732fd29d7fea9a3256a4aa9d3a9bbe3

for f in aw-review.py merge-rules.py schema.json gitleaks.toml osv.toml prompts/sec.md prompts/qual.md; do
  [ -f "$SRC/$f" ] || { echo "FAIL: $SRC/$f is missing" >&2; exit 1; }
done
command -v codex >/dev/null || { echo "FAIL: codex is not installed (the exeuntu image has it)" >&2; exit 1; }

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
get() { curl -fsSL --retry 3 -o "$2" "$1"; }

echo "== downloads (in parallel)"
pids=()
get "https://github.com/gitleaks/gitleaks/releases/download/v$GITLEAKS/gitleaks_${GITLEAKS}_linux_x64.tar.gz" "$tmp/gitleaks.tgz" & pids+=($!)
get "https://github.com/google/osv-scanner/releases/download/v$OSV/osv-scanner_linux_amd64" "$tmp/osv-scanner" & pids+=($!)
for eco in npm PyPI Go; do
  get "https://osv-vulnerabilities.storage.googleapis.com/$eco/all.zip" "$tmp/$eco.zip" & pids+=($!)
done
(git init -q "$tmp/rules" && cd "$tmp/rules" && git fetch -q --depth 1 https://github.com/semgrep/semgrep-rules "$RULES" && git checkout -q FETCH_HEAD) & pids+=($!)
for p in "${pids[@]}"; do wait "$p" || { echo "FAIL: a download failed. Is the VM's egress open?" >&2; exit 1; }; done
echo "$GITLEAKS_SHA  $tmp/gitleaks.tgz" | sha256sum -c --quiet
echo "$OSV_SHA  $tmp/osv-scanner" | sha256sum -c --quiet
[ "$(git -C "$tmp/rules" rev-parse HEAD)" = "$RULES" ]
for eco in npm PyPI Go; do python3 -I -m zipfile -t "$tmp/$eco.zip" >/dev/null; done

echo "== scanners"
tar -xzf "$tmp/gitleaks.tgz" -C "$tmp" gitleaks
sudo install -o root -g root -m 755 "$tmp/gitleaks" "$tmp/osv-scanner" /usr/local/bin/
if [ "$(semgrep --version 2>/dev/null || true)" != "$SEMGREP" ]; then
  command -v pipx >/dev/null || { sudo apt-get update -y && sudo apt-get install -y pipx; }
  sudo PIPX_HOME=/opt/pipx PIPX_BIN_DIR=/usr/local/bin pipx install --force "semgrep==$SEMGREP"
fi

echo "== $ROOT"
# Built beside the live copy and swapped in, so a review that starts meanwhile never sees half of it.
new="$ROOT.new"
sudo rm -rf "$new"
/opt/pipx/venvs/semgrep/bin/python -I "$SRC/merge-rules.py" "$tmp/rules" "$tmp/rules.json" javascript typescript python go html dockerfile generic yaml bash
sudo mkdir -p "$new/osv/osv-scalibr"
sudo cp "$tmp/rules.json" "$new/"
for eco in npm PyPI Go; do sudo install -D -m 644 "$tmp/$eco.zip" "$new/osv/osv-scalibr/$eco/all.zip"; done
sudo cp -R "$SRC/prompts" "$SRC/schema.json" "$SRC/gitleaks.toml" "$SRC/osv.toml" "$new/"
printf '{"gitleaks":"%s","osv-scanner":"%s","semgrep":"%s","semgrep-rules":"%s","codex":"%s","vulnerabilities":"%s"}\n' \
  "$GITLEAKS" "$OSV" "$SEMGREP" "${RULES:0:12}" "$(codex --version | awk '{print $NF}')" "$(date -u +%F)" | sudo tee "$new/versions.json" >/dev/null
sudo chown -R root:root "$new"
sudo chmod -R u=rwX,go=rX "$new"
sudo rm -rf "$ROOT.old"
[ ! -e "$ROOT" ] || sudo mv "$ROOT" "$ROOT.old"
sudo mv "$new" "$ROOT"
sudo rm -rf "$ROOT.old"
sudo install -o root -g root -m 755 "$SRC/aw-review.py" "$SHELL_PATH"

echo "== users"
for u in sec qual; do
  id "$u" >/dev/null 2>&1 || sudo useradd -m "$u"
  sudo usermod -s "$SHELL_PATH" -L "$u" # the review script is the login shell: a key can start a review and nothing else
  sudo chmod 700 "/home/$u"
done

echo "== checks"
fail=0
for u in sec qual; do
  if sudo -u "$u" sudo -n true 2>/dev/null; then echo "FAIL: $u has sudo" >&2; fail=1; fi
  bad="$(sudo -u "$u" find "$ROOT" "$SHELL_PATH" -writable -print -quit)"
  [ -z "$bad" ] || { echo "FAIL: $u can write $bad" >&2; fail=1; }
  [ "$(getent passwd "$u" | cut -d: -f7)" = "$SHELL_PATH" ] || { echo "FAIL: $u's login shell isn't $SHELL_PATH" >&2; fail=1; }
  # The script itself must run as this user, and refuse a request it can't read.
  out="$(echo '{}' | sudo -u "$u" "$SHELL_PATH" 2>&1 || true)"
  [[ "$out" == *"bad request header"* ]] || { echo "FAIL: the review script doesn't run as $u: $out" >&2; fail=1; }
done
# The merged rules must load for a reviewer, and fire.
hits="$(sudo -u sec bash -c 'export HOME="$(mktemp -d)" && trap "rm -rf \"$HOME\"" EXIT && mkdir "$HOME/s" && cd "$HOME/s" && printf "import subprocess\nsubprocess.call(input(), shell=True)\n" > a.py &&
  semgrep scan --metrics=off --disable-version-check --json --config /opt/aw-review/rules.json . 2>/dev/null | jq ".results | length"' || true)"
[ "${hits:-0}" -gt 0 ] || { echo "FAIL: semgrep finds nothing in a file with a known problem" >&2; fail=1; }
jq . "$ROOT/versions.json"
[ "$fail" -eq 0 ] || exit 1
echo "Done. Close the VM's egress again, from the Mac: ssh exe.dev egress aw-review integrations"
