<#
.SYNOPSIS
  把 D:\DaFeiYu 打成可离线部署的加密包（含依赖、数据、密钥、QQ/微信安装包）。

.DESCRIPTION
  产物是一个 7z（AES-256，文件名也加密），解压到服务器 D:\ 即得到 D:\DaFeiYu，
  路径必须一致——dafeiyu.ps1 里 $Root 写死为 d:\DaFeiYu。

  包含：packages（含 node_modules）、.dsh（凭据/profile/B站配置/抢救归档）、
        data（记忆/表情库/令牌）、config、docs、napcat-shell、.git、
        _installers（微信 4.2.1 安装包、QQ 版本配置参考）
  排除：tmp、logs、.pnpm-store、截图、bili-duty 的缓存与虚拟环境（可在服务器重建）

.EXAMPLE
  .\package-for-server.ps1
  # 生成 D:\DaFeiYu-deploy-<时间戳>.7z，随机密码打印在最后

.EXAMPLE
  .\package-for-server.ps1 -SkipWeChat -Password 'YourPass123'
#>
param(
  [string]$Root = (Split-Path $PSScriptRoot -Parent),
  [string]$StageRoot = (Join-Path $env:SystemDrive '_deploy_stage'),
  [string]$OutFile = '',
  [string]$Password = '',
  [switch]$SkipWeChat,
  [switch]$ReuseStage
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

if (-not (Test-Path $Root)) { throw "找不到项目根目录：$Root" }

$Stamp = Get-Date -Format 'yyyyMMdd-HHmm'
if (-not $OutFile) { $OutFile = Join-Path (Split-Path $StageRoot -Parent) "DaFeiYu-deploy-$Stamp.7z" }
if (-not $Password) {
  $chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'
  $Password = -join (1..20 | ForEach-Object { $chars[(Get-Random -Maximum $chars.Length)] })
}

$SevenZip = Join-Path $Root '.dsh\downloads\qq-rescue-2026-12-05\7zr.exe'
if (-not (Test-Path $SevenZip)) { throw "找不到 7zr.exe：$SevenZip" }

# 项目目录可能带 Low 完整性标签：Windows 会把进程 IL 拉到文件 IL，
# 从该目录直接跑 7zr 会变成 Low 进程，连自己的输出文件都创建不了。
# 复制到 %TEMP%（Medium）再运行。
$SevenZipLocal = Join-Path $env:TEMP 'dafeiyu-7zr.exe'
Copy-Item $SevenZip $SevenZipLocal -Force
$SevenZip = $SevenZipLocal

$Stage = Join-Path $StageRoot 'DaFeiYu'
$NeedCopy = -not ($ReuseStage -and (Test-Path (Join-Path $Stage 'dafeiyu.ps1')))

if ($NeedCopy) {
  Write-Host "==> 清理并准备暂存目录 $StageRoot" -ForegroundColor Cyan
  if (Test-Path $StageRoot) { Remove-Item $StageRoot -Recurse -Force }
  New-Item -ItemType Directory -Path $Stage -Force | Out-Null
} else {
  Write-Host "==> 复用已有暂存目录 $Stage" -ForegroundColor Cyan
}

# ---------------------------------------------------------------------------
# 1. 复制仓库（排除缓存/日志/虚拟环境）
# ---------------------------------------------------------------------------
if ($NeedCopy) {
  Write-Host "==> 复制项目文件（约 1.5 GB，需要几分钟）" -ForegroundColor Cyan
  $excludeDirs = @(
    "$Root\.pnpm-store"
    "$Root\tmp"
    "$Root\logs"
    "$Root\.screenshots"
    "$Root\wechatauto_logs"
    "$Root\.dsh\logs"
    "$Root\.dsh\bili-duty\.hf-cache"
    "$Root\.dsh\bili-duty\.venv"
    "$Root\.dsh\bili-duty\.venv-asr"
    "$Root\.dsh\bili-duty\uv-cache"
    "$Root\.dsh\bili-duty\uv-python"
    "$Root\.dsh\bili-duty\__pycache__"
    "$Root\napcat-shell\logs"
    "$Root\napcat-shell\cache"
  )
  $excludeFiles = @('debug.log', '@AutomationLog.txt')

  robocopy $Root $Stage /E /XD @excludeDirs /XF @excludeFiles /R:2 /W:2 /NFL /NDL /NJH /NP /MT:8 | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "robocopy 失败，退出码 $LASTEXITCODE" }
}

# ---------------------------------------------------------------------------
# 2. 安装包目录
# ---------------------------------------------------------------------------
Write-Host "==> 准备 _installers" -ForegroundColor Cyan
$Inst = Join-Path $Stage '_installers'
New-Item -ItemType Directory -Path $Inst -Force | Out-Null

$WeChatUrl = 'https://dldir1v6.qq.com/weixin/Universal/Windows/WeChatWin_4.2.1.exe'
$WeChatCacheDir = Join-Path $env:TEMP 'dafeiyu-installers'
$WeChatCache = Join-Path $WeChatCacheDir 'WeChatWin_4.2.1.exe'
$WeChatOut = Join-Path $Inst 'WeChatWin_4.2.1.exe'
if (-not $SkipWeChat) {
  New-Item -ItemType Directory -Path $WeChatCacheDir -Force | Out-Null
  if (-not (Test-Path $WeChatCache)) {
    Write-Host "    下载微信 4.2.1 安装包（约 257 MB）…" -ForegroundColor DarkGray
    Invoke-WebRequest -Uri $WeChatUrl -OutFile $WeChatCache -TimeoutSec 1800
  }
  Copy-Item $WeChatCache $WeChatOut -Force
  $sig = Get-AuthenticodeSignature $WeChatOut
  if ($sig.Status -ne 'Valid') { Write-Warning "微信安装包签名状态：$($sig.Status)，请人工核验" }
  else { Write-Host "    微信安装包签名：Valid（$($sig.SignerCertificate.Subject)）" -ForegroundColor DarkGray }
}

# 本机 QQ / 微信安装位置：2026-12-07 起在 C:\Tencent，旧机是 D:\，两个都认。
function Find-FirstExisting([string[]]$Candidates) {
  foreach ($p in $Candidates) { if (Test-Path $p) { return $p } }
  return $null
}
$QqInstall = Find-FirstExisting @('C:\Tencent\QQNT\QQ.exe', 'D:\Tencent\QQNT\QQ.exe')
$QqConfig = if ($QqInstall) { Join-Path (Split-Path $QqInstall -Parent) 'versions\config.json' } else { $null }
if ($QqConfig -and (Test-Path $QqConfig)) {
  Copy-Item $QqConfig (Join-Path $Inst 'qq-versions-config.reference.json') -Force
}

# ---------------------------------------------------------------------------
# 3. 版本信息与清单
# ---------------------------------------------------------------------------
$QqVersion = $null
if ($QqInstall) { $QqVersion = (Get-Item $QqInstall).VersionInfo.FileVersion }
else {
  $k = 'HKLM:\SOFTWARE\WOW6432Node\Tencent\QQNT'
  if (Test-Path $k) { $QqVersion = (Get-ItemProperty $k).version }
}
$WxVersion = $null
$WxExe = Find-FirstExisting @('C:\Tencent\Weixin\Weixin.exe', 'D:\Weixin\Weixin.exe')
if ($WxExe) { $WxVersion = (Get-Item $WxExe).VersionInfo.FileVersion }
$GitHead = (& git -C $Root rev-parse --short HEAD 2>$null)
$GitDirty = (& git -C $Root status --porcelain 2>$null | Measure-Object).Count

$topDirs = Get-ChildItem $Stage -Directory | Where-Object { $_.Name -notmatch '\s$' } | ForEach-Object {
  $s = (Get-ChildItem $_.FullName -Recurse -File -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum
  [pscustomobject]@{ 名称 = $_.Name; MB = [math]::Round($s / 1MB, 1) }
} | Sort-Object MB -Descending

$manifest = @()
$manifest += '大肥鱼 服务器部署包 · 清单'
$manifest += ('生成时间   : ' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss zzz'))
$manifest += ('来源目录   : ' + $Root)
$manifest += ('git 版本   : ' + $GitHead + '（工作区改动文件数：' + $GitDirty + '）')
$manifest += ('QQ 版本   : ' + $QqVersion + '（锁定 9.9.35-52892，勿升级）')
$manifest += ('微信版本   : ' + $WxVersion + '（安装包 4.2.1）')
$manifest += ''
$manifest += '顶层内容（MB）：'
$manifest += ($topDirs | ForEach-Object { '  {0,-16} {1,9:N1}' -f $_.名称, $_.MB })
$manifest += ''
$manifest += '安装包位置：'
$manifest += '  QQ  9.9.35 : .dsh\downloads\qq-rescue-2026-12-05\QQ_9.9.35_260902_x64_01.exe'
if (-not $SkipWeChat) { $manifest += '  微信 4.2.1  : _installers\WeChatWin_4.2.1.exe' }
$manifest += '  7zr 解包工具: .dsh\downloads\qq-rescue-2026-12-05\7zr.exe'
$manifest += ''
$manifest += '已排除（可在服务器重建）：tmp / logs / .pnpm-store / .screenshots /'
$manifest += '  .dsh\bili-duty\{.hf-cache,.venv,.venv-asr,uv-cache,uv-python} / napcat-shell\{logs,cache}'
$manifest += ''
$manifest += '注：源目录存在 .dsh 与 .dsh（尾随空格）两个目录项，指向同一对象；'
$manifest += '    归档里可能出现 .dsh 的别名目录条目，解压时忽略即可，不影响使用。'
$manifest | Set-Content -Path (Join-Path $Stage 'MANIFEST.txt') -Encoding utf8

# ---------------------------------------------------------------------------
# 4. 部署说明与恢复脚本
# ---------------------------------------------------------------------------
$deployMd = @'
# 部署包使用说明（在服务器上照做）

> 必须在 **Windows Server 2022 桌面体验** 上部署；解压目标必须是 `D:\`，最终得到 `D:\DaFeiYu`。
> `dafeiyu.ps1` 里 `$Root` 写死为 `d:\DaFeiYu`，换路径会全部失效。

## 0. 解压

```powershell
# 把 7z 和 7zr.exe 放到同一目录，然后：
& .\7zr.exe x .\DaFeiYu-deploy-*.7z -oD:\ -p<密码>
```

解压后确认 `D:\DaFeiYu\dafeiyu.ps1` 存在。

## 1. 一次性的系统准备

```powershell
# 管理员 PowerShell
cd D:\DaFeiYu
.\deploy\windows\install-deps.ps1      # Node 22 / Python 3.12 / Git / 7-Zip / Tailscale
.\restore.ps1                          # 完整性、依赖、自检
```

`restore.ps1` 会做：把 `D:\DaFeiYu` 与 `napcat-shell` 的完整性级别设为 **Medium**
（Low 会让 QQ 拒绝加载 NapCat 的 DLL，表现为 6099 起不来）、检查 node_modules、
`pip install -r packages\dafeiyu-wechat\sidecar\requirements.txt`、核对 QQ 版本。

## 2. 装 QQ（版本锁死 9.9.35-52892）

1. 运行 `.dsh\downloads\qq-rescue-2026-12-05\QQ_9.9.35_260902_x64_01.exe`，装到默认的 `D:\Tencent\QQNT`。
2. 装完确认：
   ```powershell
   (Get-ItemProperty 'HKLM:\SOFTWARE\WOW6432Node\Tencent\QQNT').version   # 应为 9.9.35.52892
   ```
3. 把 `_installers\qq-versions-config.reference.json` 复制到 `D:\Tencent\QQNT\versions\config.json`
   （关键：`readyVersion` 必须是空串，否则 QQ 会热更到 9.9.37+，NapCat 注入失效）。
4. 登录一次 QQ，然后**关掉自动更新**（设置里关自动升级；并确认 versions\config.json 的 readyVersion 仍为空）。

> 备份里还有 NapCat 4.18.42 的两个 zip，是上游删库后的仅存副本，**不要删、不要"升级"**。
> 细节见 `.dsh\downloads\qq-rescue-2026-12-05\README.md`。

## 3. 装微信 4.2.1

运行 `_installers\WeChatWin_4.2.1.exe`，装到默认路径，扫码登录。
sidecar 依赖 `wechatauto-replica==1.3.0.2`，对应微信 4.x，版本别乱升。

## 4. 启动与验收

```powershell
$env:DSH_HOME = 'D:\DaFeiYu\.dsh'
.\dafeiyu.ps1 -Action start
.\dafeiyu.ps1 -Action check      # 8787/8080/8081/8082/8083/8790/3080/6099 全绿
```

首次启动顺序：router(8787) + QQ 适配器(8080/8081) 先起，再拉 NapCat，否则 NapCat 会重试 8080（不致命）。

## 5. 远程访问

按 `docs\superpowers\specs\2026-12-05-server-sourcing-and-remote-access.md`：
WireGuard 只开 UDP 51820，RDP/SSH 限 10.8.0.0/24，3080 与 8790 靠 SSH 隧道，
**面板必须走 8790→8790**（Origin 白名单写死端口）。

## 6. 出问题先看

| 现象 | 先查 |
| --- | --- |
| 6099 不起、QQ 闪退 | `icacls D:\DaFeiYu\napcat-shell` 是否为 Medium；QQ 是否被升到 9.9.37+ |
| 微信不回 | sidecar 8082 是否在、微信窗口是否可交互、`logs\` 下 sidecar 日志 |
| 面板打不开 | 是否走了 8790 端口、是否带 token/登录 |
| DSH 打不开 | `dafeiyu.ps1 -Action check` 看 3080 是否监听；token 在启动日志里 |
'@
$deployMd | Set-Content -Path (Join-Path $Stage 'DEPLOY.md') -Encoding utf8

$restorePs = @'
#Requires -Version 5.1
<#
  解压后的自检与恢复。在 D:\DaFeiYu 下以管理员身份运行。
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Continue'
$Root = 'D:\DaFeiYu'
$ok = 0; $bad = 0
function Pass($m) { Write-Host "[ OK ] $m" -ForegroundColor Green; $script:ok++ }
function Fail($m) { Write-Host "[FAIL] $m" -ForegroundColor Red; $script:bad++ }
function Info($m) { Write-Host "[INFO] $m" -ForegroundColor Cyan }

if (-not (Test-Path $Root)) { Write-Host "找不到 $Root，先解压到 D:\" -ForegroundColor Red; exit 1 }
Set-Location $Root

# 1. 完整性级别（Low 会让 NapCat 注入失败）
Info '设置完整性级别为 Medium'
icacls "$Root\napcat-shell" /setintegritylevel (OI)(CI)M /T  | Out-Null
icacls $Root /setintegritylevel (OI)(CI)M | Out-Null
$label = (icacls $Root | Select-String 'Mandatory' | Select-Object -First 1).Line
if ($label -match 'Medium') { Pass '完整性级别 = Medium' } else { Fail "完整性级别异常：$label" }

# 2. 关键文件
foreach ($f in 'dafeiyu.ps1','packages\dafeiyu-panel\package.json','packages\dafeiyu-qq\package.json',
               'packages\dafeiyu-wechat\package.json','packages\dafeiyu-router\package.json',
               'napcat-shell\launcher-user.bat','napcat-shell\napcat.mjs',
               '.dsh\.credentials.yaml','data\qq\bot-account.txt') {
  if (Test-Path $f) { Pass "存在 $f" } else { Fail "缺失 $f" }
}

# 3. node_modules（包里已带，缺失才需要联网装）
foreach ($p in 'dafeiyu-panel','dafeiyu-qq','dafeiyu-wechat','dafeiyu-router') {
  if (Test-Path "packages\$p\node_modules") { Pass "$p 依赖已在包内" }
  else { Info "$p 缺 node_modules，执行 npm install"; npm install --prefix "packages\$p" }
}

# 4. Python sidecar 依赖
$py = (Get-Command python -ErrorAction SilentlyContinue).Source
if ($py) {
  & $py -m pip install --disable-pip-version-check -q -r packages\dafeiyu-wechat\sidecar\requirements.txt
  if ($LASTEXITCODE -eq 0) { Pass '微信 sidecar Python 依赖就绪' } else { Fail 'pip install 失败，检查网络/pip 源' }
} else { Fail '找不到 python，先跑 deploy\windows\install-deps.ps1' }

# 5. QQ 版本
$k = 'HKLM:\SOFTWARE\WOW6432Node\Tencent\QQNT'
if (Test-Path $k) {
  $v = (Get-ItemProperty $k).version
  if ($v -like '9.9.35*') { Pass "QQ 版本 $v" } else { Fail "QQ 版本 $v，必须是 9.9.35-52892（勿升 9.9.37+）" }
} else { Info 'QQ 未安装：装 .dsh\downloads\qq-rescue-2026-12-05\QQ_9.9.35_260902_x64_01.exe' }

if (Test-Path 'D:\Tencent\QQNT\versions\config.json') {
  $cfg = Get-Content 'D:\Tencent\QQNT\versions\config.json' -Raw | ConvertFrom-Json
  if ([string]::IsNullOrEmpty($cfg.readyVersion)) { Pass 'QQ 未排队热更新（readyVersion 为空）' }
  else { Fail "QQ 有排队热更新：$($cfg.readyVersion)，会毁掉 NapCat 注入" }
}

# 6. 微信
if (Test-Path 'D:\Weixin\Weixin.exe') { Pass ('微信已安装：' + (Get-Item 'D:\Weixin\Weixin.exe').VersionInfo.FileVersion) }
else { Info '微信未安装：运行 _installers\WeChatWin_4.2.1.exe' }

Write-Host ''
Write-Host ("自检完成：{0} 项通过，{1} 项失败" -f $ok, $bad) -ForegroundColor $(if ($bad) { 'Red' } else { 'Green' })
Write-Host '下一步：装 QQ/微信并登录 → $env:DSH_HOME="D:\DaFeiYu\.dsh" → .\dafeiyu.ps1 -Action start → -Action check'
if ($bad) { exit 1 }
'@
$restorePs | Set-Content -Path (Join-Path $Stage 'restore.ps1') -Encoding utf8

# ---------------------------------------------------------------------------
# 5. 压缩
# ---------------------------------------------------------------------------
$freeGB = [math]::Round((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory / 1MB, 1)
if ($freeGB -lt 2) {
  Write-Warning "可用内存仅 $freeGB GB；已降档到 -mx=3 -mmt=2，仍可能被系统终止。关掉浏览器/客户端后重跑更稳。"
}
Write-Host "==> 压缩（7z / AES-256 / 加密文件名 / mx=3），约 3–6 分钟" -ForegroundColor Cyan
Push-Location $StageRoot
try {
  & $SevenZip a -t7z -mx=3 -mmt=2 "-p$Password" -mhe=on $OutFile 'DaFeiYu' | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "7zr 压缩失败，退出码 $LASTEXITCODE" }
} finally { Pop-Location }

$sizeMB = [math]::Round((Get-Item $OutFile).Length / 1MB, 1)
$hash = (Get-FileHash $OutFile -Algorithm SHA256).Hash

Write-Host ''
Write-Host '================ 打包完成 ================' -ForegroundColor Green
Write-Host "文件   : $OutFile"
Write-Host "大小   : $sizeMB MB"
Write-Host "SHA256 : $hash"
Write-Host "密码   : $Password"
Write-Host ''
Write-Host '把 7z 和密码分开传输；到服务器后：' -ForegroundColor Yellow
Write-Host "  .\7zr.exe x `"$([System.IO.Path]::GetFileName($OutFile))`" -oD:\ -p<密码>"
Write-Host '然后按 D:\DaFeiYu\DEPLOY.md 走。' -ForegroundColor Yellow
