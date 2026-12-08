# DaFeiYu WeChat watchdog (interactive session only).
# Checks the sidecar /health; if it is down or GUI/DB is not ready, kills 8082/8083
# and lets dafeiyu.ps1 -Action wechat rebuild the channel in this desktop session.
# ASCII-only on purpose: Windows PowerShell 5.1 reads non-ASCII .ps1 as ANSI.

# Root derived from this script's location (deploy\windows\..\..), works on C: or D:.
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$Log  = Join-Path $Root 'logs\wechat-watchdog.log'

function Write-Log([string]$Message) {
    try {
        Add-Content -Path $Log -Encoding UTF8 -Value ('[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message)
    } catch { }
}

$tokenFile = Join-Path $Root 'data\wechat\control-token.txt'
if (-not (Test-Path $tokenFile)) { Write-Log 'no control-token.txt, skip'; exit 0 }
$token = (Get-Content $tokenFile -Raw).Trim()

$healthy = $false
try {
    $h = Invoke-RestMethod -Uri 'http://127.0.0.1:8082/health' -Headers @{ 'X-Sidecar-Token' = $token } -TimeoutSec 10
    $healthy = [bool]$h.ok -and [bool]$h.dbReady -and [bool]$h.guiReady
} catch {
    $healthy = $false
}

if ($healthy) { exit 0 }

Write-Log 'sidecar unhealthy -> restarting WeChat channel (8082/8083)'
foreach ($port in 8082, 8083) {
    $conn = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
    if ($conn) {
        $procId = $conn[0].OwningProcess
        Write-Log ("stop pid {0} on {1}" -f $procId, $port)
        Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
    }
}
Start-Sleep -Seconds 2
& "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass `
    -File (Join-Path $Root 'dafeiyu.ps1') -Action wechat -Quiet
Write-Log 'restart requested'
