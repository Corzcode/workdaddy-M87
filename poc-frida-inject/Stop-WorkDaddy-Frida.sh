#!/usr/bin/env bash
# One-click stop for WorkDaddy-Frida on macOS / Linux.
# Stops this project's WorkDaddy-Frida bridge + fake CDP node proxy and the
# WorkDaddy daemon/watchdog recorded in the platform data dir. WorkBuddy itself
# is left running.
set -u
POC_DIR="$(cd "$(dirname "$0")" && pwd)"
EXE_PATH="$POC_DIR/generic/dist/WorkDaddy-Frida"
RUNTIME_PATH="$POC_DIR/generic/dist/WorkDaddyFridaRuntime"
LOCAL_WD="$POC_DIR/workdaddy-cn-5.2.0.21"

if [[ "$(uname -s)" == "Darwin" ]]; then
  DATA_DIR="${HOME}/Library/Application Support/WorkDaddy"
else
  DATA_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/WorkDaddy"
fi

kill_matching() {
  # usage: kill_matching <pattern1> [pattern2]
  local p1="$1" p2="${2:-}"
  ps -axo pid=,command= 2>/dev/null | awk -v p1="$p1" -v p2="$p2" '
    index($0, p1) > 0 && (p2 == "" || index($0, p2) > 0) { print $1 }
  ' | while read -r pid; do
    [[ "$pid" =~ ^[0-9]+$ ]] || continue
    [[ "$pid" == "$$" ]] && continue
    if kill -0 "$pid" 2>/dev/null; then
      kill -TERM "$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null || true
      echo "[停止] PID=$pid"
    fi
  done
}

echo "停止 WorkDaddy-Frida 桥 ..."
kill_matching "$EXE_PATH"
kill_matching "$RUNTIME_PATH" "proxy-main.mjs"
# Give the Go wrapper a moment to exit before checking the port.
sleep 0.5
kill_matching "$RUNTIME_PATH" "proxy-main.mjs"

echo "停止 WorkDaddy daemon / watchdog ..."
for f in "$DATA_DIR/watchdog.pid" "$DATA_DIR/.daemon.lock"; do
  [[ -f "$f" ]] || continue
  pid="$(sed -n 's/.*"pid"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$f" 2>/dev/null | head -1)"
  if [[ -z "$pid" && "$f" == *.pid ]]; then pid="$(tr -dc '0-9' < "$f" 2>/dev/null)"; fi
  [[ "$pid" =~ ^[0-9]+$ ]] || continue
  cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"
  case "$cmd" in
    *daemon.js*|*watchdog.js*)
      kill -TERM "$pid" 2>/dev/null || true
      echo "[停止] PID=$pid"
      ;;
  esac
done
# Also stop project-local daemons not covered by pid files.
kill_matching "$LOCAL_WD" "daemon.js"
kill_matching "$LOCAL_WD" "watchdog.js"

port_busy=""
if command -v lsof >/dev/null 2>&1; then
  port_busy="$(lsof -nP -iTCP:9222 -sTCP:LISTEN -t 2>/dev/null || true)"
fi
if [[ -n "$port_busy" ]]; then
  echo "[注意] 端口 9222 仍被其它进程监听（不是本项目代理，未处理）"
else
  echo "[完成] 9222 假 CDP 端口已释放"
fi
exit 0
