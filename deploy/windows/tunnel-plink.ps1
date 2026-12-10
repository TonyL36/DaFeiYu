<#
.SYNOPSIS
  本机 → 服务器 的回环隧道（用 plink，密码登录；key 登录不通时的备用通道）。

.DESCRIPTION
  把服务器的 127.0.0.1:8790（控制面板）和 127.0.0.1:3080（DSH）映射到本机。

  ⚠️ 面板必须用 8790 这个本地端口：它的 Origin 白名单写死 http://127.0.0.1:8790，
     换成别的本地端口时页面能打开、但登录/保存全部 403。
  ✅ DSH 不校验 Host/Origin，本机 3080 被占用时可换 13080。

  为什么用 plink：服务器上的 key 登录还没打通，plink 支持 -pw 非交互密码；
  而且它自带主机密钥固定（-hostkey），不会静默信任陌生主机。

.EXAMPLE
  .\tunnel-plink.ps1
  .\tunnel-plink.ps1 -DshLocalPort 13080
#>
param(
  [string]$Server = '<SERVER_IP>',
  [string]$User = 'Administrator',
  [int]$PanelPort = 8790,
  [int]$DshLocalPort = 3080,
  [string]$Password = '',
  [string]$Plink = (Join-Path $PSScriptRoot 'bin\plink.exe'),
  [string]$HostKey = '<HOSTKEY_FINGERPRINT>'
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path $Plink)) { throw "找不到 plink.exe：$Plink" }

function Test-PortFree([int]$Port) {
  -not [bool](Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)
}

if (-not (Test-PortFree $PanelPort)) {
  throw "本机 $PanelPort 已被占用。面板必须用 $PanelPort 才能通过 Origin 校验，请先关掉占用它的进程。"
}
if (-not (Test-PortFree $DshLocalPort)) {
  throw "本机 $DshLocalPort 已被占用。若那是本地 DSH，改用 -DshLocalPort 13080（面板端口不能改）。"
}

if (-not $Password) {
  $sec = Read-Host "服务器 $User@$Server 的密码" -AsSecureString
  $Password = [Runtime.InteropServices.Marshal]::PtrToStringAuto(
    [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))
}

$logDir = Join-Path $PSScriptRoot '..\..\logs'
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
$log = Join-Path $logDir 'tunnel.log'

Write-Host ""
Write-Host "连上后在本机打开：" -ForegroundColor Cyan
Write-Host "  控制面板  http://127.0.0.1:$PanelPort"
Write-Host "  DSH Web   http://127.0.0.1:$DshLocalPort  （地址带每次启动生成的 token）"
Write-Host ""

$args = @(
  '-ssh', '-batch'
  '-hostkey', $HostKey
  '-pw', $Password
  '-L', "${PanelPort}:127.0.0.1:${PanelPort}"
  '-L', "${DshLocalPort}:127.0.0.1:3080"
  "$User@$Server"
)

$fail = 0
while ($true) {
  "$(Get-Date -Format 'HH:mm:ss') 连接中…" | Tee-Object -FilePath $log -Append
  & $Plink @args 2>&1 | Tee-Object -FilePath $log -Append
  $code = $LASTEXITCODE
  if ($code -ne 0) { $fail++ } else { $fail = 0 }
  if ($fail -ge 5) {
    "连续失败 5 次，停止。检查密码 / 22 端口 / 服务器 sshd。" | Tee-Object -FilePath $log -Append
    break
  }
  Start-Sleep -Seconds 5
}
