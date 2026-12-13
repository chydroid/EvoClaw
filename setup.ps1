<#
.SYNOPSIS
  EvoClaw 引导脚本（Windows PowerShell 5.1+ / PowerShell 7+）

.DESCRIPTION
  一条命令完成安装 → 配置 → 构建，
  并且在「系统只装了 npm」时也能自动把 pnpm 装好
  （仓库用 pnpm workspace:* 协议，npm 无法直接安装）。

.EXAMPLE
  .\setup.ps1
  .\setup.ps1 -NoBuild
  .\setup.ps1 -Yes
  .\setup.ps1 -Check
#>
[CmdletBinding()]
param(
  [switch]$NoBuild,
  [switch]$Yes,
  [switch]$Check
)

$ErrorActionPreference = "Stop"
Set-Location -Path $PSScriptRoot

function Write-Info($m) { Write-Host "==> $m" -ForegroundColor DarkGray }
function Write-Ok($m)   { Write-Host "✓ $m" -ForegroundColor Green }
function Write-Warn($m) { Write-Host "! $m" -ForegroundColor Yellow }
function Write-Err($m)  { Write-Host "✗ $m" -ForegroundColor Red }

# ── 1. Node.js ─────────────────────────────────────────────────
Write-Info "检查 Node.js ..."
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Err "未找到 node。请先安装 Node.js >= 20（推荐 24）：https://nodejs.org/"
  exit 1
}
$nodeVersion = (node -v).Trim()
$nodeMajor = [int]($nodeVersion -replace '^v(\d+).*', '$1')
if ($nodeMajor -lt 20) {
  Write-Err "Node.js 版本过低（$nodeVersion），需要 >= 20。"
  exit 1
}
Write-Ok "Node.js $nodeVersion"

# ── 2. 包管理器：pnpm（必要时自动装） ─────────────────────────
function Get-PnpmCommand {
  if (Get-Command pnpm -ErrorAction SilentlyContinue) { return @("pnpm") }
  if (Get-Command corepack -ErrorAction SilentlyContinue) {
    try { corepack pnpm --version *> $null; if ($LASTEXITCODE -eq 0) { return @("corepack", "pnpm") } } catch {}
  }
  if (Get-Command npm -ErrorAction SilentlyContinue) {
    Write-Info "未找到 pnpm，正在用 npm 安装（仓库依赖 workspace:* 协议，需要 pnpm）..."
    & npm install -g pnpm@10 *> $null
    if ($LASTEXITCODE -eq 0 -and (Get-Command pnpm -ErrorAction SilentlyContinue)) { return @("pnpm") }
  }
  return $null
}

if ($Check) {
  $pm = Get-PnpmCommand
  if ($pm) { Write-Ok "包管理器可用：$($pm -join ' ')" }
  else { Write-Warn "未找到 pnpm / corepack；setup.ps1 可自动用 npm 装 pnpm" }
  Write-Host ""
  Write-Info "体检结果：Node $nodeVersion"
  exit 0
}

$pm = Get-PnpmCommand
if (-not $pm) {
  Write-Err "无法获得 pnpm。请手动执行：npm install -g pnpm@10"
  exit 1
}
Write-Ok "包管理器：$($pm -join ' ')"

function Invoke-Pnpm {
  param([Parameter(ValueFromRemainingArguments = $true)][string[]]$Args)
  & $pm[0] @($pm[1..($pm.Length - 1)]) @Args
}

# ── 3. 安装依赖 ────────────────────────────────────────────────
Write-Info "安装工作区依赖（首次可能较久）..."
& $pm[0] @($pm[1..($pm.Length - 1)]) install --frozen-lockfile
if ($LASTEXITCODE -ne 0) {
  Write-Warn "冻结锁文件安装失败，改用普通安装（可能更新锁文件）..."
  & $pm[0] @($pm[1..($pm.Length - 1)]) install
  if ($LASTEXITCODE -ne 0) { Write-Err "依赖安装失败"; exit 1 }
}
Write-Ok "依赖安装完成"

# ── 4. .env ────────────────────────────────────────────────────
function New-RandomHex { node -e "console.log(require('crypto').randomBytes(32).toString('hex'))" }

if (Test-Path .env) {
  Write-Ok ".env 已存在，保留不动"
} else {
  Write-Info "生成 .env（含随机 WEB_UI_TOKEN 与 JWT_SECRET）..."
  $token = New-RandomHex
  $secret = New-RandomHex
  $port = "27788"
  if (Test-Path .env.example) {
    $line = Select-String -Path .env.example -Pattern '^EvoClaw_PORT=' | Select-Object -First 1
    if ($line) { $port = ($line.Line -split '=', 2)[1].Trim() }
  }
  $content = @(
    "# 由 setup.ps1 生成于 $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')"
    "EvoClaw_HOST=127.0.0.1"
    "EvoClaw_PORT=$port"
    "WEB_UI_TOKEN=$token"
    "JWT_SECRET=$secret"
  ) -join "`n"
  Set-Content -Path .env -Value ($content + "`n") -Encoding UTF8 -NoNewline
  Write-Ok ".env 已生成（令牌已写入，请勿提交到 git）"
}

# ── 5. 构建 ────────────────────────────────────────────────────
if (-not $NoBuild) {
  Write-Info "构建所有包（tsc + Web UI vite build）..."
  & $pm[0] @($pm[1..($pm.Length - 1)]) build
  if ($LASTEXITCODE -ne 0) { Write-Err "构建失败"; exit 1 }
  Write-Ok "构建完成"
} else {
  Write-Info "跳过构建（-NoBuild）"
}

# ── 6. git hooks ───────────────────────────────────────────────
if ((Test-Path setup-hooks.bat) -and (Test-Path .git)) {
  if ($Yes) {
    & cmd /c setup-hooks.bat *> $null
    if ($LASTEXITCODE -eq 0) { Write-Ok "git hooks 已安装" } else { Write-Warn "git hooks 安装失败（可手动执行 setup-hooks.bat）" }
  } else {
    $answer = Read-Host "是否安装 git hooks（提交前跑密钥扫描）? [y/N]"
    if ($answer -match '^[Yy]') {
      & cmd /c setup-hooks.bat *> $null
      if ($LASTEXITCODE -eq 0) { Write-Ok "git hooks 已安装" } else { Write-Warn "git hooks 安装失败" }
    }
  }
}

Write-Host ""
Write-Ok "安装完成。"
$envPort = "27788"
if (Test-Path .env) {
  $line = Select-String -Path .env -Pattern '^EvoClaw_PORT=' | Select-Object -First 1
  if ($line) { $envPort = ($line.Line -split '=', 2)[1].Trim() }
}
Write-Host ""
Write-Host "下一步"
Write-Host "  启动服务   .\evoclaw.ps1 start"
Write-Host "  打开 Web UI http://127.0.0.1:$envPort"
Write-Host "             登录框粘贴 WEB_UI_TOKEN 的值"
Write-Host "  终端 TUI    .\evoclaw.ps1 tui"
Write-Host "  停止服务   .\evoclaw.ps1 stop"
