#!/usr/bin/env bash
# Expo's `eas` for the agents on dev (ASC-200). dev-setup.sh installs this as /usr/local/bin/eas, with @EAS@ and
# @TOKEN@ filled in: the pinned eas-cli it installed, and the Expo robot's token file.
#
# The token goes into EXPO_TOKEN for this one command and its children only, and only in the post-merge deploy of
# the base branch (the harness runs it with HARNESS_MODE=main): that checkout is merged code Michael has shipped.
# A ticket session runs its branch's code (app config, plugins, bundling), and `eas` hands that code its
# environment, so a ticket never gets the token; its checks run offline (`npx expo-updates fingerprint:generate`).
# Every agent on dev runs as the same Linux user and could read the file anyway: this prevents accidents and keeps
# branch code from being handed the token, not a hostile agent.
set -euo pipefail

EAS_BIN="@EAS@"
TOKEN_FILE="@TOKEN@"

if [ ! -x "$EAS_BIN" ]; then
  echo "eas: eas-cli is not installed at $EAS_BIN; rerun deploy/vm/dev-setup.sh" >&2
  exit 127
fi

# An EXPO_TOKEN already set (Michael testing by hand) wins over the file.
if [ -z "${EXPO_TOKEN:-}" ]; then
  if [ "${HARNESS_MODE:-}" != "main" ]; then
    echo "eas: no Expo token here: only the post-merge deploy of the base branch publishes (ASC-200). Offline commands still work." >&2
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
