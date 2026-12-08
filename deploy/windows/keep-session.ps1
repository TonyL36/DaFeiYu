#Requires -RunAsAdministrator
<#
  Keep the Windows interactive desktop alive after RDP disconnect.
  When the RDP session disconnects, move it back to console with tscon so that
  WeChat / QQ UIA keeps working (a locked or disconnected desktop breaks UIA).

  Usage:
    powershell -ExecutionPolicy Bypass -File deploy\windows\keep-session.ps1 -Install
    powershell -ExecutionPolicy Bypass -File deploy\windows\keep-session.ps1 -Run

  Note: this file is intentionally ASCII-only. Windows PowerShell 5.1 reads
  non-ASCII .ps1 files as ANSI unless they carry a BOM, which silently breaks
  parsing. Chinese state strings are built from char codes instead.
#>
param(
    [switch]$Install,
    [switch]$Run,
    [string]$TaskName = 'DaFeiYu-KeepConsole'
)

$ErrorActionPreference = 'Stop'

# "\u65ad\u5f00" = disconnected state text on Chinese Windows
$DiscCn = ([string][char]0x65AD) + ([string][char]0x5F00)

function Get-DisconnectedSessionIds {
    $raw = @()
    try { $raw = @(quser 2>$null | Select-Object -Skip 1) } catch { }
    if (-not $raw.Count) { $raw = @(query session 2>$null | Select-Object -Skip 1) }

    $ids = @()
    foreach ($line in $raw) {
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        if ($line -match '(?i)^\s*>?\s*services') { continue }
        # 断开状态下会话名列可能为空，字段会左移，所以只按“状态词 + 数字”抓 session id
        if ($line -match '(?i)disc' -or $line -match $DiscCn) {
            if ($line -match '\s(\d+)\s') { $ids += [int]$Matches[1] }
        }
    }
    return $ids
}

function Switch-SessionToConsole {
    $ids = Get-DisconnectedSessionIds
    if (-not $ids.Count) { Write-Host 'no disconnected user session, skip.'; return }
    foreach ($id in $ids) {
        try {
            & tscon.exe $id /dest:console 2>&1 | Out-Null
            Write-Host "session $id moved back to console."
        } catch {
            Write-Host "tscon $id failed: $($_.Exception.Message)" -ForegroundColor Yellow
        }
    }
}

if ($Run) { Switch-SessionToConsole; exit 0 }

if (-not $Install) {
    Write-Host 'use -Install to register the task, or -Run to execute once.'
    exit 0
}

$self = $MyInvocation.MyCommand.Path
$xmlPath = Join-Path $env:TEMP 'dafeiyu-keep-console.xml'
$xml = @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Move disconnected RDP session back to console (keeps UIA alive)</Description>
  </RegistrationInfo>
  <Triggers>
    <EventTrigger>
      <Enabled>true</Enabled>
      <Subscription><![CDATA[<QueryList><Query Id="0" Path="Microsoft-Windows-TerminalServices-LocalSessionManager/Operational"><Select Path="Microsoft-Windows-TerminalServices-LocalSessionManager/Operational">*[System[(EventID=24)]]</Select></Query></QueryList>]]></Subscription>
    </EventTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>S-1-5-18</UserId>
      <RunLevel>HighestAvailable</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <ExecutionTimeLimit>PT5M</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>powershell.exe</Command>
      <Arguments>-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "$self" -Run</Arguments>
    </Exec>
  </Actions>
</Task>
"@
[System.IO.File]::WriteAllText($xmlPath, $xml, [System.Text.Encoding]::Unicode)

& schtasks.exe /create /tn $TaskName /xml $xmlPath /f | Out-Null
if ($LASTEXITCODE -eq 0) {
    Write-Host "task registered: $TaskName (RDP disconnect -> tscon to console)." -ForegroundColor Green
    Write-Host 'reminder: enable auto-logon and disable lock screen/sleep, otherwise a reboot needs a manual login.' -ForegroundColor Yellow
} else {
    Write-Host "schtasks failed with code $LASTEXITCODE" -ForegroundColor Red
}
