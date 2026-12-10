#Requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$Source,
    [Parameter(Mandatory=$true)][string]$OutDir,
    [switch]$IncludePersona,
    [switch]$IncludeHistory,
    [switch]$PlanOnly,
    [ValidateSet('Local','Server')][string]$Target = 'Local'
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$Source = [IO.Path]::GetFullPath($Source).TrimEnd('\')
$OutDir = [IO.Path]::GetFullPath($OutDir).TrimEnd('\')
if ($OutDir -eq $Source -or $OutDir.StartsWith($Source + '\', [StringComparison]::OrdinalIgnoreCase)) { throw '输出目录不能位于项目目录内。' }
if ((Test-Path -LiteralPath $OutDir) -and (Get-ChildItem -LiteralPath $OutDir -Force | Select-Object -First 1)) { throw '输出目录必须为空，避免覆盖已有文件。' }
if (-not (Test-Path -LiteralPath (Split-Path $OutDir -Parent) -PathType Container)) { throw '输出目录的父目录不存在。' }
$git = Get-Command git.exe -ErrorAction SilentlyContinue
if (-not $git -or -not (Test-Path (Join-Path $Source '.git'))) { throw '打包需要 Git 和一个完整的项目工作区。' }
$candidates = @((Join-Path $Source 'tools\7zr.exe'), (Join-Path $Source 'tmp\7zr.exe'), (Join-Path $env:TEMP 'dafeiyu-7zr.exe'), 'D:\7zr.exe')
$sevenZip = $candidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
if (-not $sevenZip) { throw '找不到 7zr.exe：请先将官方 7zr.exe 放在项目 tools 目录。' }
$plugin = Join-Path $Source '.dsh\profiles\web\node_modules\dsh-bili-scroll'
if (-not (Test-Path (Join-Path $plugin 'package.json'))) { throw '找不到本机 B 站插件，无法保留本地修复。' }
$mustHave = @('dafeiyu.ps1', '.dsh\profiles\web\package.json', '.dsh\profiles\headless\package.json', 'napcat-shell\package.json', 'napcat-shell\NapCatWinBootMain.exe', 'napcat-shell\NapCatWinBootHook.dll')
foreach ($p in $mustHave) { if (-not (Test-Path -LiteralPath (Join-Path $Source $p) -PathType Leaf)) { throw "缺少必需文件：$p" } }

# Only source code from the repository is included. Never add the project root wholesale.
$paths = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$gitFiles = & $git.Source -c core.quotepath=false -C $Source ls-files --cached --others --exclude-standard
if ($LASTEXITCODE -ne 0) { throw '无法枚举项目源码。' }
foreach ($item in $gitFiles) {
    $p = $item.Replace('\','/')
    if ($p -notmatch '^(packages/|scripts/|deploy/|config/|dafeiyu\.ps1$|dafeiyu\.providers\.yml$|\.env\.example$)') { continue }
    if ($p -match '(?i)(^|/)(node_modules|dist|build|\.vite|__pycache__|logs|cache|tmp)/' -or $p -match '(?i)(\.bak([.-].*)?|\.log|\.pyc)$') { continue }
    if ($p -match '(?i)(^|/)(\.env(\..*)?|.*credentials?\.(json|ya?ml|txt)|.*token\.(json|txt)|.*secret\.(json|ya?ml|txt)|.*\.pem|.*\.key)$' -and $p -ne '.env.example') { continue }
    if (-not $IncludePersona -and $p -match '^config/persona/') { continue }
    if (Test-Path -LiteralPath (Join-Path $Source $p) -PathType Leaf) { [void]$paths.Add($p) }
}
foreach ($p in @('.dsh/profiles/web/package.json', '.dsh/profiles/headless/package.json', '.dsh/bili-duty/mcp_server.py', '.dsh/bili-duty/favops.py', '.dsh/bili-duty/asr.py')) {
    if (Test-Path -LiteralPath (Join-Path $Source $p) -PathType Leaf) { [void]$paths.Add($p) }
}
if ($IncludePersona -and (Test-Path (Join-Path $Source '.dsh/bili-duty/duty.md'))) { [void]$paths.Add('.dsh/bili-duty/duty.md') }
# Include only known NapCat program files, not its account configuration, databases or logs.
foreach ($p in @('package.json','launcher-user.bat','launcher.bat','launcher-win10-user.bat','launcher-win10.bat','loadNapCat.js','napcat.mjs','qqnt.json','NapCatWinBootMain.exe','NapCatWinBootHook.dll','conout-wiJ7YKRd.js')) {
    $rel = 'napcat-shell/' + $p
    if (Test-Path -LiteralPath (Join-Path $Source $rel) -PathType Leaf) { [void]$paths.Add($rel) }
}
foreach ($dir in @('napcat-shell/native','napcat-shell/static','napcat-shell/worker')) {
    $full = Join-Path $Source $dir
    if (Test-Path -LiteralPath $full -PathType Container) {
        Get-ChildItem -LiteralPath $full -Recurse -File | ForEach-Object { [void]$paths.Add($_.FullName.Substring($Source.Length + 1).Replace('\','/')) }
    }
}
if ($IncludeHistory) {
    foreach ($dir in @('.dsh/sessions','.dsh/storages/session_projcache','data/archive','data/memory')) {
        $full = Join-Path $Source $dir
        if (Test-Path -LiteralPath $full -PathType Container) {
            Get-ChildItem -LiteralPath $full -Recurse -File | ForEach-Object { [void]$paths.Add($_.FullName.Substring($Source.Length + 1).Replace('\','/')) }
        }
    }
}
if ($PlanOnly) { $paths | Sort-Object; return }
New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
$payload = Join-Path $OutDir 'payload'
$setup = Join-Path $OutDir 'setup'
$installers = Join-Path $payload 'installers'
$tools = Join-Path $payload 'tools'
foreach ($p in @($payload, $setup, $installers, $tools)) { New-Item -ItemType Directory -Path $p -Force | Out-Null }
$manifest = Join-Path $payload 'included-files.txt'
[IO.File]::WriteAllLines($manifest, [string[]]($paths | Sort-Object), (New-Object Text.UTF8Encoding($false)))
$core = Join-Path $payload 'core.7z'
Write-Host '正在打包程序与所选数据…'
Push-Location $Source
try { & $sevenZip a -t7z -mx=1 '-pDFY2026pack' '-mhe=on' '-scsUTF-8' $core "@$manifest"; if ($LASTEXITCODE -ne 0) { throw '程序打包失败。' } }
finally { Pop-Location }
Write-Host '正在保存本机 B 站插件快照…'
Push-Location $plugin
try { & $sevenZip a -t7z -mx=1 '-pDFY2026pack' '-mhe=on' (Join-Path $payload 'bili-plugin.7z') '.' '-xr!node_modules' '-xr!*.bak*'; if ($LASTEXITCODE -ne 0) { throw 'B 站插件打包失败。' } }
finally { Pop-Location }
Copy-Item -LiteralPath $sevenZip -Destination (Join-Path $tools '7zr.exe')
Copy-Item -LiteralPath (Join-Path $Source 'deploy\windows\setup-server.ps1') -Destination (Join-Path $setup 'setup-installer.ps1')
Copy-Item -LiteralPath (Join-Path $Source 'deploy\windows\apply-patches.ps1') -Destination (Join-Path $setup 'apply-patches.ps1')
Copy-Item -LiteralPath (Join-Path $Source 'deploy\windows\双击安装.cmd') -Destination $OutDir
$downloads = [ordered]@{
    'node.msi' = 'https://npmmirror.com/mirrors/node/v22.23.5/node-v22.23.5-x64.msi'
    'python.exe' = 'https://mirrors.huaweicloud.com/python/3.12.7/python-3.12.7-amd64.exe'
    'vc_redist.x64.exe' = 'https://aka.ms/vs/17/release/vc_redist.x64.exe'
}
if ($Target -eq 'Server') { $downloads['OpenSSH-Win64.zip'] = 'https://github.com/PowerShell/Win32-OpenSSH/releases/download/v9.5.0.0p1-Beta/OpenSSH-Win64.zip' }
foreach ($entry in $downloads.GetEnumerator()) {
    $dst = Join-Path $installers $entry.Key
    Write-Host "正在下载 $($entry.Key)…"
    Invoke-WebRequest -Uri $entry.Value -OutFile $dst -UseBasicParsing -TimeoutSec 900
    if (-not (Test-Path -LiteralPath $dst -PathType Leaf) -or (Get-Item -LiteralPath $dst).Length -eq 0) { throw "下载失败：$($entry.Key)" }
    if ($entry.Key -ne 'OpenSSH-Win64.zip') {
        $signature = Get-AuthenticodeSignature -LiteralPath $dst
        if ($signature.Status -ne 'Valid') { throw "安装器签名验证失败：$($entry.Key) ($($signature.Status))" }
    }
}
$commit = (& $git.Source -C $Source rev-parse --short HEAD)
$dirty = [bool](& $git.Source -C $Source status --porcelain --untracked-files=normal)
$release = [ordered]@{ target=$Target; sourceRoot=$Source; sourceGit=$commit; workingTreeDirty=$dirty; includePersona=[bool]$IncludePersona; includeHistory=[bool]$IncludeHistory; builtAt=(Get-Date).ToString('s') }
$release | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $OutDir 'RELEASE.json') -Encoding UTF8
Write-Host "打包完成：$OutDir"
Write-Host '安装仍需联网下载 npm / Python 依赖；模型密钥和客户端登录不包含在包内。'
