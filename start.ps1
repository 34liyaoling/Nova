#Requires -Version 5.1
<#
  Nova 桌面端本地启动脚本（dev :5173 + Electron）

  端口说明：dev server 端口由 electron.vite.config.ts 决定（Vite 默认 5173），
  本脚本**不做端口改写** —— 若 5173 被占用，Vite 会自己顺延到 5174，
  而 5174 是队友官网用的端口，顺延会撞车。所以这里干脆提前拦住并说清楚。

  用法：
    .\start.ps1
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'

# ── 1. 依赖 ────────────────────────────────────────────────────────────────
if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'node_modules'))) {
  Write-Host "[×] 未检测到 node_modules，请先在本目录执行：npm install" -ForegroundColor Red
  Write-Host "    注意：npm install 会覆盖手工放置的 Electron 二进制，装完需重新放置。" -ForegroundColor Yellow
  exit 1
}

# ── 2. 端口占用 ────────────────────────────────────────────────────────────
$port = 5173
$busy = @(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue)
if ($busy.Count -gt 0) {
  $pid5173 = $busy[0].OwningProcess
  Write-Host "[×] 端口 $port 已被占用（PID $pid5173），Nova 可能已经在运行。" -ForegroundColor Red
  Write-Host "    若确实要重启，先结束该进程（或用根目录的 stop-all.ps1），再跑本脚本。" -ForegroundColor Yellow
  exit 1
}

# ── 3. 后端可达性（仅提示，不阻塞）────────────────────────────────────────
$api = @(Get-NetTCPConnection -State Listen -LocalPort 8080 -ErrorAction SilentlyContinue)
if ($api.Count -eq 0) {
  Write-Host "[!] 8080 上没有后端：界面能起来，但登录/发消息会失败。" -ForegroundColor Yellow
  Write-Host "    dev 模式下 /api 代理指向 llm_Server/.env 里的 VITE_BACKEND_URL（当前是本地 8080）。" -ForegroundColor DarkGray
  Write-Host "    先启动后端：..\llm_Server\start.ps1（或根目录的 start-all.ps1）。" -ForegroundColor Yellow
}

# ── 4. 启动 ────────────────────────────────────────────────────────────────
Write-Host "[>] 启动 Nova（dev :$port + Electron）…  按 Ctrl+C 停止" -ForegroundColor Cyan

# 工作目录固定为本仓库根，electron-vite 才能找到 package.json 与 .env
Push-Location $PSScriptRoot
try {
  & npm run dev
} finally {
  Pop-Location
}