#!/bin/sh
set -eu

if ! command -v node >/dev/null 2>&1 || ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) < 24 ? 1 : 0)'; then
  echo "Error: Node.js 24 or newer is required" >&2
  exit 1
fi

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
entry="$script_dir/uninstall.mjs"
if [ -f "$entry" ]; then
  exec node "$entry" "$@"
fi

# When streamed to sh, there is no sibling script to run.
temp_root=$(CDPATH= cd -- "${TMPDIR:-/tmp}" && pwd -P)
stage=$(mktemp -d "$temp_root/agent-evolver.XXXXXXXX")
cleanup() {
  case "$stage" in
    "$temp_root"/agent-evolver.*) rm -rf -- "$stage" ;;
  esac
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
git clone --depth 1 -- https://github.com/mshuyan-paseo/agent-evolver.git "$stage" >&2
AGENT_EVOLVER_BOOTSTRAP="$stage" node "$stage/scripts/uninstall.mjs" "$@"
