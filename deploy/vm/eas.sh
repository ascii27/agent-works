#!/usr/bin/env bash
# Expo's `eas` for the agents on dev (ASC-200). dev-setup.sh installs this as /usr/local/bin/eas, with @EAS@ and
# @TOKEN@ filled in: the pinned eas-cli it installed, and the Expo robot's token file.
#
# The token goes into EXPO_TOKEN for this one command and its children only, and only for work the harness started:
# a ticket session (HARNESS_TICKET; its deploy stage publishes the branch for Michael to try on his devices) or the
# headless redeploy of the base branch (HARNESS_MODE=main). Not a login shell, not the runner's own environment.
# Every agent on dev runs as the same Linux user and could read the file, and a ticket's branch code runs with the
# token while `eas` bundles it. Michael decided to keep it here (ASC-200, 2026-12-31): it is no riskier than the
# Claude and GitHub tokens dev already holds, and exedev has sudo, so nothing on dev could fence it off. This wrapper
# prevents accidents, not a hostile agent; see docs/cloud-runbook.md (Expo token).
set -euo pipefail

EAS_BIN="@EAS@"
TOKEN_FILE="@TOKEN@"

if [ ! -x "$EAS_BIN" ]; then
  echo "eas: eas-cli is not installed at $EAS_BIN; rerun deploy/vm/dev-setup.sh" >&2
  exit 127
fi

# An EXPO_TOKEN already set (Michael testing by hand) wins over the file.
if [ -z "${EXPO_TOKEN:-}" ]; then
  if [ -z "${HARNESS_TICKET:-}" ] && [ "${HARNESS_MODE:-}" != "main" ]; then
    echo "eas: no Expo token outside Agent Works' sessions and deploys (ASC-200); set EXPO_TOKEN by hand to test. Offline commands still work." >&2
  elif [ -f "$TOKEN_FILE" ]; then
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
    echo "eas: no Expo token at $TOKEN_FILE (docs/cloud-runbook.md, Expo token); running without one" >&2
  fi
fi

exec "$EAS_BIN" "$@"
