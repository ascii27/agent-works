#!/usr/bin/env bash
# Expo's `eas` for the agents on dev (ASC-200). dev-setup.sh installs this as /usr/local/bin/eas, with @EAS@ and
# @TOKEN@ filled in: the pinned eas-cli it installed, and the Expo robot's token file.
#
# The token goes into EXPO_TOKEN for this one command and its children only, never a login shell or the runner's
# environment, so ticket sessions and the headless post-merge deploy get it the same way. Every agent on dev runs as
# the same Linux user and could read the file anyway: this prevents accidents, not a hostile agent.
set -euo pipefail

EAS_BIN="@EAS@"
TOKEN_FILE="@TOKEN@"

if [ ! -x "$EAS_BIN" ]; then
  echo "eas: eas-cli is not installed at $EAS_BIN; rerun deploy/vm/dev-setup.sh" >&2
  exit 127
fi

# An EXPO_TOKEN already set (someone testing by hand) wins over the file.
if [ -z "${EXPO_TOKEN:-}" ]; then
  if [ -f "$TOKEN_FILE" ]; then
    if [ -n "$(find "$TOKEN_FILE" -perm /077 2>/dev/null)" ] || [ ! -O "$TOKEN_FILE" ]; then
      echo "eas: $TOKEN_FILE must be yours and mode 0600 (chmod 600 it); not using it" >&2
      exit 1
    fi
    token="$(tr -d '[:space:]' < "$TOKEN_FILE")"
    if [ -n "$token" ]; then
      export EXPO_TOKEN="$token"
    fi
    unset token
  else
    # Offline commands (fingerprint:generate, --help) still work; anything that needs Expo says it isn't logged in.
    echo "eas: no Expo token at $TOKEN_FILE (docs/cloud-runbook.md, Expo token); running without one" >&2
  fi
fi

exec "$EAS_BIN" "$@"
