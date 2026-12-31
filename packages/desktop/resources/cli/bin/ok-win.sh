#!/bin/sh
set -eu

root=$(CDPATH= cd -P "$(dirname "$0")/../../.." && pwd -P)
command=${0##*/}
case "$command" in
  openknowledge-beta) product='OpenKnowledge Beta' ;;
  openknowledge-cloud) product='OpenKnowledge Cloud' ;;
  openknowledge-oss) product='OpenKnowledge-OSS' ;;
  openknowledge-internal-*) product="OpenKnowledge Internal ${command#openknowledge-internal-}" ;;
  *) product=OpenKnowledge ;;
esac
exe="$root/$product.exe"
cli="$root/resources/cli/dist/cli.mjs"

if [ ! -f "$exe" ] || [ ! -f "$cli" ]; then
  if [ "$command" = openknowledge-oss ]; then
    echo 'The OpenKnowledge-OSS installation is incomplete. Rebuild it from source.' >&2
    echo '{"error":"ok-bundle-missing","hint":"The OpenKnowledge-OSS installation is incomplete. Rebuild it from source."}' >&2
  else
    echo 'OpenKnowledge is being updated or was removed. Try again in a minute. If that does not help, reinstall it from the OpenKnowledge installer.' >&2
    echo '{"error":"ok-bundle-missing","hint":"OpenKnowledge is being updated or was removed. Wait a minute and try again. If it is still missing then, ask the user to reinstall it."}' >&2
  fi
  exit 69
fi

export OK_NODE_OPTIONS="${NODE_OPTIONS-}"
export NODE_OPTIONS=''
export ELECTRON_RUN_AS_NODE=1
if command -v cygpath >/dev/null 2>&1; then
  convert=cygpath
  export OK_MSYS2_ARG_CONV_EXCL="saved${MSYS2_ARG_CONV_EXCL+=$MSYS2_ARG_CONV_EXCL}"
  export OK_MSYS2_ENV_CONV_EXCL="saved${MSYS2_ENV_CONV_EXCL+=$MSYS2_ENV_CONV_EXCL}"
  if [ "${MSYS2_ENV_CONV_EXCL-}" != "*" ]; then
    export MSYS2_ENV_CONV_EXCL="OK_NODE_OPTIONS;OK_MSYS2_${MSYS2_ENV_CONV_EXCL:+;$MSYS2_ENV_CONV_EXCL}"
  fi
  export MSYS2_ARG_CONV_EXCL='*'
else
  if ! cwd=$(pwd -P) || ! mapped=$(wslpath -w "$cwd") || [ -z "$mapped" ]; then
    echo 'Windows cannot use the current folder. Change to a folder on a Windows drive and try again.' >&2
    exit 1
  fi
  convert=wslpath
  shared=ELECTRON_RUN_AS_NODE/w:OK_NODE_OPTIONS/w:NODE_OPTIONS/w
  for group in \
    'OK_BRAIN OK_BRAIN_ID OK_PROJECT OK_PROJECT_ID' \
    'OK_CLOUD_ORIGIN' \
    'OPENKNOWLEDGE_HOSTED_AGENT' \
    'OPENKNOWLEDGE_DESKTOP_TERMINAL' \
    'OK_AGENT_NAME OK_CONNECTION_ID
     CODEX_THREAD_ID CURSOR_CONVERSATION_ID CLAUDECODE CLAUDE_CODE_SESSION_ID
     COPILOT_AGENT_SESSION_ID PI_SESSION_ID OPENCODE_SESSION_ID
     GEMINI_CLI CURSOR_AGENT ANTIGRAVITY_AGENT OPENCODE OPENCLAW_SHELL AI_AGENT' \
    'OPENKNOWLEDGE_LOG_LEVEL LOG_LEVEL' \
    'OK_CONSOLE_LEVEL' \
    'OK_FORCE_BROWSER OK_FORCE_DESKTOP'; do
    names='' chosen=''
    for name in $group; do
      names="$names:$name/w"
      eval "chosen=\$chosen\${$name+x}"
    done
    [ -z "$chosen" ] || shared="$shared$names"
  done
  export WSLENV="$shared${WSLENV:+:$WSLENV}"
fi

for arg do
  case "$arg" in
    exec) break ;;
    -*=*) arg=${arg#*=} ;;
  esac
  case "$arg" in
    //*) continue ;;
    /*)
      first=${arg#/}
      if [ -e "/${first%%/*}" ]; then
        echo 'For a file or folder, use a relative path or a quoted Windows path.' >&2
        echo 'For text, pass JSON with --args. Without --args, start the text with a word.' >&2
        exit 64
      fi ;;
  esac
done

if ! entry=$("$convert" -m "$cli") || [ -z "$entry" ]; then
  echo 'Could not convert the OpenKnowledge command path to a Windows path.' >&2
  exit 1
fi
exec "$exe" "$entry" "$@"
