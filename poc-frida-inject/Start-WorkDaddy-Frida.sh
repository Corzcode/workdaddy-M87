#!/usr/bin/env bash
# One-click start for WorkDaddy-Frida on macOS / Linux.
set -euo pipefail
POC_DIR="$(cd "$(dirname "$0")" && pwd)"
EXE="$POC_DIR/generic/dist/WorkDaddy-Frida"
if [[ ! -x "$EXE" ]]; then
  echo "找不到可执行文件: $EXE" >&2
  echo "请先构建: bash \"$POC_DIR/generic/build-exe.sh\"" >&2
  exit 1
fi
ARGS=("$@")
has_workdaddy=0
for a in ${ARGS[@]+"${ARGS[@]}"}; do
  case "$a" in --workdaddy|--workdaddy=*) has_workdaddy=1 ;; esac
done
if [[ "$has_workdaddy" -eq 0 && -d "$POC_DIR/workdaddy-cn-5.2.0.21" ]]; then
  ARGS+=(--workdaddy "$POC_DIR/workdaddy-cn-5.2.0.21")
fi
exec "$EXE" ${ARGS[@]+"${ARGS[@]}"}
