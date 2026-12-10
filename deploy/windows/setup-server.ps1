#Requires -Version 5.1
<#
  大肥鱼 · 服务器一键安装（Windows Server 2016/2019/2022）

  用法：双击 DaFeiYu-Setup\双击安装.cmd，或：
        powershell -ExecutionPolicy Bypass -File setup-server.ps1

  设计目标：幂等。可以重复运行；已装好的步骤会跳过。
  目录约定：
    DaFeiYu-Setup\双击安装.cmd
    DaFeiYu-Setup\setup\setup-server.ps1
    DaFeiYu-Setup\payload\core.7z
    DaFeiYu-Setup\payload\extra.7z
    DaFeiYu-Setup\payload\installers\{node.msi,python.exe,vc_redist.x64.exe,OpenSSH-Win64.zip}
    DaFeiYu-Setup\payload\tools\7zr.exe
#>
[CmdletBinding()]
param(
    [string]$PayloadDir = (Join-Path $PSScriptRoot '..\payload'),
    [string]$Root = '',
    [string]$ArchivePassword = 'DFY2026pack',
    [switch]$SkipInstallers,
    [switch]$NoStart,
    # 回滚到指定备份目录名（如 .rollback-v2026.12.08-1）；不指定则列出可用回滚点
    [string]$Rollback = '',
    # 安装前不备份旧版本（默认会备份，用于回滚）
    [switch]$NoBackup,
    [switch]$UpgradeExisting,
    [string]$DesktopPath = '',
    # 可选：装「微信看护」任务（每 N 分钟检查一次，不健康就重启微信通道）。
    # 默认不装：重启会把微信窗口拉到前台，打断正在用电脑的人。
    [switch]$WithWeChatWatchdog,
    [int]$WatchdogMinutes = 5
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Say($m) { Write-Host "[setup] $m" -ForegroundColor Cyan }
function Ok($m)  { Write-Host "[ ok  ] $m" -ForegroundColor Green }
function Warn($m){ Write-Host "[warn ] $m" -ForegroundColor Yellow }
function Assert-ExitCode([string]$Step) {
    if ($LASTEXITCODE -ne 0) { throw "$Step 失败（退出码 $LASTEXITCODE），请检查上面的错误后重试。" }
}
function Start-Installer([string]$FilePath, [string[]]$Arguments, [string]$Name) {
    $process = Start-Process -FilePath $FilePath -ArgumentList $Arguments -Wait -PassThru
    if ($process.ExitCode -eq 1638 -and $Name -eq 'VC++ 运行库') { Ok '已存在其他版本的 VC++ 运行库'; return }
    if ($process.ExitCode -notin @(0, 3010)) { throw "$Name 安装失败（退出码 $($process.ExitCode)）。" }
    if ($process.ExitCode -eq 3010) { Warn "$Name 要求重启电脑；如果后续验证失败，请重启后重试。" }
}

# 在提权前保存当前用户桌面；提升到不同管理员账户时不能写错桌面。
if (-not $DesktopPath) { $DesktopPath = [Environment]::GetFolderPath('Desktop') }
if (-not $Root -and -not $Rollback) {
    Add-Type -AssemblyName System.Windows.Forms
    $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
    $dialog.Description = '请选择大肥鱼的安装目录（建议选择一个新的空文件夹）'
    $dialog.ShowNewFolderButton = $true
    if ($dialog.ShowDialog() -ne [System.Windows.Forms.DialogResult]::OK) {
        Write-Host '已取消安装。'
        exit 1
    }
    $Root = $dialog.SelectedPath
}

# ---------------------------------------------------------------- 0. 管理员
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Warn '需要管理员权限，正在重新以管理员启动…'
    $args = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"")
    if ($PayloadDir) { $args += @('-PayloadDir', "`"$([System.IO.Path]::GetFullPath($PayloadDir))`"") }
    if ($Root) { $args += @('-Root', "`"$Root`"") }
    if ($DesktopPath) { $args += @('-DesktopPath', "`"$DesktopPath`"") }
    if ($ArchivePassword) { $args += @('-ArchivePassword', "`"$ArchivePassword`"") }
    if ($Rollback) { $args += @('-Rollback', "`"$Rollback`"") }
    if ($NoBackup) { $args += '-NoBackup' }
    if ($UpgradeExisting) { $args += '-UpgradeExisting' }
    if ($WithWeChatWatchdog) { $args += @('-WithWeChatWatchdog', '-WatchdogMinutes', "$WatchdogMinutes") }
    if ($SkipInstallers) { $args += '-SkipInstallers' }
    if ($NoStart) { $args += '-NoStart' }
    $elevated = Start-Process powershell.exe -Verb RunAs -ArgumentList $args -Wait -PassThru
    exit $elevated.ExitCode
}

$PayloadDir = [System.IO.Path]::GetFullPath($PayloadDir)
Say "payload: $PayloadDir"

$sevenZip = Join-Path $PayloadDir 'tools\7zr.exe'
if (-not (Test-Path $sevenZip)) { throw "找不到 7zr.exe：$sevenZip" }

# ---------------------------------------------------------------- 0.5 目标目录
if (-not $Root) {
    # 版本包自带 RELEASE.json 声明目标（本地版 D:\、服务器版 C:\），优先用它；
    # 没有则按当前机器是否有 D 盘推断（兼容老包）。
    $relFile = Join-Path (Split-Path $PayloadDir -Parent) 'RELEASE.json'
    if (Test-Path $relFile) {
        try {
            $rel = Get-Content $relFile -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($rel.targetRoot) { $Root = $rel.targetRoot }
        } catch { Warn "RELEASE.json 解析失败，按磁盘推断" }
    }
    if (-not $Root) {
        if (Test-Path 'D:\') { $Root = 'D:\DaFeiYu' } else { $Root = 'C:\DaFeiYu' }
    }
}
$Root = [System.IO.Path]::GetFullPath($Root).TrimEnd('\')
if ($Root -eq [System.IO.Path]::GetPathRoot($Root).TrimEnd('\')) { throw '不能将安装目录设为磁盘根目录。' }
if ($Root.Contains("'")) { throw '安装路径不能包含单引号，请选择其他目录。' }
Say "目标目录: $Root"
$parent = Split-Path $Root -Parent
if (-not (Test-Path -LiteralPath $parent -PathType Container)) { throw "父目录不存在：$parent" }
if (-not $Rollback -and -not (Test-Path -LiteralPath (Join-Path $PayloadDir 'core.7z') -PathType Leaf)) {
    throw '安装包缺少 core.7z，未对目标目录进行更改。'
}

# ---------------------------------------------------------------- 0.6 回滚
# 备份规则：安装前把整个旧目录改名成 .rollback-<版本>（同盘 rename，秒级且完整）。
# 回滚规则：停服务 → 当前目录改名 .broken-<时间> → 备份目录改回 $Root → 重启服务。
if ($Rollback) {
    $bak = Join-Path $parent $Rollback
    if (-not (Test-Path $bak)) {
        $avail = @(Get-ChildItem $parent -Directory -Force -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -like '.rollback-*' } | Select-Object -ExpandProperty Name)
        throw "回滚点不存在：$bak`n可用回滚点：`n  " + ($avail -join "`n  ")
    }
    Say "回滚：$bak -> $Root"
    # 停服务，避免文件占用
    foreach ($tn in @('DaFeiYu','DaFeiYu-DSH','DaFeiYu-WeChat','DaFeiYu-WeChat-Watchdog')) {
        schtasks /end /tn $tn 2>&1 | Out-Null
    }
    if (Test-Path $Root) {
        $broken = Join-Path $parent (".broken-" + (Get-Date -Format 'yyyyMMdd-HHmmss'))
        Rename-Item $Root $broken
        Warn "当前版本已移到 $broken（确认回滚成功后可手动删除）"
    }
    Rename-Item $bak $Root
    Ok "已回滚到 $Rollback"
    schtasks /run /tn DaFeiYu 2>&1 | Out-Null
    Write-Host '回滚完成，服务已拉起。' -ForegroundColor Green
    exit 0
}

# 安装前备份旧版本
$relForBackup = Join-Path (Split-Path $PayloadDir -Parent) 'RELEASE.json'
$backupName = '.rollback-before-' + (Get-Date -Format 'yyyyMMdd-HHmmss')
if (Test-Path $relForBackup) {
    try { $backupName = '.rollback-' + ((Get-Content $relForBackup -Raw -Encoding UTF8 | ConvertFrom-Json).version) }
    catch { }
}
if (Test-Path -LiteralPath $Root) {
    $old = Get-ChildItem -LiteralPath $Root -Force | Select-Object -First 1
    if ($old) {
        if (-not $UpgradeExisting -or $NoBackup -or -not (Test-Path -LiteralPath (Join-Path $Root 'dafeiyu.ps1') -PathType Leaf)) {
            throw '目标目录非空。为保护已有文件，请选择空目录；升级已有大肥鱼需显式指定 -UpgradeExisting，并先备份个人数据。'
        }
        $bak = Join-Path $parent $backupName
        if (Test-Path -LiteralPath $bak) { throw "备份目录已存在，拒绝覆盖：$bak" }
        Say "备份旧版本 -> $bak"
        foreach ($tn in @('DaFeiYu','DaFeiYu-DSH','DaFeiYu-WeChat','DaFeiYu-WeChat-Watchdog')) {
            schtasks /end /tn $tn 2>&1 | Out-Null
        }
        Rename-Item $Root $bak
        Ok "旧版本已备份（回滚命令：setup-installer.ps1 -Rollback $backupName）"
    }
}

New-Item -ItemType Directory -Path $Root -Force | Out-Null

# ---------------------------------------------------------------- 2. 解压
# payload 的 7z 是带口令 + 头加密的（build-installer.ps1 用 -pDFY2026pack -mhe=on 打的）。
# 以前这里不传 -p：7zr 会停在「Enter password」等人输入，无人值守安装就卡死/失败。
function Expand-Payload($archive) {
    if (-not (Test-Path $archive)) { Warn "缺少 $archive，跳过"; return }
    Say ("解压 " + (Split-Path $archive -Leaf))
    if ($ArchivePassword) {
        & $sevenZip x $archive "-o$Root" -y "-p$ArchivePassword" | Out-Null
    } else {
        & $sevenZip x $archive "-o$Root" -y | Out-Null
    }
    if ($LASTEXITCODE -ne 0) {
        throw "解压失败：$archive (exit $LASTEXITCODE)。若口令不对，用 -ArchivePassword <打包时用的口令> 重跑（build-installer.ps1 默认 DFY2026pack）。"
    }
}

Expand-Payload (Join-Path $PayloadDir 'core.7z')
Expand-Payload (Join-Path $PayloadDir 'extra.7z')

$launcher = Join-Path $Root 'dafeiyu.ps1'
if (-not (Test-Path $launcher)) { throw "解压后仍找不到 dafeiyu.ps1，检查 payload" }
Ok '代码与数据已就位'

# 未选择个人资料时，生成最小默认人设，供面板与通道共同读取。
$personaFile = Join-Path $Root 'config\persona\dafeiyu.persona.md'
if (-not (Test-Path -LiteralPath $personaFile)) {
    New-Item -ItemType Directory -Path (Split-Path $personaFile) -Force | Out-Null
    $defaultPersona = "# 大肥鱼`r`n`r`n## 角色`r`n`r`n你是大肥鱼，回答自然、准确，遇到不确定的事情如实说明。`r`n`r`n## 边界（硬约束）`r`n`r`n保护隐私，不擅自发布消息，不虚构已经完成的操作。`r`n"
    [IO.File]::WriteAllText($personaFile, $defaultPersona, (New-Object Text.UTF8Encoding($false)))
}

# ---------------------------------------------------------------- 3. 路径改写
# 包内可能仍写着 d:\DaFeiYu / d:/DaFeiYu；统一改成实际根目录
# （含 JSON 的 d:\\DaFeiYu 与 YAML 的 d:/DaFeiYu 两种写法）。
Say '改写包内的项目路径引用…'
$rootEscaped = $Root.Replace('\', '\\')
$rootSlash = $Root.Replace('\', '/')
$sourceRoots = @('D:\DaFeiYu')
$sourceRelease = Join-Path (Split-Path $PayloadDir -Parent) 'RELEASE.json'
if (Test-Path -LiteralPath $sourceRelease) {
    $sourceInfo = Get-Content -LiteralPath $sourceRelease -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($sourceInfo.sourceRoot) { $sourceRoots += [string]$sourceInfo.sourceRoot }
}
$sourceRoots = @($sourceRoots | Select-Object -Unique)
$pathPatterns = @()
foreach ($sourceRoot in $sourceRoots) {
    $raw = $sourceRoot.TrimEnd('\')
    if (-not $raw) { continue }
    $pathPatterns += [regex]::Escape($raw.Replace('\', '\\'))
    $pathPatterns += [regex]::Escape($raw)
    $pathPatterns += [regex]::Escape($raw.Replace('\', '/'))
}
$pathPattern = (($pathPatterns | Select-Object -Unique) | Sort-Object Length -Descending) -join '|'
$changed = 0
$exts = @('.ps1', '.psm1', '.json', '.yml', '.yaml', '.ts', '.js', '.md', '.cmd', '.bat', '.tsx')
Get-ChildItem $Root -Recurse -File -ErrorAction SilentlyContinue |
    Where-Object {
        $exts -contains $_.Extension.ToLower() -and
        $_.FullName -notmatch '\\node_modules\\|\\\.git\\|\\logs\\' -and
        $_.FullName -notmatch '\\\.dsh\\sessions\\|\\\.dsh\\storages\\session_projcache\\|\\data\\archive\\|\\data\\memory\\' -and
        $_.Length -lt 4MB
    } |
    ForEach-Object {
        $originalBytes = [System.IO.File]::ReadAllBytes($_.FullName)
        $hadBom = ($originalBytes.Length -ge 3 -and $originalBytes[0] -eq 0xEF -and $originalBytes[1] -eq 0xBB -and $originalBytes[2] -eq 0xBF)
        $t = [System.IO.File]::ReadAllText($_.FullName, [System.Text.Encoding]::UTF8)
        $n = [regex]::Replace($t, $pathPattern, [System.Text.RegularExpressions.MatchEvaluator]{
            param($m)
            if ($m.Value.Contains('\\')) { return $rootEscaped }
            if ($m.Value.Contains('/')) { return $rootSlash }
            return $Root
        }, [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
        if ($n -ne $t) {
            [System.IO.File]::WriteAllText($_.FullName, $n, (New-Object System.Text.UTF8Encoding($hadBom)))
            $script:changed++
        }
    }
Ok "路径改写完成（$changed 个文件）"

# dafeiyu.ps1 是含中文的脚本：必须 UTF-8 BOM，否则 PS5.1 解析失败
$bytes = [System.IO.File]::ReadAllBytes($launcher)
$hasBom = ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)
if (-not $hasBom) {
    $text = [System.IO.File]::ReadAllText($launcher, [System.Text.Encoding]::UTF8)
    [System.IO.File]::WriteAllText($launcher, $text, (New-Object System.Text.UTF8Encoding($true)))
    Ok 'dafeiyu.ps1 已补写 UTF-8 BOM'
}

# ---------------------------------------------------------------- 3.5 安装时补丁
# payload 里的代码是构建时的快照；旧安装包缺的修复（例如 2026-12-08 的面板 NapCat
# 凭据 bug）在这里补回去，避免「重装一次、旧 bug 又回来了」。脚本幂等，已修复会跳过。
$patchScript = Join-Path $PSScriptRoot 'apply-patches.ps1'
if (Test-Path $patchScript) {
    Say '应用安装时补丁…'
    & $patchScript -Root $Root
    if (-not $?) { throw '安装时补丁失败，见上面的 [patch]/[warn] 输出' }
} else {
    Warn "缺少 apply-patches.ps1（$PSScriptRoot），跳过安装时补丁"
}

# ---------------------------------------------------------------- 4. 完整性
icacls $Root /setintegritylevel "(OI)(CI)M" /T | Out-Null
icacls (Join-Path $Root 'napcat-shell') /setintegritylevel "(OI)(CI)M" /T 2>$null | Out-Null
Ok '完整性级别 = Medium'

# ---------------------------------------------------------------- 5. 运行库
if (-not $SkipInstallers) {
    $inst = Join-Path $PayloadDir 'installers'

    if (-not (Test-Path 'C:\Program Files\nodejs\node.exe')) {
        $msi = Join-Path $inst 'node.msi'
        if (-not (Test-Path $msi)) { throw '缺少 node.msi，无法安装 Node.js。' }
        Say '安装 Node.js…'
        Start-Installer 'msiexec.exe' @('/i', "`"$msi`"", '/qn', '/norestart') 'Node.js'
    } else { Ok 'Node.js 已存在，稍后检查版本' }

    if (-not (Test-Path 'C:\Program Files\Python312\python.exe')) {
        $py = Join-Path $inst 'python.exe'
        if (-not (Test-Path $py)) { throw '缺少 Python 安装器，无法安装 Python 3.12。' }
        Say '安装 Python 3.12…'
        Start-Installer $py @('/quiet', 'InstallAllUsers=1', 'PrependPath=1', 'Include_pip=1', 'TargetDir="C:\Program Files\Python312"') 'Python'
    } else { Ok 'Python 已存在，稍后检查版本' }

    $vc = Join-Path $inst 'vc_redist.x64.exe'
    if (-not (Test-Path $vc)) { throw '缺少 VC++ 运行库安装器。' }
    Say '安装 VC++ 运行库…'
    Start-Installer $vc @('/install', '/quiet', '/norestart') 'VC++ 运行库'
}

$env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
$nodeExe = 'C:\Program Files\nodejs\node.exe'
$npmCmd  = 'C:\Program Files\nodejs\npm.cmd'
$pyExe   = 'C:\Program Files\Python312\python.exe'
if (-not (Test-Path $nodeExe) -or -not (Test-Path $npmCmd)) { throw 'Node.js/npm 未就绪，无法继续。' }
if (-not (Test-Path $pyExe)) { throw 'Python 3.12 未就绪，无法继续。' }
$nodeVersion = & $nodeExe --version
Assert-ExitCode 'Node.js 检测'
if ($nodeVersion -notmatch '^v22\.') { throw "需要 Node.js 22，检测到 $nodeVersion；请使用兼容版本后重试。" }
& $pyExe -c 'import sys; sys.exit(0 if sys.version_info[:2] == (3, 12) else 1)'
Assert-ExitCode 'Python 3.12 检测'
& $pyExe -m pip --version
Assert-ExitCode 'Python pip 检测'

# ---------------------------------------------------------------- 6. npm
# 仅对本次安装设置镜像，不修改用户的全局 npm 配置。
$env:npm_config_registry = 'https://registry.npmmirror.com'
$env:npm_config_production = 'false'
foreach ($p in @('dafeiyu-router', 'dafeiyu-qq', 'dafeiyu-wechat', 'dafeiyu-panel', 'dafeiyu-panel\web')) {
    $dir = Join-Path $Root "packages\$p"
    if (-not (Test-Path (Join-Path $dir 'package.json'))) { throw "安装包缺少组件：$p" }
    Say "检查并安装 $p 依赖"
    & $npmCmd install --prefix $dir --include=dev --no-audit --no-fund --loglevel=error
    Assert-ExitCode "npm $p"
}
$napcatDir = Join-Path $Root 'napcat-shell'
if (-not (Test-Path (Join-Path $napcatDir 'package.json'))) { throw '安装包缺少 napcat-shell，QQ 通道无法使用。' }
& $npmCmd install --prefix $napcatDir --include=dev --no-audit --no-fund --loglevel=error
Assert-ExitCode 'npm napcat-shell'
Say '构建控制面板前端'
& $npmCmd --prefix (Join-Path $Root 'packages\dafeiyu-panel\web') run build
Assert-ExitCode '面板前端构建'

# profile 的原始依赖来自上游；再覆盖构建时保存的本地插件，保留本项目修复。
$profile = Join-Path $Root '.dsh\profiles\web'
$pluginArchive = Join-Path $PayloadDir 'bili-plugin.7z'
if (-not (Test-Path (Join-Path $profile 'package.json'))) {
    throw '安装包缺少 DSH Web profile，请重新构建完整安装包。'
}
Say '安装 DSH Web profile 依赖'
& $npmCmd install --prefix $profile --include=dev --no-audit --no-fund --loglevel=error
Assert-ExitCode 'DSH Web profile 依赖安装'
$pluginDir = Join-Path $profile 'node_modules\dsh-bili-scroll'
if (-not (Test-Path (Join-Path $pluginDir 'package.json'))) { throw 'DSH B 站插件未安装。' }
if (Test-Path -LiteralPath $pluginArchive -PathType Leaf) {
    & $sevenZip x $pluginArchive "-o$pluginDir" -y "-p$ArchivePassword" | Out-Null
    Assert-ExitCode '恢复本项目 B 站插件快照'
} else {
    Warn '旧版安装包没有本地插件快照，只能使用上游插件；本项目的插件修改不会自动恢复。'
}

# ---------------------------------------------------------------- 7. Python 依赖
$env:PYTHONUTF8 = '1'
Say '检查并安装微信 sidecar 依赖'
& $pyExe -m pip install --disable-pip-version-check -r (Join-Path $Root 'packages\dafeiyu-wechat\sidecar\requirements.txt') -i https://pypi.tuna.tsinghua.edu.cn/simple
Assert-ExitCode '微信 Python 依赖安装'
& $pyExe -c 'import importlib.util, sys; sys.exit(0 if importlib.util.find_spec("wechatauto") else 1)'
Assert-ExitCode '微信 Python 依赖检测'

$venv = Join-Path $Root '.dsh\bili-duty\.venv'
$vpy = Join-Path $venv 'Scripts\python.exe'
if (-not (Test-Path $vpy)) {
    Say '创建 bili-duty Python 环境'
    & $pyExe -m venv $venv
    Assert-ExitCode '创建 bili-duty Python 环境'
}
& $vpy -m pip install --disable-pip-version-check 'mcp==1.30.0' httpx bilibili-api-python -i https://pypi.tuna.tsinghua.edu.cn/simple
Assert-ExitCode 'B 站 Python 依赖安装'
& $vpy -c 'from mcp.server.fastmcp import FastMCP; import httpx, bilibili_api'
Assert-ExitCode 'B 站 Python 依赖检测'

# 只有服务器版才安装 SSH 和注册机器级开机任务；普通电脑不改变这些系统设置。
$releaseTarget = 'Local'
$releaseFile = Join-Path (Split-Path $PayloadDir -Parent) 'RELEASE.json'
if (Test-Path $releaseFile) {
    $releaseData = Get-Content $releaseFile -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($releaseData.target -eq 'Server') { $releaseTarget = 'Server' }
}

# ---------------------------------------------------------------- 8. OpenSSH
if ($releaseTarget -eq 'Server') {
$sshd = Get-Service sshd -ErrorAction SilentlyContinue
if (-not $sshd) {
    $zip = Join-Path $PayloadDir 'installers\OpenSSH-Win64.zip'
    if (Test-Path $zip) {
        Say '离线安装 OpenSSH Server…'
        if (-not (Test-Path 'C:\osh')) { Expand-Archive $zip 'C:\osh' -Force }
        & powershell -NoProfile -ExecutionPolicy Bypass -File 'C:\osh\OpenSSH-Win64\install-sshd.ps1' 2>&1 | Out-Null
    } else { Warn '缺少 OpenSSH-Win64.zip，SSH 隧道不可用（面板仍可用 PsExec/RDP）' }
}
if (Get-Service sshd -ErrorAction SilentlyContinue) {
    Set-Service sshd -StartupType Automatic
    Start-Service sshd -ErrorAction SilentlyContinue
    Ok 'sshd 已启动'
}
}

# ---------------------------------------------------------------- 9. 计划任务
$startPs1 = Join-Path $Root 'dafeiyu.ps1'
$dshBin = 'C:\Program Files\nodejs\node_modules\@deepseek-ai\dsh\lib\bin.js'
if (-not (Test-Path $dshBin)) {
    Say '安装机器级 DSH（Program Files，任何账号都能解析）'
    & $npmCmd install -g '@deepseek-ai/dsh@0.2.2-rc.5' --prefix 'C:\Program Files\nodejs' --registry=https://registry.npmmirror.com --no-audit --no-fund
    Assert-ExitCode 'DSH 安装'
}
if (-not (Test-Path $dshBin)) { throw 'DSH 安装后仍未找到入口。' }

if ($releaseTarget -eq 'Server') {
$dshStarter = Join-Path $Root 'deploy\windows\start-dsh.ps1'
$starterBody = @"
`$env:DSH_HOME = '$Root\.dsh'
Set-Location '$Root'
`$node = 'C:\Program Files\nodejs\node.exe'
`$bin  = '$dshBin'
& `$node `$bin web --no-open *> '$Root\logs\dsh.out.log'
"@
New-Item -ItemType Directory -Path (Split-Path $dshStarter) -Force | Out-Null
[System.IO.File]::WriteAllText($dshStarter, $starterBody, (New-Object System.Text.UTF8Encoding($true)))

schtasks /create /tn DaFeiYu /tr "powershell -NoProfile -ExecutionPolicy Bypass -File `"$startPs1`" -Action start -Quiet" /sc onstart /ru SYSTEM /rl HIGHEST /f 2>&1 | Out-Null
schtasks /create /tn DaFeiYu-DSH /tr "powershell -NoProfile -ExecutionPolicy Bypass -File `"$dshStarter`"" /sc onstart /ru SYSTEM /rl HIGHEST /f 2>&1 | Out-Null
Ok '计划任务已注册（DaFeiYu / DaFeiYu-DSH）'

# 微信通道必须在「已登录的交互桌面会话」里跑：UIA 看不到别的 session 的窗口。
# 开机任务（SYSTEM，session 0）会跳过微信（见 dafeiyu.ps1 的 session 0 判断），
# 由登录任务在用户登录后补齐。
# 看护任务（DaFeiYu-WeChat-Watchdog）默认**不装**：它每 N 分钟检查一次，
# 真重启起来会把微信窗口拉到前台、打断正在用电脑的人。需要时用
# -WithWeChatWatchdog 打开，或事后跑 deploy\windows\wechat-watchdog.ps1 -Install。
$wechatRun = Join-Path $Root 'deploy\windows\wechat-run.cmd'
$wechatWatchdog = Join-Path $Root 'deploy\windows\wechat-watchdog.ps1'
if ((Test-Path $wechatRun) -and (Test-Path $wechatWatchdog)) {
    try {
        $action = New-ScheduledTaskAction -Execute $wechatRun -WorkingDirectory $Root
        $trigger = New-ScheduledTaskTrigger -AtLogOn -User 'Administrator'
        $principal = New-ScheduledTaskPrincipal -UserId 'Administrator' -LogonType Interactive -RunLevel Highest
        $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew
        Register-ScheduledTask -TaskName 'DaFeiYu-WeChat' -Action $action -Trigger $trigger -Principal $principal -Settings $settings `
            -Description '登录后在交互桌面会话拉起微信 sidecar(8082)/适配器(8083)：UIA 不能跨 session' -Force | Out-Null
        Ok '微信计划任务已注册（DaFeiYu-WeChat）'

        if ($WithWeChatWatchdog) {
            Say ("安装微信看护任务（可选，每 {0} 分钟）…" -f $WatchdogMinutes)
            & $wechatWatchdog -Install -IntervalMinutes $WatchdogMinutes
            if (-not $?) { Warn '微信看护任务注册失败，可用 wechat-watchdog.ps1 -Install 手工重试' }
            else { Ok '微信看护任务已启用（DaFeiYu-WeChat-Watchdog）' }
        } else {
            $stale = Get-ScheduledTask -TaskName 'DaFeiYu-WeChat-Watchdog' -ErrorAction SilentlyContinue
            if ($stale) {
                & $wechatWatchdog -Uninstall
                Ok '已移除旧的微信看护任务（本版默认不启用）'
            } else {
                Ok '微信看护任务未启用（可选；-WithWeChatWatchdog 打开）'
            }
        }
    } catch {
        Warn "微信计划任务注册失败：$($_.Exception.Message)（登录后可手工跑 deploy\windows\wechat-run.cmd）"
    }
} else {
    Warn '缺少 wechat-run.cmd / wechat-watchdog.ps1，跳过微信计划任务'
}
}

# ---------------------------------------------------------------- 10. 桌面快捷方式
$desk = $DesktopPath
if (-not (Test-Path -LiteralPath $desk -PathType Container)) { throw "无法找到用户桌面：$desk" }
if (Test-Path $desk) {
    $ws = New-Object -ComObject WScript.Shell
    function New-Lnk($name, $target, $wd, $desc, $arguments = '') {
        $p = Join-Path $desk $name
        if (Test-Path -LiteralPath $p) {
            $base = [IO.Path]::GetFileNameWithoutExtension($name)
            $extension = [IO.Path]::GetExtension($name)
            $number = 2
            do { $p = Join-Path $desk ("{0} ({1}){2}" -f $base, $number, $extension); $number++ } while (Test-Path -LiteralPath $p)
            Warn "桌面已有同名文件，改为创建：$p"
        }
        $s = $ws.CreateShortcut($p)
        $s.TargetPath = $target
        if ($wd) { $s.WorkingDirectory = $wd }
        if ($desc) { $s.Description = $desc }
        if ($arguments) { $s.Arguments = $arguments }
        $s.Save()
    }
    function New-Url($name, $url) {
        $path = Join-Path $desk $name
        if (Test-Path -LiteralPath $path) { Warn "桌面已有 $name，未覆盖"; return }
        [System.IO.File]::WriteAllText($path, "[InternetShortcut]`r`nURL=$url`r`n", [System.Text.Encoding]::ASCII)
    }

    $qq = Join-Path $Root '.dsh\downloads\qq-rescue-2026-12-05\QQ_9.9.35_260902_x64_01.exe'
    if (Test-Path $qq) { New-Lnk 'QQ-9.9.35-install.lnk' $qq (Split-Path $qq) 'QQ 9.9.35.52892 - do not upgrade' }
    $wx = Join-Path $Root '_installers\WeChatWin_4.2.1.exe'
    if (Test-Path $wx) { New-Lnk 'WeChat-4.2.1-install.lnk' $wx (Split-Path $wx) 'WeChat 4.2.1' }
    $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $startArgs = "-NoProfile -ExecutionPolicy Bypass -File `"$launcher`" -Action start"
    New-Lnk '大肥鱼 启动.lnk' $powershell $Root '启动大肥鱼' $startArgs
    New-Url 'DaFeiYu-Panel.url' 'http://127.0.0.1:8790'
    New-Lnk 'DaFeiYu-folder.lnk' $Root $Root 'DaFeiYu root'
    Ok '桌面快捷方式已创建'
}

# ---------------------------------------------------------------- 11. 启动
if (-not $NoStart -and $releaseTarget -eq 'Server') {
    Say '启动服务…'
    schtasks /run /tn DaFeiYu 2>&1 | Out-Null
    schtasks /run /tn DaFeiYu-DSH 2>&1 | Out-Null
    Start-Sleep -Seconds 45

    # DSH token → 快捷方式
    $log = Join-Path $Root 'logs\dsh.out.log'
    if (Test-Path $log) {
        $m = Select-String -Path $log -Pattern 'dsh web:\s*(\S+)' | Select-Object -Last 1
        if ($m) {
            New-Url 'DaFeiYu-DSH.url' $m.Matches[0].Groups[1].Value
            Ok ('DSH: ' + $m.Matches[0].Groups[1].Value)
        }
    }

    foreach ($p in 8787, 8790, 3080) {
        $up = [bool](Get-NetTCPConnection -State Listen -LocalPort $p -ErrorAction SilentlyContinue)
        if ($up) { Ok "端口 $p 监听中" } else { Warn "端口 $p 未监听，看 $Root\logs" }
    }
}

Write-Host ''
Write-Host '================ 安装完成 ================' -ForegroundColor Green
Write-Host "项目目录 : $Root"
Write-Host "日志目录 : $Root\logs"
Write-Host ''
Write-Host '接下来：在当前用户桌面双击「大肥鱼 启动」。' -ForegroundColor Yellow
Write-Host 'QQ / 微信客户端、扫码登录与模型密钥需要按实际情况完成；这些无法由安装器代替。'
Write-Host '安装包中的 npm / Python 包需要联网下载。'
Write-Host ''
