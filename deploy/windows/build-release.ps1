#Requires -Version 5.1
<#
  大肥鱼 · 双版本安装包构建器（本地版 / 服务器版，各自可回滚）

  为什么分两套：
    本地版目标是 D:\DaFeiYu，服务器版目标是 C:\DaFeiYu。两份路径各自写死在
    源码里（dafeiyu.ps1、ops.ts、启动脚本），不混用。这样本地升级不影响服务器，
    服务器升级也不影响本地，各自留回滚点。

  产物布局（默认 D:\DaFeiYu-Setup）：
    Local\
      payload\core.7z  extra.7z  installers\  tools\
      setup\setup-installer.ps1  apply-patches.ps1
      双击安装.cmd
      RELEASE.json          <- 版本信息（版本号 / 时间 / git / 目标路径 / 回滚名）
    Server\  （同上，目标 C:\DaFeiYu）
    history\                <- 每次构建留一份 RELEASE.json，回滚时查

  用法：
    .\build-release.ps1 -Target Local          # 只构建本地版
    .\build-release.ps1 -Target Server         # 只构建服务器版
    .\build-release.ps1 -Target Both           # 两套都构建（默认）
    .\build-release.ps1 -Target Both -Version v2026.12.08-1 -SkipInstallers
#>
[CmdletBinding()]
param(
    [ValidateSet('Local', 'Server', 'Both')]
    [string]$Target = 'Both',

    [string]$Source = 'D:\DaFeiYu',
    [string]$OutRoot = 'D:\DaFeiYu-Setup',

    # 显式版本号；省略则用 v<yyyy.MM.dd>-<序号>，序号按当天已有构建递增
    [string]$Version = '',

    [string]$ExtraArchive = 'D:\DaFeiYu-extra.7z',
    [switch]$SkipInstallers,
    [switch]$ReuseCore
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Say($m) { Write-Host "[build] $m" -ForegroundColor Cyan }
function Ok($m)  { Write-Host "[ ok  ] $m" -ForegroundColor Green }

# ---------------------------------------------------------------- 0. 前置
$sevenZip = Join-Path $env:TEMP 'dafeiyu-7zr.exe'
if (-not (Test-Path $sevenZip)) {
    $candidates = @('D:\7zr.exe', (Join-Path $Source 'tmp\7zr.exe'), (Join-Path $Source 'tools\7zr.exe'))
    $found = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
    if (-not $found) { throw '找不到 7zr.exe（D:\7zr.exe 或项目 tmp\ / tools\ 下）' }
    Copy-Item $found $sevenZip -Force
}

$git = $null
$gitCmd = Get-Command git.exe -ErrorAction SilentlyContinue
if ($gitCmd) { $git = $gitCmd.Source }
elseif (Test-Path 'D:\Git\cmd\git.exe') { $git = 'D:\Git\cmd\git.exe' }

$commit = 'unknown'
$branch = 'unknown'
if ($git -and (Test-Path (Join-Path $Source '.git'))) {
    $commit = (& $git -C $Source rev-parse --short HEAD 2>$null).Trim()
    $branch = (& $git -C $Source rev-parse --abbrev-ref HEAD 2>$null).Trim()
    if (-not $commit) { $commit = 'unknown' }
    if (-not $branch) { $branch = 'unknown' }
}

$stamp = Get-Date -Format 'yyyyMMdd-HHmm'
$dayStamp = Get-Date -Format 'yyyy.MM.dd'

# ---------------------------------------------------------------- 1. 目标定义
$targets = @()
if ($Target -eq 'Local' -or $Target -eq 'Both') {
    $targets += [pscustomobject]@{
        Name = 'Local'; Root = 'D:\DaFeiYu'; OutDir = Join-Path $OutRoot 'Local'
    }
}
if ($Target -eq 'Server' -or $Target -eq 'Both') {
    $targets += [pscustomobject]@{
        Name = 'Server'; Root = 'C:\DaFeiYu'; OutDir = Join-Path $OutRoot 'Server'
    }
}

$historyDir = Join-Path $OutRoot 'history'
New-Item -ItemType Directory -Path $historyDir -Force | Out-Null

# ---------------------------------------------------------------- 2. 逐个构建
foreach ($t in $targets) {
    Say ("=== 构建 {0} 版（目标 {1}）===" -f $t.Name, $t.Root)

    $payload = Join-Path $t.OutDir 'payload'
    $instDir = Join-Path $payload 'installers'
    $toolsDir = Join-Path $payload 'tools'
    $setupDir = Join-Path $t.OutDir 'setup'
    foreach ($d in @($t.OutDir, $payload, $instDir, $toolsDir, $setupDir)) {
        New-Item -ItemType Directory -Path $d -Force | Out-Null
    }

    # --- 版本号：同一天多次构建自动递增 ---
    $ver = $Version
    if (-not $ver) {
        $prefix = "v$dayStamp-"
        $n = 1
        while (Test-Path (Join-Path $historyDir "$prefix$n.json")) { $n++ }
        $ver = "$prefix$n"
    }

    # --- core.7z ---
    $core = Join-Path $payload 'core.7z'
    if ($ReuseCore -and (Test-Path $core)) {
        Say 'core.7z 复用现有包（-ReuseCore）'
    } else {
        if (Test-Path $core) { Remove-Item $core -Force }
        Say '打包 core.7z…'
        Push-Location $Source
        & $sevenZip a -t7z -mx=1 -mmt=2 '-pDFY2026pack' '-mhe=on' $core '.' `
            '-xr!node_modules' '-xr!data\nekowhale' '-xr!.dsh\downloads' `
            '-xr!.hf-cache' '-xr!.venv' '-xr!.venv-asr' '-xr!uv-cache' '-xr!uv-python' '-xr!__pycache__' `
            '-xr!logs' '-xr!cache' '-xr!tmp' '-xr!.screenshots' '-xr!wechatauto_logs' '-xr!.pnpm-store' `
            '-xr!_installers' '-xr!tools' '-xr!.git' `
            '-x!debug.log' '-x!@AutomationLog.txt' 2>&1 | Select-Object -Last 2
        Pop-Location
    }
    Say ('core.7z = {0:N0} MB' -f ((Get-Item $core).Length / 1MB))

    # --- extra.7z ---
    $extraDst = Join-Path $payload 'extra.7z'
    if (-not (Test-Path $extraDst)) {
        if (Test-Path $ExtraArchive) { Copy-Item $ExtraArchive $extraDst -Force; Say 'extra.7z 已复制' }
        else { Say '警告：没有 extra.7z（表情库与安装包不会随包）' }
    }

    # --- 离线安装器 ---
    if (-not $SkipInstallers) {
        $downloads = @{
            'node.msi'          = 'https://npmmirror.com/mirrors/node/v22.23.5/node-v22.23.5-x64.msi'
            'python.exe'        = 'https://mirrors.huaweicloud.com/python/3.12.7/python-3.12.7-amd64.exe'
            'vc_redist.x64.exe' = 'https://aka.ms/vs/17/release/vc_redist.x64.exe'
            'OpenSSH-Win64.zip' = 'https://github.com/PowerShell/Win32-OpenSSH/releases/download/v9.5.0.0p1-Beta/OpenSSH-Win64.zip'
        }
        foreach ($name in $downloads.Keys) {
            $dst = Join-Path $instDir $name
            if (Test-Path $dst) { continue }
            $cached = Join-Path $env:TEMP $name
            if (Test-Path $cached) { Copy-Item $cached $dst -Force; continue }
            Say "下载 $name …"
            try { Invoke-WebRequest $downloads[$name] -OutFile $dst -TimeoutSec 900 }
            catch { Say "下载失败 $name : $($_.Exception.Message)"; continue }
            Copy-Item $dst $cached -Force
        }
    }

    # --- 工具与安装脚本 ---
    Copy-Item $sevenZip (Join-Path $toolsDir '7zr.exe') -Force
    Copy-Item (Join-Path $Source 'deploy\windows\setup-server.ps1') (Join-Path $setupDir 'setup-installer.ps1') -Force
    Copy-Item (Join-Path $Source 'deploy\windows\apply-patches.ps1') (Join-Path $setupDir 'apply-patches.ps1') -Force
    Copy-Item (Join-Path $Source 'deploy\windows\双击安装.cmd') (Join-Path $t.OutDir '双击安装.cmd') -Force

    # --- RELEASE.json：版本信息 + 回滚点 ---
    $release = [ordered]@{
        version     = $ver
        builtAt     = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
        buildStamp  = $stamp
        target      = $t.Name
        targetRoot  = $t.Root
        sourceGit   = $commit
        sourceBranch = $branch
        archivePassword = 'DFY2026pack'
        # 回滚目录名：安装时把旧版本移到这里，回滚时再换回来
        rollbackDir = ".rollback-$ver"
        files = @{}
    }
    Get-ChildItem $payload -File | ForEach-Object {
        $release.files[$_.Name] = [math]::Round($_.Length / 1MB, 2)
    }
    $releasePath = Join-Path $t.OutDir 'RELEASE.json'
    $release | ConvertTo-Json -Depth 5 | Set-Content -Path $releasePath -Encoding UTF8 -NoNewline

    # 留一份到 history（按版本名，便于回滚时查）
    Copy-Item $releasePath (Join-Path $historyDir "$($t.Name)-$ver.json") -Force

    $total = (Get-ChildItem $t.OutDir -Recurse -File | Measure-Object Length -Sum).Sum
    Ok ("{0} 版完成：{1}  ({2:N2} GB)  target={3}" -f $t.Name, $ver, ($total / 1GB), $t.Root)
}

Say '全部完成。安装：进入对应目录双击「双击安装.cmd」；回滚：setup-installer.ps1 -Rollback'
