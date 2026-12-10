#Requires -Version 5.1
<#
  组装一键安装包目录 DaFeiYu-Setup\
    - 重建 payload\core.7z（项目代码/配置/数据，排除 node_modules、data\nekowhale、.dsh\downloads 等大件）
    - 复用 payload\extra.7z（data\nekowhale + .dsh\downloads）
    - 下载/复制 payload\installers\ 下的离线安装器
    - 复制 setup\setup-server.ps1 与 双击安装.cmd
#>
[CmdletBinding()]
param(
    [string]$Source = 'D:\DaFeiYu',
    [string]$OutDir = 'D:\DaFeiYu-Setup',
    [string]$ExtraArchive = 'D:\DaFeiYu-extra.7z'
)

$ErrorActionPreference = 'Stop'
function Say($m) { Write-Host "[build] $m" -ForegroundColor Cyan }

$sevenZip = Join-Path $env:TEMP 'dafeiyu-7zr.exe'
if (-not (Test-Path $sevenZip)) {
    if (Test-Path 'D:\7zr.exe') { Copy-Item 'D:\7zr.exe' $sevenZip -Force }
    else { throw '找不到 7zr.exe（D:\7zr.exe）' }
}

$payload = Join-Path $OutDir 'payload'
$instDir = Join-Path $payload 'installers'
$toolsDir = Join-Path $payload 'tools'
$setupDir = Join-Path $OutDir 'setup'
foreach ($d in @($OutDir, $payload, $instDir, $toolsDir, $setupDir)) {
    New-Item -ItemType Directory -Path $d -Force | Out-Null
}

# ---- 1. 重建 core.7z -------------------------------------------------------
$core = Join-Path $payload 'core.7z'
if (Test-Path $core) { Remove-Item $core -Force }
Say '打包 core.7z（项目主体）…'
Push-Location $Source
& $sevenZip a -t7z -mx=1 -mmt=2 '-pDFY2026pack' '-mhe=on' $core '.' `
    '-xr!node_modules' '-xr!data\nekowhale' '-xr!.dsh\downloads' `
    '-xr!.hf-cache' '-xr!.venv' '-xr!.venv-asr' '-xr!uv-cache' '-xr!uv-python' '-xr!__pycache__' `
    '-xr!logs' '-xr!cache' '-xr!tmp' '-xr!.screenshots' '-xr!wechatauto_logs' '-xr!.pnpm-store' `
    '-xr!_installers' '-xr!tools' '-xr!.git' `
    '-x!debug.log' '-x!@AutomationLog.txt' 2>&1 | Select-Object -Last 2
Pop-Location
Say ('core.7z = {0:N0} MB' -f ((Get-Item $core).Length / 1MB))

# ---- 2. extra.7z -----------------------------------------------------------
$extraDst = Join-Path $payload 'extra.7z'
if (-not (Test-Path $extraDst)) {
    if (Test-Path $ExtraArchive) { Copy-Item $ExtraArchive $extraDst -Force; Say 'extra.7z 已复制' }
    else { Say '警告：没有 extra.7z（表情库与 QQ 安装包不会随包）' }
}

# ---- 3. 离线安装器 ---------------------------------------------------------
$downloads = @{
    'node.msi'          = 'https://npmmirror.com/mirrors/node/v22.23.5/node-v22.23.5-x64.msi'
    'python.exe'        = 'https://mirrors.huaweicloud.com/python/3.12.7/python-3.12.7-amd64.exe'
    'vc_redist.x64.exe' = 'https://aka.ms/vs/17/release/vc_redist.x64.exe'
    'OpenSSH-Win64.zip' = 'https://github.com/PowerShell/Win32-OpenSSH/releases/download/v9.5.0.0p1-Beta/OpenSSH-Win64.zip'
}
foreach ($name in $downloads.Keys) {
    $dst = Join-Path $instDir $name
    if (Test-Path $dst) { Say "$name 已存在"; continue }
    $src = Join-Path $env:TEMP $name
    if (Test-Path $src) { Copy-Item $src $dst -Force; Say "$name 来自缓存"; continue }
    Say "下载 $name …"
    try {
        Invoke-WebRequest $downloads[$name] -OutFile $dst -TimeoutSec 900
    } catch {
        Say "下载失败 $name : $($_.Exception.Message)"
        continue
    }
    Copy-Item $dst $src -Force
    Say ('{0} = {1:N0} MB' -f $name, ((Get-Item $dst).Length / 1MB))
}

# ---- 4. 工具与脚本 ---------------------------------------------------------
Copy-Item $sevenZip (Join-Path $toolsDir '7zr.exe') -Force
Copy-Item (Join-Path $Source 'deploy\windows\setup-server.ps1') (Join-Path $setupDir 'setup-server.ps1') -Force
# 安装时补丁：旧 payload 缺的修复在安装阶段补回去（幂等）
Copy-Item (Join-Path $Source 'deploy\windows\apply-patches.ps1') (Join-Path $setupDir 'apply-patches.ps1') -Force
Copy-Item (Join-Path $Source 'deploy\windows\双击安装.cmd') $OutDir -Force
Say 'setup 与启动器已复制'

# ---- 5. 体积汇总 -----------------------------------------------------------
$total = (Get-ChildItem $OutDir -Recurse -File | Measure-Object Length -Sum).Sum
Say ('安装包总大小 = {0:N2} GB' -f ($total / 1GB))
Get-ChildItem $payload -File | Select-Object Name, @{n='MB';e={[math]::Round($_.Length/1MB,1)}} | Format-Table -AutoSize
