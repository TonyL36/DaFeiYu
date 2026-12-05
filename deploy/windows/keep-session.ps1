#Requires -RunAsAdministrator
<#
  保持 Windows 交互桌面：RDP 断开后把会话切回 console，避免微信 UIA 因锁屏/会话切换失效。
  用法：
    powershell -ExecutionPolicy Bypass -File deploy\windows\keep-session.ps1 -Install
    powershell -ExecutionPolicy Bypass -File deploy\windows\keep-session.ps1 -Run

  原理：注册计划任务，监听「RDP 会话断开」事件（Event ID 24），执行本脚本的 -Run 分支：
  找到状态为 Disc 的 RDP 会话，执行 tscon <id> /dest:console，让桌面回到物理控制台会话。
#>
param(
  [switch]$Install,
  [switch]$Run,
  [string]$TaskName = "DaFeiYu KeepConsoleSession"
)

$ErrorActionPreference = "Stop"

function Switch-SessionToConsole {
  $lines = (quser 2>$null) | Select-Object -Skip 1
  $disconnected = @()
  foreach ($line in $lines) {
    if ($line -match '^\s*>?\s*(\S+)\s+(\S+)\s+\S+\s+(\S+)\s+(.+)$') {
      $user = $Matches[1]
      $sessionId = $Matches[2]
      $state = $Matches[3]
      if ($state -match 'Disc') { $disconnected += $sessionId }
    }
  }
  if (-not $disconnected.Count) {
    Write-Host "没有处于断开状态的会话，跳过。"
    return
  }
  foreach ($id in $disconnected) {
    try {
      tscon $id /dest:console
      Write-Host "已把会话 $id 切回 console。"
    } catch {
      Write-Host "切换会话 $id 失败：$($_.Exception.Message)" -ForegroundColor Yellow
    }
  }
}

if ($Run) {
  Switch-SessionToConsole
  exit 0
}

if (-not $Install) {
  Write-Host "用 -Install 注册计划任务，或用 -Run 立即执行一次。"
  exit 0
}

$self = $MyInvocation.MyCommand.Path
$action = New-ScheduledTaskAction -Execute "powershell.exe" `
  -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$self`" -Run"
$subscription = @"
<QueryList>
  <Query Id="0" Path="Microsoft-Windows-TerminalServices-LocalSessionManager/Operational">
    <Select Path="Microsoft-Windows-TerminalServices-LocalSessionManager/Operational">*[System[(EventID=24)]]</Select>
  </Query>
</QueryList>
"@
$trigger = New-CimInstance -ClassName MSFT_TaskEventTrigger -Namespace Root/Microsoft/Windows/TaskScheduler -ClientOnly -Property @{
  Enabled = $true
  Subscription = $subscription
}
$principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Force | Out-Null

Write-Host "已注册计划任务：$TaskName（RDP 断开时自动把会话切回 console）。" -ForegroundColor Green
Write-Host "提示：还需要配置自动登录并关闭锁屏/睡眠，否则重启后仍需人工登录。" -ForegroundColor Yellow
