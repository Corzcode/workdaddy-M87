#!/usr/bin/env bash
# WorkDaddy Linux 自动更新辅助脚本。
# 这个脚本必须是独立进程：daemon 启动它后会退出，由它负责用系统授权安装已
# 校验的 .deb、停旧服务，再启动新版 daemon；授权取消时旧 daemon 保持运行。
#
# 用法（由 daemon 调用，参数顺序固定）:
#   bash apply-update-linux.sh <deb> <profile> <data_dir> <ui_port> <log> <attempt_id> <scripts_dir>
set -uo pipefail

DEB="${1:?缺少 deb 路径}"
PROFILE="${2:-workbuddy-cn}"
DATA_DIR="${3:-$HOME/.config/WorkDaddy}"
UI_PORT="${4:-47832}"
LOG="${5:-$DATA_DIR/update/apply.log}"
ATTEMPT_ID="${6:-unknown}"
SCRIPTS_DIR="${7:-$(cd "$(dirname "$0")" && pwd)}"

mkdir -p "$(dirname "$LOG")"
exec >>"$LOG" 2>&1

timestamp() { date -u '+%FT%TZ'; }
log() { printf '[apply-linux] %s %s\n' "$(timestamp)" "$*"; }
fail() {
  local code="${2:-1}"
  log "FAILED code=$code message=$1"
  exit "$code"
}

log "start attempt=$ATTEMPT_ID deb=$DEB profile=$PROFILE data=$DATA_DIR port=$UI_PORT scripts=$SCRIPTS_DIR"
[ -f "$DEB" ] || fail "安装包不存在: $DEB" 10
command -v dpkg >/dev/null 2>&1 || fail "缺少 dpkg，无法安装 .deb" 11
DPKG_BIN="$(command -v dpkg)"

NODE="$SCRIPTS_DIR/runtime/node/node"
if [ ! -x "$NODE" ]; then
  NODE="$(command -v node 2>/dev/null || true)"
fi
log "node=$NODE"

stop_daemon() {
  local lock="$DATA_DIR/.daemon.lock" pid=""
  [ -f "$lock" ] || return 0
  if [ -n "$NODE" ] && [ -x "$NODE" ]; then
    pid="$("$NODE" -e "try{const j=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));process.stdout.write(String(j.pid||''));}catch(_){}" "$lock" 2>/dev/null)"
  fi
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 0
  kill -0 "$pid" 2>/dev/null || return 0
  log "停止旧 daemon pid=$pid"
  kill -TERM "$pid" 2>/dev/null || true
  for _ in $(seq 1 20); do
    kill -0 "$pid" 2>/dev/null || return 0
    sleep 0.5
  done
  log "旧 daemon 10 秒内未退出，发送 KILL"
  kill -KILL "$pid" 2>/dev/null || true
  sleep 1
}

# 安装权限：桌面会话优先用 pkexec（PolicyKit 图形授权），无交互环境再试
# 免密 sudo。必须先在旧 daemon 仍在运行时完成安装：用户在授权窗口点「取消」
# 时 daemon 不能先被杀掉，否则面板会失去连接且无法自动恢复。dpkg 替换文件
# 不会影响已加载的旧进程，安装成功后再停旧服务、起新服务。
install_deb() {
  if command -v pkexec >/dev/null 2>&1; then
    log "通过 pkexec 安装: $DPKG_BIN -i $DEB"
    if pkexec "$DPKG_BIN" -i "$DEB"; then return 0; fi
    log "pkexec 安装失败"
  fi
  if command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
    log "通过免密 sudo 安装: $DPKG_BIN -i $DEB"
    if sudo -n "$DPKG_BIN" -i "$DEB"; then return 0; fi
    log "sudo 安装失败"
  fi
  return 1
}

# 安装前先备份当前安装目录（运行时除外）：新版启动失败时用它恢复旧文件。
# 只备份脚本与资源，node 运行时通常不随小版本变化，避免每次更新复制上百 MB。
INSTALL_DIR="$(cd "$SCRIPTS_DIR/.." 2>/dev/null && pwd || true)"
ROLLBACK_TAR="$DATA_DIR/update/rollback-${ATTEMPT_ID}.tar.gz"
ROLLBACK_READY=0
backup_current_install() {
  [ -n "$INSTALL_DIR" ] || return 1
  command -v tar >/dev/null 2>&1 || return 1
  mkdir -p "$(dirname "$ROLLBACK_TAR")"
  if tar -C "$INSTALL_DIR" --exclude='./scripts/runtime' -czf "$ROLLBACK_TAR" . 2>/dev/null; then
    ROLLBACK_READY=1
    log "已备份当前安装到 $ROLLBACK_TAR"
    return 0
  fi
  log "备份当前安装失败，本次更新不可回滚"
  return 1
}
restore_previous_install() {
  [ "$ROLLBACK_READY" = "1" ] || return 1
  log "尝试用 $ROLLBACK_TAR 恢复旧版本文件"
  if command -v pkexec >/dev/null 2>&1; then
    if pkexec sh -c 'tar -C "$1" -xzf "$2"' sh "$INSTALL_DIR" "$ROLLBACK_TAR"; then return 0; fi
  fi
  if command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
    if sudo -n tar -C "$INSTALL_DIR" -xzf "$ROLLBACK_TAR"; then return 0; fi
  fi
  log "自动恢复失败，请手动执行: sudo tar -C '$INSTALL_DIR' -xzf '$ROLLBACK_TAR'"
  return 1
}

# 安装前读取旧版本号：回滚后必须确认端口上运行的确实是旧版本，而不是残留新版。
DEB_PACKAGE="$(dpkg-deb --field "$DEB" Package 2>/dev/null || true)"
PREVIOUS_VERSION=""
if [ -n "$DEB_PACKAGE" ] && command -v dpkg-query >/dev/null 2>&1; then
  PREVIOUS_VERSION="$(dpkg-query --showformat='${Version}' --show "$DEB_PACKAGE" 2>/dev/null || true)"
fi
[ -n "$PREVIOUS_VERSION" ] && log "当前已安装版本=$PREVIOUS_VERSION"
backup_current_install || true

if ! install_deb; then
  fail "无法获得安装权限（已尝试 pkexec / sudo -n）。请手动执行: sudo dpkg -i '$DEB'" 20
fi

# 安装已成功，旧 daemon 仍在用旧文件运行；现在才停止它并切换到新版本。
stop_daemon

DEB_VERSION="$(dpkg-deb --field "$DEB" Version 2>/dev/null || true)"
log "deb package=$DEB_PACKAGE version=$DEB_VERSION"
if [ -n "$DEB_PACKAGE" ] && command -v dpkg-query >/dev/null 2>&1; then
  INSTALLED_VERSION="$(dpkg-query --showformat='${Version}' --show "$DEB_PACKAGE" 2>/dev/null || true)"
  log "installed version=$INSTALLED_VERSION"
  [ -n "$INSTALLED_VERSION" ] || fail "安装后未能读取软件包版本: $DEB_PACKAGE" 21
fi

[ -n "$NODE" ] && [ -x "$NODE" ] || fail "安装后未找到内置 Node 运行时: $SCRIPTS_DIR/runtime/node/node" 22
[ -f "$SCRIPTS_DIR/daemon.js" ] || fail "安装后未找到 daemon.js: $SCRIPTS_DIR/daemon.js" 23

mkdir -p "$DATA_DIR/accounts"

start_daemon() {
  STARTED_BY_SYSTEMD=0
  UNIT="workdaddy-${PROFILE}.service"
  # 如果用户装过 systemd 用户服务，必须交给 systemd 重启；直接 setsid 会和
  # 已启用的 unit 抢同一个 UI 端口。
  if command -v systemctl >/dev/null 2>&1 &&
     systemctl --user list-unit-files "$UNIT" --no-legend 2>/dev/null | grep -q "$UNIT"; then
    log "通过 systemd 用户服务重启: $UNIT"
    systemctl --user daemon-reload >/dev/null 2>&1 || true
    if systemctl --user restart "$UNIT" >/dev/null 2>&1; then
      STARTED_BY_SYSTEMD=1
      log "systemd restart 完成"
    else
      log "systemctl restart 失败，回退为直接启动"
    fi
  fi
  if [ "$STARTED_BY_SYSTEMD" != "1" ]; then
    log "启动 daemon: $NODE $SCRIPTS_DIR/daemon.js"
    setsid nohup env \
      WBSWITCH_PROFILE="$PROFILE" \
      WBSWITCH_DATA_DIR="$DATA_DIR" \
      WBSWITCH_PORT="$UI_PORT" \
      NO_PROXY=localhost,127.0.0.1,::1 \
      no_proxy=localhost,127.0.0.1,::1 \
      "$NODE" "$SCRIPTS_DIR/daemon.js" >> "$DATA_DIR/daemon.log" 2>&1 < /dev/null &
    log "daemon pid=$!"
  fi
}

# 等待端口上出现指定版本；空版本只要求有响应，但仍会被调用方用于“新版/旧版”判断。
wait_daemon_version() {
  local expected="$1" label="$2" tries="${3:-45}"
  local status_json=""
  for _ in $(seq 1 "$tries"); do
    status_json="$(curl -fsS --noproxy '*' -m 1 "http://127.0.0.1:${UI_PORT}/api/status" 2>/dev/null || true)"
    if [ -n "$status_json" ]; then
      # 必须确认端口上响应的是目标版本，而不是没被杀掉的旧 daemon；
      # 只有旧版本在跑时不能误报成功，否则面板会一直等不到版本变化。
      if [ -z "$expected" ] ||
         printf '%s' "$status_json" | grep -q "\"version\"[[:space:]]*:[[:space:]]*\"${expected}\""; then
        log "$label 就绪 version=$expected"
        return 0
      fi
    fi
    sleep 1
  done
  return 1
}

start_daemon
if wait_daemon_version "${DEB_VERSION:-}" "新版 daemon" 45; then
  log "done attempt=$ATTEMPT_ID version=$DEB_VERSION"
  exit 0
fi

# 新版 45 秒未就绪：恢复旧文件并重新拉起旧 daemon，避免客户端停留在不可用状态。
log "新版 daemon 45 秒内未就绪，开始回滚"
if restore_previous_install; then
  stop_daemon
  start_daemon
  if wait_daemon_version "$PREVIOUS_VERSION" "旧版 daemon" 45; then
    log "已回滚到版本 $PREVIOUS_VERSION 并恢复运行"
    exit 25
  fi
  fail "回滚后旧版 daemon 仍未就绪，请查看 $DATA_DIR/daemon.log；备份保留在 $ROLLBACK_TAR" 26
fi
fail "新版 daemon 45 秒内未就绪，且回滚失败/不可用，请查看 $DATA_DIR/daemon.log" 24
