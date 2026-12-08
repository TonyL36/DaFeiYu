#Requires -RunAsAdministrator
<#
  注册「登录自启 + 每 10 分钟看护」计划任务。
  用法：powershell -ExecutionPolicy Bypass -File deploy\windows\register-startup.ps1
  说明：自启用「当前用户登录时」，因此服务器需要配置自动登录；看护只写日志/调用 -Action check，不自动重启，避免触发平台风控。
#>
param(
  [string]$Root = "D:\DaFeiYu",
  [string]$User = "$env:USERDOMAIN\$env:USERNAME"
)

$ErrorActionPreference = "Stop"
$launcher = Join-Path $Root "dafeiyu.ps1"
if (-not (Test-Path $launcher)) { throw "找不到 $launcher，请确认仓库路径。" }
$logs = Join-Path $Root "logs"
New-Item -ItemType Directory -Force -Path $logs | Out-Null

function Register-Task([string]$Name, [string]$Argument, $Trigger, [string]$Description) {
  $action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $Argument -WorkingDirectory $Root
  $principal = New-ScheduledTaskPrincipal -UserId $User -LogonType Interactive -RunLevel Highest
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
  Register-ScheduledTask -TaskName $Name -Action $action -Trigger $Trigger -Principal $principal -Settings $settings -Description $Description -Force | Out-Null
  Write-Host "已注册：$Name" -ForegroundColor Green
}

$startArg = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$launcher`" -Action start -Quiet"
Register-Task "DaFeiYu Autostart" $startArg (New-ScheduledTaskTrigger -AtLogOn -User $User) "登录后拉起大肥鱼全部服务"

$checkLog = Join-Path $logs "watchdog.log"
$checkArg = "-NoProfile -ExecutionPolicy Bypass -Command `"& '$launcher' -Action check *>> '$checkLog'`""
Register-Task "DaFeiYu Watchdog" $checkArg (New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 10) -RepetitionDuration (New-TimeSpan -Days 3650)) "每 10 分钟检查端口并写 logs/watchdog.log（不自动重启）"

Write-Host @"

已注册：
- DaFeiYu Autostart：用户登录时启动（需配置自动登录）
- DaFeiYu Watchdog：每 10 分钟运行 dafeiyu.ps1 -Action check，结果写 logs\watchdog.log

手动验证：
  Start-ScheduledTask -TaskName 'DaFeiYu Autostart'
  Get-Content "$logs\watchdog.log" -Tail 20
"@ -ForegroundColor Green
