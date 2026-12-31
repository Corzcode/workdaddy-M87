#!/usr/bin/env bash
# One-click start for WorkDaddy-Frida on macOS / Linux.
# Default: starts the CDP bridge in the background (detached session), tails the
# log until injection is confirmed (max 120s), then exits. The terminal window
# can be closed afterwards; use Stop-WorkDaddy-Frida.sh to stop the service.
# Pass --foreground to keep the old behavior (closing window stops the bridge).
set -euo pipefail
POC_DIR="$(cd "$(dirname "$0")" && pwd)"
EXE="$POC_DIR/generic/dist/WorkDaddy-Frida"
if [[ ! -x "$EXE" ]]; then
  echo "找不到可执行文件: $EXE" >&2
  echo "请先构建: bash \"$POC_DIR/generic/build-exe.sh\"" >&2
  exit 1
fi

RAW_ARGS=("$@")
MODE="background"
PORT=9222
HAS_WD=0
CLEAN_ARGS=()
i=0
while [[ $i -lt ${#RAW_ARGS[@]} ]]; do
  a="${RAW_ARGS[$i]}"
  case "$a" in
    --workdaddy|--workdaddy=*) HAS_WD=1 ;;
    --foreground|--inject-only) MODE="foreground" ;;
    --background|-d) ;;
    --port)
      if [[ $((i + 1)) -lt ${#RAW_ARGS[@]} ]]; then PORT="${RAW_ARGS[$((i + 1))]}"; fi
      CLEAN_ARGS+=("$a")
      if [[ $((i + 1)) -lt ${#RAW_ARGS[@]} ]]; then CLEAN_ARGS+=("${RAW_ARGS[$((i + 1))]}"); i=$((i + 1)); fi
      i=$((i + 1)); continue ;;
    --port=*) PORT="${a#--port=}" ;;
  esac
  CLEAN_ARGS+=("$a")
  i=$((i + 1))
done
if [[ "$HAS_WD" -eq 0 && -d "$POC_DIR/workdaddy-cn-5.2.0.21" ]]; then
  CLEAN_ARGS+=(--workdaddy "$POC_DIR/workdaddy-cn-5.2.0.21")
fi

if [[ "$MODE" == "background" ]]; then
  if command -v curl >/dev/null 2>&1; then
    if curl -fsS --noproxy '*' -m 2 "http://127.0.0.1:${PORT}/json/list" >/dev/null 2>&1; then
      echo "[提示] 检测到 127.0.0.1:${PORT} 上的后台 CDP 桥已在运行，无需重复启动。"
      echo "如需重启：先运行 Stop-WorkDaddy-Frida.sh，再运行本脚本。"
      exit 0
    fi
  fi
  if [[ "$(uname -s)" == "Darwin" ]]; then
    DATA_DIR="${HOME}/Library/Application Support/WorkDaddy"
  else
    DATA_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/WorkDaddy"
  fi
  LOG_FILE="${WORKDADDY_FRIDA_LOG:-$DATA_DIR/workdaddy-frida.log}"
  mkdir -p "$(dirname "$LOG_FILE")" 2>/dev/null || true
  START_POS=0
  [[ -f "$LOG_FILE" ]] && START_POS="$(wc -c < "$LOG_FILE" | tr -d ' ')"

  echo "[启动] 正在转入后台运行 WorkDaddy-Frida ..."
  "$EXE" ${CLEAN_ARGS[@]+"${CLEAN_ARGS[@]}"} --background
  echo "日志: $LOG_FILE"

  SECONDS=0
  SEEN=""
  SUCCESS=0
  while [[ "$SECONDS" -lt 120 ]]; do
    sleep 0.5
    if [[ -f "$LOG_FILE" ]]; then
      CUR_SIZE="$(wc -c < "$LOG_FILE" 2>/dev/null | tr -d ' ' || echo 0)"
      if [[ -n "$CUR_SIZE" && "$CUR_SIZE" -gt "$START_POS" ]]; then
        CHUNK="$(dd if="$LOG_FILE" bs=1 skip="$START_POS" count=$((CUR_SIZE - START_POS)) 2>/dev/null || true)"
        START_POS="$CUR_SIZE"
        if [[ -n "$CHUNK" ]]; then
          printf '%s\n' "$CHUNK"
          SEEN="$SEEN$CHUNK"
          case "$SEEN" in
            *面板注入确认完成*|*注入结果确认*|*"inject ms="*) SUCCESS=1; break ;;
          esac
        fi
      fi
    fi
  done
  echo
  if [[ "$SUCCESS" -eq 1 ]]; then
    echo "✅ 注入成功，服务已在后台运行；现在可以关闭本窗口（不会停止服务）。"
  else
    echo "[提示] 服务已在后台运行，120 秒内尚未看到注入确认日志；可关闭本窗口，稍后查看日志: $LOG_FILE"
  fi
  echo "需要停止时运行 Stop-WorkDaddy-Frida.sh（或 Stop-WorkDaddy-Frida.command）。"
  exit 0
fi

# Foreground debug mode
echo "[启动] 前台运行（关闭此窗口会停止服务）: $EXE"
exec "$EXE" ${CLEAN_ARGS[@]+"${CLEAN_ARGS[@]}"}
