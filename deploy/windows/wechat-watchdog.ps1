# DaFeiYu WeChat watchdog (interactive session only).
#
# The scheduled task is OPT-IN: nothing is registered unless you run -Install.
# Use -Uninstall to remove it, -Status to see whether it is on.
#
#   powershell -File deploy\windows\wechat-watchdog.ps1 -Install [-IntervalMinutes 5]
#   powershell -File deploy\windows\wechat-watchdog.ps1 -Uninstall
#   powershell -File deploy\windows\wechat-watchdog.ps1 -Status
#   powershell -File deploy\windows\wechat-watchdog.ps1 -DryRun     # print the decision only
#
# Default (no switch) = one health check, which is what the task calls:
#   - paused marker present            -> skip (no restart)
#   - Weixin.exe not running           -> skip (user closed it on purpose; do not steal focus)
#   - healthy                          -> reset failure counter
#   - unhealthy                        -> count; restart only after N consecutive failures
#                                         and not more often than once per cooldown window.
#
# ASCII-only on purpose: Windows PowerShell 5.1 reads non-ASCII .ps1 as ANSI.

[CmdletBinding()]
param(
    [switch]$Install,
    [switch]$Uninstall,
    [switch]$Status,
    [switch]$DryRun,
    [int]$IntervalMinutes = 5,
    [int]$CooldownMinutes = 15,
    [int]$FailuresBeforeRestart = 2,
    [string]$TaskName = 'DaFeiYu-WeChat-Watchdog',
    [string]$TaskUser = ''
)

$Root = if ($env:DAFEIYU_ROOT) { $env:DAFEIYU_ROOT } else { (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path }
$Log = Join-Path $Root 'logs\wechat-watchdog.log'
$TokenFile = Join-Path $Root 'data\wechat\control-token.txt'
$StateFile = Join-Path $Root 'data\wechat\watchdog-state.json'
$PauseFile = Join-Path $Root 'data\wechat\watchdog-paused'
$Vbs = Join-Path $PSScriptRoot 'wechat-watchdog.vbs'

function Write-Log([string]$Message) {
    try {
        Add-Content -Path $Log -Encoding UTF8 -Value ('[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message)
    } catch { }
}

function Read-State {
    $state = [pscustomobject]@{ fails = 0; lastRestart = '' }
    try {
        if (Test-Path $StateFile) {
            $j = Get-Content $StateFile -Raw | ConvertFrom-Json
            if ($null -ne $j.fails) { $state.fails = [int]$j.fails }
            if ($j.lastRestart) { $state.lastRestart = [string]$j.lastRestart }
        }
    } catch { }
    return $state
}

function Save-State($state) {
    try {
        $json = [pscustomobject]@{ fails = [int]$state.fails; lastRestart = [string]$state.lastRestart } | ConvertTo-Json
        [System.IO.File]::WriteAllText($StateFile, $json, (New-Object System.Text.UTF8Encoding($false)))
    } catch { }
}

function Test-SidecarHealthy {
    if (-not (Test-Path $TokenFile)) { return $false }
    $token = (Get-Content $TokenFile -Raw).Trim()
    if (-not $token) { return $false }
    try {
        $h = Invoke-RestMethod -Uri 'http://127.0.0.1:8082/health' -Headers @{ 'X-Sidecar-Token' = $token } -TimeoutSec 10
        return ([bool]$h.ok -and [bool]$h.dbReady -and [bool]$h.guiReady)
    } catch {
        return $false
    }
}

function Restart-Channel {
    foreach ($port in 8082, 8083) {
        $conn = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
        if ($conn) {
            foreach ($procId in ($conn | Select-Object -ExpandProperty OwningProcess -Unique)) {
                Write-Log ("stop pid {0} on {1}" -f $procId, $port)
                Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
            }
        }
    }
    Start-Sleep -Seconds 2
    & (Join-Path $Root 'dafeiyu.ps1') -Action wechat -Quiet
}

# ---------------------------------------------------------------- install / uninstall
if ($Install) {
    if (-not $TaskUser) {
        # The panel may run as SYSTEM: prefer the logged-on desktop user.
        # In ssh/service sessions $env:USERDOMAIN may be WORKGROUP, so validate that
        # the name maps to a SID (otherwise Register-ScheduledTask fails 0x80070534).
        $candidates = @(
            (Get-CimInstance Win32_ComputerSystem -ErrorAction SilentlyContinue).UserName,
            [Security.Principal.WindowsIdentity]::GetCurrent().Name,
            ("$env:COMPUTERNAME\$env:USERNAME")
        ) | Where-Object { $_ -and ($_ -notmatch '^NT AUTHORITY') } | Select-Object -Unique
        foreach ($cand in $candidates) {
            try {
                $null = (New-Object System.Security.Principal.NTAccount($cand)).Translate(
                    [System.Security.Principal.SecurityIdentifier])
                $TaskUser = $cand
                break
            } catch { }
        }
        if (-not $TaskUser) { $TaskUser = "$env:COMPUTERNAME\$env:USERNAME" }
    }
    try {
        if (Test-Path $Vbs) {
            # wscript + WScript.Shell.Run(...,0) never shows a console window.
            $action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ('"{0}"' -f $Vbs) -WorkingDirectory $Root
        } else {
            $action = New-ScheduledTaskAction -Execute 'powershell.exe' `
                -Argument ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}"' -f $PSCommandPath) -WorkingDirectory $Root
        }
        $trigger = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(2)) `
            -RepetitionInterval (New-TimeSpan -Minutes $IntervalMinutes) -RepetitionDuration (New-TimeSpan -Days 3650)
        $principal = New-ScheduledTaskPrincipal -UserId $TaskUser -LogonType Interactive -RunLevel Highest
        $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
            -StartWhenAvailable -MultipleInstances IgnoreNew -Hidden
        Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -ErrorAction Stop `
            -Description ("WeChat sidecar watchdog every {0} min (opt-in; cooldown {1} min)" -f $IntervalMinutes, $CooldownMinutes) -Force | Out-Null
        Write-Log ("installed task {0} (every {1} min, cooldown {2} min, user {3})" -f $TaskName, $IntervalMinutes, $CooldownMinutes, $TaskUser)
        Write-Host ("[watchdog] installed: {0} (every {1} min, cooldown {2} min)" -f $TaskName, $IntervalMinutes, $CooldownMinutes) -ForegroundColor Green
    } catch {
        Write-Host ("[watchdog] install failed: {0}" -f $_.Exception.Message) -ForegroundColor Red
        exit 1
    }
    exit 0
}

if ($Uninstall) {
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($task) {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
        Write-Host ("[watchdog] removed: {0}" -f $TaskName) -ForegroundColor Green
    } else {
        Write-Host ("[watchdog] not installed: {0}" -f $TaskName)
    }
    exit 0
}

if ($Status) {
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $task) {
        Write-Host ("[watchdog] {0}: not installed (opt-in; nothing will interrupt you)" -f $TaskName)
        exit 0
    }
    $info = Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction SilentlyContinue
    Write-Host ("[watchdog] {0}: {1}" -f $TaskName, $task.State)
    if ($info) { Write-Host ("  last={0} result={1} next={2}" -f $info.LastRunTime, $info.LastTaskResult, $info.NextRunTime) }
    if (Test-Path $PauseFile) { Write-Host '  PAUSED (data\wechat\watchdog-paused exists)' }
    if (Test-Path $Log) { Get-Content $Log -Tail 5 }
    exit 0
}

# ---------------------------------------------------------------- one health check
$state = Read-State

if (Test-Path $PauseFile) {
    Write-Log 'paused (marker present), skip'
    exit 0
}

if (-not (Get-Process -Name 'Weixin' -ErrorAction SilentlyContinue)) {
    # The user closed the client; bringing it back would steal focus. Stay out of the way.
    Write-Log 'Weixin.exe not running, skip (will not steal focus)'
    exit 0
}

if (Test-SidecarHealthy) {
    if ([int]$state.fails -ne 0) { $state.fails = 0; Save-State $state }
    if ($DryRun) { Write-Host '[watchdog] healthy' }
    exit 0
}

$state.fails = [int]$state.fails + 1
Write-Log ("unhealthy ({0}/{1} before restart)" -f $state.fails, $FailuresBeforeRestart)

if ($state.fails -lt $FailuresBeforeRestart) {
    if (-not $DryRun) { Save-State $state }
    if ($DryRun) { Write-Host ("[watchdog] unhealthy {0}/{1}, waiting for confirmation" -f $state.fails, $FailuresBeforeRestart) }
    exit 0
}

$last = [datetime]::MinValue
if ($state.lastRestart) {
    try { $last = [datetime]::Parse($state.lastRestart) } catch { }
}
if ($last -ne [datetime]::MinValue -and ((Get-Date) - $last).TotalMinutes -lt $CooldownMinutes) {
    $left = [int]($CooldownMinutes - ((Get-Date) - $last).TotalMinutes)
    Write-Log ("cooldown ({0} min left), skip restart" -f $left)
    if ($DryRun) { Write-Host ("[watchdog] cooldown, {0} min left" -f $left) }
    exit 0
}

if ($DryRun) {
    Write-Host ("[watchdog] would restart the WeChat channel now (fails={0})" -f $state.fails)
    exit 0
}

Write-Log ("restarting WeChat channel (fails={0})" -f $state.fails)
Restart-Channel
$state.fails = 0
$state.lastRestart = (Get-Date).ToString('o')
Save-State $state
Write-Log 'restart requested'
