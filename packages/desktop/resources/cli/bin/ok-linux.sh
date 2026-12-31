#!/usr/bin/env bash

SOURCE="${BASH_SOURCE[0]}"
while [ -h "$SOURCE" ]; do
  DIR=$(dirname "$SOURCE")
  SOURCE=$(readlink "$SOURCE")
  [[ $SOURCE != /* ]] && SOURCE=$DIR/$SOURCE
done
BIN_DIR="$( cd -P "$( dirname "$SOURCE" )" >/dev/null 2>&1 && pwd )"

ROOT_DIR="$(cd -P "$BIN_DIR/../../.." >/dev/null 2>&1 && pwd)"
ELECTRON=""
for NAME in openknowledge openknowledge-beta openknowledge-cloud; do
  if [ -x "$ROOT_DIR/$NAME" ]; then
    ELECTRON="$ROOT_DIR/$NAME"
    break
  fi
done
CLI="$BIN_DIR/../dist/cli.mjs"

if [ ! -f "$CLI" ] || [ ! -x "$ELECTRON" ]; then
  echo "OpenKnowledge is being updated or was removed. Try again in a minute. If that does not help, reinstall the OpenKnowledge package." >&2
  echo '{"error":"ok-bundle-missing","hint":"OpenKnowledge is being updated or was removed. Wait a minute and try again. If it is still missing then, ask the user to reinstall it."}' >&2
  exit 69
fi

export OK_NODE_OPTIONS="$NODE_OPTIONS"
unset NODE_OPTIONS

ELECTRON_RUN_AS_NODE=1 "$ELECTRON" "$CLI" "$@"
exit $?
