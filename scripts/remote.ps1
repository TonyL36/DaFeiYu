<#
.SYNOPSIS
  在本机向「大肥鱼」云服务器执行命令 / 脚本。

.DESCRIPTION
  走 SSH 免密通道（~/.ssh/config 里的 Host 别名，默认 dfy）。

  三种用法：
    .\remote.ps1 -Cmd "dir C:\DaFeiYu"            # 直接跑 cmd 命令
    .\remote.ps1 -Script "Get-Service sshd"       # 跑一段 PowerShell（自动转文件上传，规避引号问题）
    .\remote.ps1 -File .\some.ps1                 # 上传并执行本地 ps1

.EXAMPLE
  .\remote.ps1 -File .\tmp\q-status.ps1
#>
param(
  [string]$Cmd,
  [string]$Script,
  [string]$File,
  # 指向 ~/.ssh/config 里的 Host 别名
  [string]$SshHost = 'dfy'
)

$ErrorActionPreference = 'Stop'
$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$ssh = 'C:\Windows\System32\OpenSSH\ssh.exe'
$scp = 'C:\Windows\System32\OpenSSH\scp.exe'
if (-not (Test-Path $ssh)) { $ssh = 'ssh.exe'; $scp = 'scp.exe' }

$tgt = $SshHost
$opts = @('-o','BatchMode=yes','-o','ConnectTimeout=15')
$remoteTmp = 'C:\Windows\Temp\_dfy_remote.ps1'
$remoteTmpFwd = 'C:/Windows/Temp/_dfy_remote.ps1'

$result = $null

if ($Cmd) {
  $result = & $ssh @opts $tgt $Cmd 2>&1
}
else {
  $localTmp = $null
  if ($File) {
    if (-not (Test-Path $File)) { throw "本地文件不存在：$File" }
    $localTmp = (Resolve-Path $File).Path
  }
  elseif ($Script) {
    $localTmp = Join-Path $env:TEMP ('_dfy_' + [guid]::NewGuid().ToString('N').Substring(0,8) + '.ps1')
    $prelude = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8`r`n`$ProgressPreference='SilentlyContinue'`r`n"
    Set-Content -Path $localTmp -Value ($prelude + $Script) -Encoding utf8
  }
  else { throw '必须提供 -Cmd / -Script / -File 之一' }

  & $scp @opts $localTmp "${tgt}:$remoteTmpFwd" 2>&1 | Out-Null
  $result = & $ssh @opts $tgt "powershell -NoProfile -ExecutionPolicy Bypass -File $remoteTmp" 2>&1

  if (-not $File -and $localTmp) { Remove-Item $localTmp -Force -ErrorAction SilentlyContinue }
}

$code = $LASTEXITCODE
$result | ForEach-Object { $_ }
if ($code -ne 0) { Write-Output "[exit=$code]" }
