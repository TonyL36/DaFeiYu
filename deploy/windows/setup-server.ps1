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
    [switch]$NoBackup
)

$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'

function Say($m) { Write-Host "[setup] $m" -ForegroundColor Cyan }
function Ok($m)  { Write-Host "[ ok  ] $m" -ForegroundColor Green }
function Warn($m){ Write-Host "[warn ] $m" -ForegroundColor Yellow }

# ---------------------------------------------------------------- 0. 管理员
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Warn '需要管理员权限，正在重新以管理员启动…'
    $args = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"")
    if ($PayloadDir) { $args += @('-PayloadDir', "`"$PayloadDir`"") }
    if ($ArchivePassword) { $args += @('-ArchivePassword', "`"$ArchivePassword`"") }
    Start-Process powershell.exe -Verb RunAs -ArgumentList $args
    exit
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
Say "目标目录: $Root"
$parent = Split-Path $Root -Parent
if (-not (Test-Path $parent)) { throw "父目录不存在：$parent（先确认盘符）" }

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
if (-not $NoBackup -and (Test-Path $Root)) {
    $old = Get-ChildItem $Root -Force -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($old) {
        $bak = Join-Path $parent $backupName
        if (Test-Path $bak) { Remove-Item $bak -Recurse -Force }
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

# ---------------------------------------------------------------- 3. 路径改写
# 包内可能仍写着 d:\DaFeiYu / d:/DaFeiYu；统一改成实际根目录
# （含 JSON 的 d:\\DaFeiYu 与 YAML 的 d:/DaFeiYu 两种写法）。
Say '改写包内的 D:\DaFeiYu 引用…'
$rootEscaped = $Root.Replace('\', '\\')
$rootSlash = $Root.Replace('\', '/')
$changed = 0
$exts = @('.ps1', '.psm1', '.json', '.yml', '.yaml', '.ts', '.js', '.md', '.cmd', '.bat', '.tsx')
Get-ChildItem $Root -Recurse -File -ErrorAction SilentlyContinue |
    Where-Object {
        $exts -contains $_.Extension.ToLower() -and
        $_.FullName -notmatch '\\node_modules\\|\\\.git\\|\\logs\\' -and
        $_.Length -lt 4MB
    } |
    ForEach-Object {
        $t = [System.IO.File]::ReadAllText($_.FullName, [System.Text.Encoding]::UTF8)
        $n = [regex]::Replace($t, '(?i)d:\\\\dafeiyu', [System.Text.RegularExpressions.MatchEvaluator]{ param($m) $rootEscaped })
        $n = [regex]::Replace($n, '(?i)d:\\dafeiyu', [System.Text.RegularExpressions.MatchEvaluator]{ param($m) $Root })
        $n = [regex]::Replace($n, '(?i)d:/dafeiyu', [System.Text.RegularExpressions.MatchEvaluator]{ param($m) $rootSlash })
        if ($n -ne $t) {
            [System.IO.File]::WriteAllText($_.FullName, $n, (New-Object System.Text.UTF8Encoding($false)))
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
        if (Test-Path $msi) { Say '安装 Node.js…'; Start-Process msiexec.exe -ArgumentList '/i', "`"$msi`"", '/qn', '/norestart' -Wait }
        else { Warn '缺少 node.msi' }
    } else { Ok 'Node.js 已存在' }

    if (-not (Test-Path 'C:\Program Files\Python312\python.exe')) {
        $py = Join-Path $inst 'python.exe'
        if (Test-Path $py) {
            Say '安装 Python 3.12…'
            Start-Process $py -ArgumentList '/quiet', 'InstallAllUsers=1', 'PrependPath=1', 'Include_pip=1' -Wait
        } else { Warn '缺少 python.exe 安装器' }
    } else { Ok 'Python 已存在' }

    $vc = Join-Path $inst 'vc_redist.x64.exe'
    if (Test-Path $vc) { Say '安装 VC++ 运行库…'; Start-Process $vc -ArgumentList '/install', '/quiet', '/norestart' -Wait }
}

$env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
$nodeExe = 'C:\Program Files\nodejs\node.exe'
$npmCmd  = 'C:\Program Files\nodejs\npm.cmd'
$pyExe   = 'C:\Program Files\Python312\python.exe'
if (-not (Test-Path $nodeExe)) { throw 'Node.js 未就绪，无法继续' }

# ---------------------------------------------------------------- 6. npm
$env:npm_config_registry = 'https://registry.npmmirror.com'
& $npmCmd config set registry https://registry.npmmirror.com --location=global 2>&1 | Out-Null
foreach ($p in @('dafeiyu-router', 'dafeiyu-qq', 'dafeiyu-wechat', 'dafeiyu-panel', 'dafeiyu-panel\web')) {
    $dir = Join-Path $Root "packages\$p"
    if (-not (Test-Path (Join-Path $dir 'package.json'))) { continue }
    if (Test-Path (Join-Path $dir 'node_modules')) { Ok "$p 依赖已存在"; continue }
    Say "npm install $p"
    Push-Location $dir
    & $npmCmd install --no-audit --no-fund --loglevel=error 2>&1 | Select-Object -Last 2
    Pop-Location
}

# napcat-shell 也有自己的依赖（ws / express）。缺了它 NapCat 注入会“成功但静默退出”，
# 表现为 hook DLL 已加载、6099 却不监听、napcat-shell\logs 为空。
$napcatDir = Join-Path $Root 'napcat-shell'
if ((Test-Path (Join-Path $napcatDir 'package.json')) -and -not (Test-Path (Join-Path $napcatDir 'node_modules'))) {
    Say 'npm install napcat-shell'
    Push-Location $napcatDir
    & $npmCmd install --no-audit --no-fund --loglevel=error 2>&1 | Select-Object -Last 2
    Pop-Location
} elseif (Test-Path (Join-Path $napcatDir 'node_modules')) { Ok 'napcat-shell 依赖已存在' }

# ---------------------------------------------------------------- 7. Python 依赖
if (Test-Path $pyExe) {
    $env:PYTHONUTF8 = '1'
    Say 'pip install 微信 sidecar 依赖'
    & $pyExe -m pip install --disable-pip-version-check -q -r (Join-Path $Root 'packages\dafeiyu-wechat\sidecar\requirements.txt') -i https://pypi.tuna.tsinghua.edu.cn/simple 2>&1 | Select-Object -Last 3

    $venv = Join-Path $Root '.dsh\bili-duty\.venv'
    if (-not (Test-Path (Join-Path $venv 'Scripts\python.exe'))) {
        Say '创建 bili-duty venv'
        & $pyExe -m venv $venv
        $vpy = Join-Path $venv 'Scripts\python.exe'
        # 必须钉 mcp 1.x：mcp_server.py 用的是 1.x 的 `from mcp.server.fastmcp import FastMCP`，
        # 装到 2.x 会 ModuleNotFoundError，插件只查 import 还会报 venvReady 假绿；
        # httpx 是 bilibili-api 的请求库，缺了收藏/搜索会报「缺请求库」。
        & $vpy -m pip install --disable-pip-version-check -q 'mcp==1.30.0' httpx bilibili-api-python -i https://pypi.tuna.tsinghua.edu.cn/simple 2>&1 | Select-Object -Last 2
    } else { Ok 'bili-duty venv 已存在' }
}

# ---------------------------------------------------------------- 8. OpenSSH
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

# ---------------------------------------------------------------- 9. 计划任务
$startPs1 = Join-Path $Root 'dafeiyu.ps1'
$dshBin = 'C:\Program Files\nodejs\node_modules\@deepseek-ai\dsh\lib\bin.js'
if (-not (Test-Path $dshBin)) {
    Say '安装机器级 DSH（Program Files，任何账号都能解析）'
    & $npmCmd install -g '@deepseek-ai/dsh@0.2.2-rc.5' --prefix 'C:\Program Files\nodejs' --registry=https://registry.npmmirror.com --no-audit --no-fund 2>&1 | Select-Object -Last 2
}
# 清掉可能残留的 SYSTEM npx 半成品缓存：QQ 适配器以 SYSTEM 运行时曾因此起不来 Agent
$badNpx = 'C:\Windows\System32\config\systemprofile\AppData\Local\npm-cache\_npx'
if (Test-Path $badNpx) { Remove-Item $badNpx -Recurse -Force -ErrorAction SilentlyContinue; Ok '已清理 SYSTEM npx 缓存' }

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
# 由下面两个任务在用户登录后补齐；watchdog 每 2 分钟看一次 /health，不健康就重启 8082/8083。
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

        $action2 = New-ScheduledTaskAction -Execute 'powershell.exe' `
            -Argument ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}"' -f $wechatWatchdog) -WorkingDirectory $Root
        $trigger2 = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) `
            -RepetitionInterval (New-TimeSpan -Minutes 2) -RepetitionDuration (New-TimeSpan -Days 3650)
        $settings2 = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew
        Register-ScheduledTask -TaskName 'DaFeiYu-WeChat-Watchdog' -Action $action2 -Trigger $trigger2 -Principal $principal -Settings $settings2 `
            -Description '每 2 分钟检查微信 sidecar；不健康就重启 8082/8083（仅登录桌面会话运行）' -Force | Out-Null
        Ok '微信计划任务已注册（DaFeiYu-WeChat / DaFeiYu-WeChat-Watchdog）'
    } catch {
        Warn "微信计划任务注册失败：$($_.Exception.Message)（登录后可手工跑 deploy\windows\wechat-run.cmd）"
    }
} else {
    Warn '缺少 wechat-run.cmd / wechat-watchdog.ps1，跳过微信计划任务'
}

# ---------------------------------------------------------------- 10. 桌面快捷方式
$desk = 'C:\Users\Administrator\Desktop'
if (Test-Path $desk) {
    $ws = New-Object -ComObject WScript.Shell
    function New-Lnk($name, $target, $wd, $desc) {
        $p = Join-Path $desk $name
        $s = $ws.CreateShortcut($p)
        $s.TargetPath = $target
        if ($wd) { $s.WorkingDirectory = $wd }
        if ($desc) { $s.Description = $desc }
        $s.Save()
    }
    function New-Url($name, $url) {
        [System.IO.File]::WriteAllText((Join-Path $desk $name), "[InternetShortcut]`r`nURL=$url`r`n", [System.Text.Encoding]::ASCII)
    }

    $qq = Join-Path $Root '.dsh\downloads\qq-rescue-2026-12-05\QQ_9.9.35_260902_x64_01.exe'
    if (Test-Path $qq) { New-Lnk 'QQ-9.9.35-install.lnk' $qq (Split-Path $qq) 'QQ 9.9.35.52892 - do not upgrade' }
    $wx = Join-Path $Root '_installers\WeChatWin_4.2.1.exe'
    if (Test-Path $wx) { New-Lnk 'WeChat-4.2.1-install.lnk' $wx (Split-Path $wx) 'WeChat 4.2.1' }
    New-Url 'DaFeiYu-Panel.url' 'http://127.0.0.1:8790'
    New-Lnk 'DaFeiYu-folder.lnk' $Root $Root 'DaFeiYu root'
    Ok '桌面快捷方式已创建'
}

# ---------------------------------------------------------------- 11. 启动
if (-not $NoStart) {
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
Write-Host '接下来（需要人工扫码，脚本代替不了）：' -ForegroundColor Yellow
Write-Host '  1) 双击桌面 QQ-9.9.35-install.lnk 安装并登录（不要升级到 9.9.37+）'
Write-Host '  2) 双击桌面 WeChat-4.2.1-install.lnk 安装并扫码登录'
Write-Host '  3) 在 RDP 桌面里再跑一次启动，让 GUI 通道进交互会话：'
Write-Host "     PsExec64.exe -i 2 -d -u Administrator -p <密码> powershell -File `"$Root\dafeiyu.ps1`" -Action start -Quiet"
Write-Host ''
