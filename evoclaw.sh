#!/usr/bin/env bash
# EvoClaw 控制脚本（macOS / Linux / WSL / Git Bash）
#
# 用法：
#   ./evoclaw.sh start     启动服务（后台，日志写入 data/logs/server.log）
#   ./evoclaw.sh stop      停止服务
#   ./evoclaw.sh restart   重启
#   ./evoclaw.sh status    查看运行状态与健康检查
#   ./evoclaw.sh tui       进入终端 TUI
#   ./evoclaw.sh cli ...   执行 CLI 子命令
#   ./evoclaw.sh logs      跟踪服务日志
#   ./evoclaw.sh update    拉取最新代码并重新构建
#   ./evoclaw.sh remove    停止服务并删除本地数据与依赖（保留源码）
#   ./evoclaw.sh help      显示本帮助
#
# 包管理器自动识别：pnpm → corepack pnpm → npx pnpm；
# 仓库依赖用 pnpm 的 workspace:* 协议，npm 无法直接安装。

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

LOG_DIR="$SCRIPT_DIR/data/logs"
LOG_FILE="$LOG_DIR/server.log"
PID_FILE="$SCRIPT_DIR/data/evoclaw.pid"

if [ -t 1 ]; then
  BOLD=$'\033[1m'; GREEN=$'\033[32m'; YELLOW=$'\033[33m'; RED=$'\033[31m'; DIM=$'\033[2m'; RESET=$'\033[0m'
else
  BOLD=""; GREEN=""; YELLOW=""; RED=""; DIM=""; RESET=""
fi
info() { printf '%s\n' "${DIM}==>${RESET} $*"; }
ok()   { printf '%s\n' "${GREEN}✓${RESET} $*"; }
warn() { printf '%s\n' "${YELLOW}!${RESET} $*"; }
die()  { printf '%s\n' "${RED}✗${RESET} $*" >&2; exit 1; }

PM_CMD=""
detect_pnpm() {
  command -v pnpm >/dev/null 2>&1 && { PM_CMD="pnpm"; return 0; }
  command -v corepack >/dev/null 2>&1 && corepack pnpm --version >/dev/null 2>&1 && { PM_CMD="corepack pnpm"; return 0; }
  command -v npx >/dev/null 2>&1 && { PM_CMD="npx --yes pnpm@10"; return 0; }
  return 1
}

read_port() {
  local port=""
  if [ -f .env ]; then
    port="$(grep -E '^EvoClaw_PORT=' .env | head -1 | cut -d= -f2 | tr -d '\r' | xargs || true)"
  fi
  [ -n "$port" ] || port="${EvoClaw_PORT:-27788}"
  printf '%s' "$port"
}

# 监听指定端口的进程 PID（lsof → fuser → ss 兜底）。停止服务必须按端口收口：
# scripts/launch.mjs 只是包装器，杀它会让真正的 server 子进程变孤儿继续占端口。
port_listener_pids() {
  local port="$1"
  if command -v lsof >/dev/null 2>&1; then
    lsof -ti "tcp:${port}" -sTCP:LISTEN 2>/dev/null || true
  elif command -v fuser >/dev/null 2>&1; then
    fuser -n tcp "${port}" 2>/dev/null | tr -s ' ' '\n' | grep -E '^[0-9]+$' || true
  elif command -v ss >/dev/null 2>&1; then
    ss -lptnH "sport = :${port}" 2>/dev/null | grep -oE 'pid=[0-9]+' | cut -d= -f2 || true
  fi
}

kill_pid_tree() {
  local pid="$1" sig="${2:-TERM}"
  kill -"$sig" "$pid" 2>/dev/null || true
}

cmd_start() {
  local port; port="$(read_port)"
  if [ -n "$(port_listener_pids "$port")" ]; then
    ok "端口 ${port} 上已有服务在运行"
    return 0
  fi
  command -v node >/dev/null 2>&1 || die "未找到 node，请先安装 Node.js >= 20"
  [ -d apps/server/dist ] || die "未构建。请先运行：./setup.sh"
  mkdir -p "$LOG_DIR"
  info "启动 EvoClaw（端口 ${port}）..."
  # nohup + disown：脱离当前终端且保留真实 PID（setsid 可能 fork，PID 会失真）
  nohup node scripts/launch.mjs server >>"$LOG_FILE" 2>&1 < /dev/null &
  local pid=$!
  disown "$pid" 2>/dev/null || true
  echo "$pid" > "$PID_FILE"
  for _ in $(seq 1 40); do
    if command -v curl >/dev/null 2>&1; then
      if curl -fsS -m 2 "http://127.0.0.1:${port}/health" >/dev/null 2>&1; then
        ok "服务已就绪：http://127.0.0.1:${port}"
        return 0
      fi
    else
      sleep 1
      kill -0 "$pid" 2>/dev/null || { warn "启动进程已退出，请查看日志：./evoclaw.sh logs"; return 1; }
    fi
    sleep 1
  done
  warn "未在 40 秒内通过健康检查，请查看日志：./evoclaw.sh logs"
  return 1
}

cmd_stop() {
  local port; port="$(read_port)"
  local stopped=0
  # 1) 先按端口收口真正的 server 进程
  local pids; pids="$(port_listener_pids "$port" | tr -s ' ' '\n' | grep -E '^[0-9]+$' || true)"
  if [ -n "$pids" ]; then
    info "停止服务（端口 ${port}，PID: $(echo "$pids" | tr '\n' ' ')）..."
    for p in $pids; do kill_pid_tree "$p" TERM; done
    for _ in $(seq 1 15); do
      [ -z "$(port_listener_pids "$port")" ] && break
      sleep 1
    done
    pids="$(port_listener_pids "$port" | tr -s ' ' '\n' | grep -E '^[0-9]+$' || true)"
    if [ -n "$pids" ]; then
      warn "进程未响应 SIGTERM，改用 SIGKILL"
      for p in $pids; do kill_pid_tree "$p" KILL; done
    fi
    stopped=1
  fi
  # 2) 再收口包装器
  if [ -f "$PID_FILE" ]; then
    local pid; pid="$(cat "$PID_FILE" 2>/dev/null | tr -d '[:space:]')"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      kill_pid_tree "$pid" TERM
      stopped=1
    fi
    rm -f "$PID_FILE"
  fi
  if [ "$stopped" = "1" ]; then ok "服务已停止"; else warn "服务未在运行"; fi
}

cmd_status() {
  local port; port="$(read_port)"
  local pids; pids="$(port_listener_pids "$port" | tr -s ' ' '\n' | grep -E '^[0-9]+$' | tr '\n' ' ' || true)"
  if [ -n "$pids" ]; then
    ok "服务运行中（PID: ${pids}），端口 ${port}"
  else
    warn "进程未运行"
  fi
  if command -v curl >/dev/null 2>&1; then
    if curl -fsS -m 3 "http://127.0.0.1:${port}/health" 2>/dev/null | head -c 400; then
      echo
    else
      warn "健康检查失败（服务可能未启动或端口被占用）"
    fi
  fi
  [ -f "$LOG_FILE" ] && info "日志：$LOG_FILE"
  return 0
}

cmd_logs() { [ -f "$LOG_FILE" ] || die "暂无日志：$LOG_FILE"; tail -f "$LOG_FILE"; }

cmd_tui() {
  command -v node >/dev/null 2>&1 || die "未找到 node"
  [ -d apps/cli/dist ] || die "未构建。请先运行：./setup.sh"
  exec node scripts/launch.mjs cli tui "$@"
}

cmd_cli() {
  command -v node >/dev/null 2>&1 || die "未找到 node"
  [ -d apps/cli/dist ] || die "未构建。请先运行：./setup.sh"
  exec node scripts/launch.mjs cli "$@"
}

cmd_update() {
  detect_pnpm || die "未找到可用的 pnpm"
  # R40：统一走 CLI 的 SourceUpdater（显式 refspec fetch + ff-only + preflight + receipt），
  # 避免 shell 脚本与 CLI 各有一套更新逻辑漂移。CLI 负责 install/build，脚本负责重启。
  local channel="${EVOCLAW_UPDATE_CHANNEL:-stable}"
  info "检查并应用更新（通道 ${channel}）..."
  node scripts/launch.mjs cli update --channel "$channel" --yes || die "更新失败（回执见 data/updates/latest.json）"
  ok "更新完成。如需重启：./evoclaw.sh restart"
}

cmd_remove() {
  cmd_stop
  warn "即将删除：node_modules、构建产物（dist）、本地数据目录 data/"
  printf '%s' "确认继续？[y/N] "
  read -r ans
  case "$ans" in [yY]*) ;; *) info "已取消"; return 0 ;; esac
  rm -rf node_modules
  find . -maxdepth 3 -type d -name dist -not -path './data/*' -prune -exec rm -rf {} + 2>/dev/null || true
  rm -rf data
  ok "已清理（源码与 .env 保留；如需彻底删除请手动删除整个目录）"
}

case "${1:-help}" in
  start)   shift; cmd_start "$@" ;;
  stop)    shift; cmd_stop "$@" ;;
  restart) shift; cmd_stop; cmd_start ;;
  status)  shift; cmd_status "$@" ;;
  logs)    shift; cmd_logs "$@" ;;
  tui)     shift; cmd_tui "$@" ;;
  cli)     shift; cmd_cli "$@" ;;
  update)  shift; cmd_update "$@" ;;
  remove)  shift; cmd_remove "$@" ;;
  help|-h|--help)
    sed -n '2,17p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' ;;
  *)
    echo "未知命令：$1（用 ./evoclaw.sh help 查看帮助）" >&2
    exit 2 ;;
esac
