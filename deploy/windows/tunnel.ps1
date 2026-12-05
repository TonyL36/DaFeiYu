<#
.SYNOPSIS
  本机 → 服务器 的回环隧道：把远程控制面板(8790) 和 DSH(3080) 映射到本地回环。

.DESCRIPTION
  在**本机**运行（不是服务器）。用 SSH 本地端口转发，把服务器的
  127.0.0.1:8790 与 127.0.0.1:3080 映射到本机 127.0.0.1。

  ⚠️ 面板必须沿用 8790 这个本地端口。它的 Origin 白名单写死为
     http://127.0.0.1:<面板端口>，换成本机其它端口时页面能打开，
     但登录/保存等 POST 全部 403（实测 http://127.0.0.1:18790 -> 403）。
  ✅ DSH(3080) 不校验 Host/Origin，本机 3080 被占用时可以换 13080。

.EXAMPLE
  .\tunnel.ps1 -Server 10.8.0.1 -User dafeiyu

.EXAMPLE
  # 本机 3080 已被本地 DSH 占用时（面板端口仍然必须是 8790）
  .\tunnel.ps1 -Server 10.8.0.1 -User dafeiyu -DshLocalPort 13080

.EXAMPLE
  # 只跑一次、连上就提示（排障用）
  .\tunnel.ps1 -Server 10.8.0.1 -User dafeiyu -Once
#>
param(
  [Parameter(Mandatory = $true)][string]$Server,
  [Parameter(Mandatory = $true)][string]$User,
  [int]$SshPort = 22,
  [string]$KeyFile = "",
  [int]$PanelPort = 8790,
  [int]$DshLocalPort = 3080,
  [int]$DshRemotePort = 3080,
  [switch]$Once
)

$ErrorActionPreference = 'Stop'

$LogDir = Join-Path $PSScriptRoot '..\..\logs'
$LogFile = Join-Path $LogDir 'tunnel.log'
if (-not (Test-Path $LogDir)) { New-Item -ItemType Directory -Path $LogDir -Force | Out-Null }

function Write-Log([string]$Message) {
  $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
  Write-Host $line
  Add-Content -Path $LogFile -Value $line -Encoding utf8
}

function Test-PortFree([int]$Port) {
  -not [bool](Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)
}

# --- 前置检查 ---------------------------------------------------------------
if (-not (Get-Command ssh -ErrorAction SilentlyContinue)) {
  throw "找不到 ssh.exe。Windows 10/11 自带 OpenSSH 客户端，请先在「设置 → 应用 → 可选功能」里安装。"
}

if (-not (Test-PortFree $PanelPort)) {
  $owner = (Get-NetTCPConnection -State Listen -LocalPort $PanelPort -ErrorAction SilentlyContinue |
    Select-Object -First 1).OwningProcess
  $name = (Get-Process -Id $owner -ErrorAction SilentlyContinue).ProcessName
  throw "本机 $PanelPort 已被占用（$name, PID $owner）。面板必须用 $PanelPort 这个端口才能通过 Origin 校验：请先关掉占用它的进程，不要换端口。"
}

if (-not (Test-PortFree $DshLocalPort)) {
  throw "本机 $DshLocalPort 已被占用。若那是本地 DSH，改用 -DshLocalPort 13080（面板端口不能改）。"
}

if ($KeyFile -and -not (Test-Path $KeyFile)) {
  throw "找不到密钥文件：$KeyFile"
}

# --- 组装 ssh 参数 ----------------------------------------------------------
$sshArgs = @(
  '-N'
  '-o', 'ExitOnForwardFailure=yes'
  '-o', 'ServerAliveInterval=30'
  '-o', 'ServerAliveCountMax=3'
  '-o', 'ConnectTimeout=10'
  '-o', 'StrictHostKeyChecking=accept-new'
  '-p', $SshPort
  '-L', "${PanelPort}:127.0.0.1:${PanelPort}"
  '-L', "${DshLocalPort}:127.0.0.1:${DshRemotePort}"
)
if ($KeyFile) {
  $sshArgs += @('-i', $KeyFile, '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes')
}
$sshArgs += "$User@$Server"

Write-Log "目标 $User@$Server`:$SshPort"
Write-Log "映射 127.0.0.1:$PanelPort -> 服务器 127.0.0.1:$PanelPort（面板）"
Write-Log "映射 127.0.0.1:$DshLocalPort -> 服务器 127.0.0.1:$DshRemotePort（DSH）"

Write-Host ""
Write-Host "连上后在本机打开：" -ForegroundColor Cyan
Write-Host "  控制面板  http://127.0.0.1:$PanelPort"
Write-Host "  DSH Web   http://127.0.0.1:$DshLocalPort  （地址带每次启动生成的 token）"
Write-Host ""

# --- 连接循环 ---------------------------------------------------------------
$failures = 0
while ($true) {
  Write-Log "连接中…"
  $started = Get-Date
  & ssh @sshArgs
  $code = $LASTEXITCODE
  $elapsed = ((Get-Date) - $started).TotalSeconds

  if ($Once) {
    Write-Log "ssh 退出（code=$code）。-Once 模式不再重连。"
    break
  }

  if ($elapsed -lt 5) { $failures++ } else { $failures = 0 }

  if ($failures -ge 5) {
    Write-Log "连续 5 次秒断（code=$code），停止重试。"
    Write-Log "常见原因：密钥没配好、sshd 没开、WireGuard 没连、用户不在 Remote Desktop Users/无登录权限。"
    break
  }

  Write-Log "断开（code=$code），5 秒后重连…"
  Start-Sleep -Seconds 5
}

Write-Log "隧道已停止。"
