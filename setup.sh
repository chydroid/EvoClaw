#!/usr/bin/env bash
# EvoClaw 引导脚本（macOS / Linux / WSL / Git Bash）
#
# 目标：一条命令完成安装 → 配置 → 构建 → 启动，
# 并且在「系统只装了 npm」时也能自动把 pnpm 装好（仓库用 pnpm workspace:* 协议，npm 无法直接装）。
#
# 用法：
#   ./setup.sh                 # 交互式：安装依赖 + 生成 .env + 构建
#   ./setup.sh --no-build      # 跳过构建
#   ./setup.sh --yes           # 全自动（CI 用），不交互
#   ./setup.sh --check         # 只做环境体检，不改动任何东西
#
# 幂等：可重复执行。已存在的 .env 不会被覆盖。

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

DO_BUILD=1
ASSUME_YES=0
CHECK_ONLY=0

for arg in "$@"; do
  case "$arg" in
    --no-build) DO_BUILD=0 ;;
    --yes|-y) ASSUME_YES=1 ;;
    --check) CHECK_ONLY=1 ;;
    -h|--help)
      sed -n '2,13p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      exit 0 ;;
    *) echo "未知参数：$arg（用 --help 查看用法）" >&2; exit 2 ;;
  esac
done

# ── 输出helpers ────────────────────────────────────────────────
if [ -t 1 ]; then
  BOLD=$'\033[1m'; GREEN=$'\033[32m'; YELLOW=$'\033[33m'; RED=$'\033[31m'; DIM=$'\033[2m'; RESET=$'\033[0m'
else
  BOLD=""; GREEN=""; YELLOW=""; RED=""; DIM=""; RESET=""
fi
info() { printf '%s\n' "${DIM}==>${RESET} $*"; }
ok()   { printf '%s\n' "${GREEN}✓${RESET} $*"; }
warn() { printf '%s\n' "${YELLOW}!${RESET} $*"; }
die()  { printf '%s\n' "${RED}✗${RESET} $*" >&2; exit 1; }

confirm() {
  [ "$ASSUME_YES" = "1" ] && return 0
  if [ ! -t 0 ]; then
    warn "非交互终端，默认不执行破坏性操作"
    return 1
  fi
  printf '%s' "$1 [y/N] "
  read -r ans
  case "$ans" in [yY]*) return 0 ;; *) return 1 ;; esac
}

# ── 1. Node.js ─────────────────────────────────────────────────
info "检查 Node.js ..."
command -v node >/dev/null 2>&1 || die "未找到 node。请先安装 Node.js >= 20（推荐 24）：https://nodejs.org/"
NODE_VERSION="$(node -v)"
NODE_MAJOR="$(printf '%s' "$NODE_VERSION" | sed 's/^v\([0-9]*\).*/\1/')"
[ "$NODE_MAJOR" -ge 20 ] || die "Node.js 版本过低（$NODE_VERSION），需要 >= 20。"
ok "Node.js $NODE_VERSION"

# ── 2. 包管理器：pnpm（必要时自动装） ─────────────────────────
# 仓库内部依赖用 pnpm 的 workspace:* 协议，npm 无法解析；
# 因此这里一律引导到 pnpm（已有则用，没有则用 corepack 或 npm 装）。
PM_CMD=""   # 形如 "pnpm" 或 "corepack pnpm" 或 "npx --yes pnpm@10"

detect_pnpm() {
  if command -v pnpm >/dev/null 2>&1; then
    PM_CMD="pnpm"
    return 0
  fi
  if command -v corepack >/dev/null 2>&1; then
    # corepack 会按 packageManager 字段自动取到固定版本
    if corepack pnpm --version >/dev/null 2>&1; then
      PM_CMD="corepack pnpm"
      return 0
    fi
  fi
  if command -v npm >/dev/null 2>&1; then
    info "未找到 pnpm，正在用 npm 安装（仓库依赖 workspace:* 协议，需要 pnpm）..."
    if npm install -g pnpm@10 >/dev/null 2>&1 && command -v pnpm >/dev/null 2>&1; then
      PM_CMD="pnpm"
      return 0
    fi
  fi
  return 1
}

if [ "$CHECK_ONLY" = "1" ]; then
  if command -v pnpm >/dev/null 2>&1; then
    ok "pnpm $(pnpm --version)"
  elif command -v corepack >/dev/null 2>&1; then
    ok "corepack 可用（corepack pnpm $(corepack pnpm --version 2>/dev/null || echo '?'))"
  else
    warn "未找到 pnpm / corepack；setup.sh 可自动用 npm 装 pnpm"
  fi
  echo
  info "体检结果：Node $NODE_VERSION，包管理器见上。"
  exit 0
fi

detect_pnpm || die "无法获得 pnpm。请手动执行：npm install -g pnpm@10"
ok "包管理器：$PM_CMD ($($PM_CMD --version 2>/dev/null || echo '?'))"

# ── 3. 安装依赖 ────────────────────────────────────────────────
info "安装工作区依赖（首次可能较久）..."
$PM_CMD install --frozen-lockfile || {
  warn "冻结锁文件安装失败，改用普通安装（可能更新锁文件）..."
  $PM_CMD install
}
ok "依赖安装完成"

# ── 4. .env ────────────────────────────────────────────────────
gen_hex() { node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"; }

if [ -f .env ]; then
  ok ".env 已存在，保留不动"
else
  info "生成 .env（含随机 WEB_UI_TOKEN 与 JWT_SECRET）..."
  TOKEN="$(gen_hex)"
  SECRET="$(gen_hex)"
  PORT="$(grep -E '^EvoClaw_PORT=' .env.example 2>/dev/null | head -1 | cut -d= -f2)"
  [ -n "$PORT" ] || PORT=27788
  cat > .env <<EOF
# 由 setup.sh 生成于 $(date '+%Y-%m-%d %H:%M:%S')
EvoClaw_HOST=127.0.0.1
EvoClaw_PORT=$PORT
WEB_UI_TOKEN=$TOKEN
JWT_SECRET=$SECRET
EOF
  ok ".env 已生成（令牌已写入，请勿提交到 git）"
fi

# ── 5. 构建 ────────────────────────────────────────────────────
if [ "$DO_BUILD" = "1" ]; then
  info "构建所有包（tsc + Web UI vite build）..."
  $PM_CMD build
  ok "构建完成"
else
  info "跳过构建（--no-build）"
fi

# ── 6. git hooks ───────────────────────────────────────────────
if [ -f setup-hooks.sh ] && [ -d .git ]; then
  if confirm "是否安装 git hooks（提交前跑密钥扫描）?"; then
    bash setup-hooks.sh >/dev/null 2>&1 && ok "git hooks 已安装" || warn "git hooks 安装失败（可手动执行 bash setup-hooks.sh）"
  fi
fi

echo
ok "安装完成。"
cat <<EOF

${BOLD}下一步${RESET}
  ${BOLD}启动服务${RESET}   ./evoclaw.sh start
  ${BOLD}打开 Web UI${RESET} http://127.0.0.1:$(grep -E '^EvoClaw_PORT=' .env | head -1 | cut -d= -f2)
             登录框粘贴 WEB_UI_TOKEN 的值
  ${BOLD}终端 TUI${RESET}    ./evoclaw.sh tui
  ${BOLD}停止服务${RESET}   ./evoclaw.sh stop
EOF
