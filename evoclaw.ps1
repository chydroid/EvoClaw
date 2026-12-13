<#
.SYNOPSIS
  EvoClaw 控制脚本（Windows PowerShell 5.1+ / PowerShell 7+）

.DESCRIPTION
  用法：
    .\evoclaw.ps1 start     启动服务（后台，日志写入 data\logs\server.log）
    .\evoclaw.ps1 stop      停止服务
    .\evoclaw.ps1 restart   重启
    .\evoclaw.ps1 status    查看运行状态与健康检查
    .\evoclaw.ps1 tui       进入终端 TUI
    .\evoclaw.ps1 cli ...   执行 CLI 子命令
    .\evoclaw.ps1 logs      跟踪服务日志
    .\evoclaw.ps1 update    拉取最新代码并重新构建
    .\evoclaw.ps1 remove    停止服务并删除本地数据与依赖（保留源码）
#>
[CmdletBinding()]
param(
  [Parameter(Position = 0)]
  [ValidateSet("start", "stop", "restart", "status", "logs", "tui", "cli", "update", "remove", "help")]
  [string]$Command = "help",
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$Rest
)

$ErrorActionPreference = "Stop"
Set-Location -Path $PSScriptRoot

$LogDir = Join-Path $PSScriptRoot "data\logs"
$LogFile = Join-Path $LogDir "server.log"
$PidFile = Join-Path $PSScriptRoot "data\evoclaw.pid"

function Write-Info($m) { Write-Host "==> $m" -ForegroundColor DarkGray }
function Write-Ok($m)   { Write-Host "✓ $m" -ForegroundColor Green }
function Write-Warn($m) { Write-Host "! $m" -ForegroundColor Yellow }
function Write-Err($m)  { Write-Host "✗ $m" -ForegroundColor Red }

function Get-PnpmCommand {
  if (Get-Command pnpm -ErrorAction SilentlyContinue) { return @("pnpm") }
  if (Get-Command corepack -ErrorAction SilentlyContinue) {
    try { corepack pnpm --version *> $null; if ($LASTEXITCODE -eq 0) { return @("corepack", "pnpm") } } catch {}
  }
  if (Get-Command npx -ErrorAction SilentlyContinue) { return @("npx", "--yes", "pnpm@10") }
  return $null
}

function Get-EvoClawPort {
  $port = ""
  if (Test-Path .env) {
    $line = Select-String -Path .env -Pattern '^EvoClaw_PORT=' | Select-Object -First 1
    if ($line) { $port = ($line.Line -split '=', 2)[1].Trim() }
  }
  if (-not $port) { $port = if ($env:EvoClaw_PORT) { $env:EvoClaw_PORT } else { "27788" } }
  return $port
}

function Get-ServerPid {
  if (-not (Test-Path $PidFile)) { return $null }
  $raw = (Get-Content $PidFile -Raw -ErrorAction SilentlyContinue).Trim()
  if (-not $raw) { return $null }
  $pidNum = 0
  if (-not [int]::TryParse($raw, [ref]$pidNum)) { return $null }
  $proc = Get-Process -Id $pidNum -ErrorAction SilentlyContinue
  if ($null -eq $proc) { return $null }
  return $pidNum
}

function Start-EvoClaw {
  $running = Get-ServerPid
  if ($running) { Write-Ok "服务已在运行（PID $running）"; return }
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Write-Err "未找到 node，请先安装 Node.js >= 20"; exit 1 }
  if (-not (Test-Path "apps\server\dist")) { Write-Err "未构建。请先运行：.\setup.ps1"; exit 1 }
  New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

  Write-Info "启动 EvoClaw（端口 $(Get-EvoClawPort)）..."
  # Start-Process 独立进程；-RedirectStandardOutput 需要文件不存在，故先清空
  if (Test-Path $LogFile) { Remove-Item $LogFile -Force -ErrorAction SilentlyContinue }
  $proc = Start-Process -FilePath "node" -ArgumentList @("scripts/launch.mjs", "server") `
    -WorkingDirectory $PSScriptRoot -PassThru -WindowStyle Hidden `
    -RedirectStandardOutput $LogFile -RedirectStandardError (Join-Path $LogDir "server.err.log")
  Set-Content -Path $PidFile -Value $proc.Id -Encoding ASCII

  $port = Get-EvoClawPort
  for ($i = 0; $i -lt 40; $i++) {
    try {
      $r = Invoke-WebRequest -Uri "http://127.0.0.1:$port/health" -TimeoutSec 2 -UseBasicParsing
      if ($r.StatusCode -eq 200) { Write-Ok "服务已就绪：http://127.0.0.1:$port"; return }
    } catch {}
    Start-Sleep -Seconds 1
  }
  Write-Warn "未在 40 秒内通过健康检查，请查看日志：.\evoclaw.ps1 logs"
}

function Stop-EvoClaw {
  $pidNum = Get-ServerPid
  if (-not $pidNum) { Write-Warn "服务未在运行"; Remove-Item $PidFile -Force -ErrorAction SilentlyContinue; return }
  Write-Info "停止服务（PID $pidNum）..."
  $proc = Get-Process -Id $pidNum -ErrorAction SilentlyContinue
  if ($proc) {
    # 连带子进程（launch.mjs → node server）
    try { $proc.CloseMainWindow() *> $null } catch {}
    try { Stop-Process -Id $pidNum -Force -ErrorAction SilentlyContinue } catch {}
  }
  Start-Sleep -Milliseconds 500
  Remove-Item $PidFile -Force -ErrorAction SilentlyContinue
  Write-Ok "服务已停止"
}

function Show-EvoClawStatus {
  $pidNum = Get-ServerPid
  $port = Get-EvoClawPort
  if ($pidNum) { Write-Ok "进程运行中（PID $pidNum），端口 $port" } else { Write-Warn "进程未运行" }
  try {
    $r = Invoke-WebRequest -Uri "http://127.0.0.1:$port/health" -TimeoutSec 3 -UseBasicParsing
    Write-Host ($r.Content.Substring(0, [Math]::Min(400, $r.Content.Length)))
  } catch {
    Write-Warn "健康检查失败（服务可能未启动或端口被占用）"
  }
  if (Test-Path $LogFile) { Write-Info "日志：$LogFile" }
}

switch ($Command) {
  "start"   { Start-EvoClaw }
  "stop"    { Stop-EvoClaw }
  "restart" { Stop-EvoClaw; Start-EvoClaw }
  "status"  { Show-EvoClawStatus }
  "logs"    { if (-not (Test-Path $LogFile)) { Write-Err "暂无日志：$LogFile"; exit 1 }; Get-Content $LogFile -Wait -Tail 100 }
  "tui"     { & node scripts/launch.mjs cli tui @Rest }
  "cli"     { & node scripts/launch.mjs cli @Rest }
  "update"  {
    $pm = Get-PnpmCommand
    if (-not $pm) { Write-Err "未找到可用的 pnpm"; exit 1 }
    if (Test-Path .git) {
      Write-Info "拉取最新代码..."
      & git pull --ff-only
    }
    Write-Info "安装依赖并重新构建..."
    & $pm[0] @($pm[1..($pm.Length - 1)]) install --frozen-lockfile
    if ($LASTEXITCODE -ne 0) { & $pm[0] @($pm[1..($pm.Length - 1)]) install }
    & $pm[0] @($pm[1..($pm.Length - 1)]) build
    Write-Ok "更新完成。如需重启：.\evoclaw.ps1 restart"
  }
  "remove"  {
    Stop-EvoClaw
    Write-Warn "即将删除：node_modules、构建产物（dist）、本地数据目录 data\"
    $answer = Read-Host "确认继续？[y/N]"
    if ($answer -notmatch '^[Yy]') { Write-Info "已取消"; break }
    if (Test-Path node_modules) { Remove-Item node_modules -Recurse -Force -ErrorAction SilentlyContinue }
    Get-ChildItem -Path . -Directory -Recurse -Depth 2 -Filter dist -ErrorAction SilentlyContinue |
      Where-Object { $_.FullName -notlike "*\data\*" } |
      ForEach-Object { Remove-Item $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }
    if (Test-Path data) { Remove-Item data -Recurse -Force -ErrorAction SilentlyContinue }
    Write-Ok "已清理（源码与 .env 保留；如需彻底删除请手动删除整个目录）"
  }
  default {
    Get-Help $PSCommandPath
  }
}
