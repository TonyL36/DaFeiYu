#Requires -RunAsAdministrator
<#
  大肥鱼 Windows Server 初始化：装依赖、设时区/电源、建目录。
  用法：powershell -ExecutionPolicy Bypass -File deploy\windows\install-deps.ps1
  说明：Windows Server 必须选「桌面体验（Desktop Experience）」，否则微信 UIA 不可用。
#>
param(
  [string]$Root = "C:\DaFeiYu",
  [string]$Timezone = "China Standard Time"
)

$ErrorActionPreference = "Stop"

function Write-Step([string]$Text) { Write-Host "==> $Text" -ForegroundColor Cyan }

function Ensure-WingetPackage([string]$Id) {
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    Write-Host "    未找到 winget，请手动安装：$Id" -ForegroundColor Yellow
    return
  }
  Write-Host "    安装 $Id ..."
  winget install --id $Id -e --silent --accept-source-agreements --accept-package-agreements | Out-Host
}

Write-Step "检查系统"
if ((Get-CimInstance Win32_OperatingSystem).ProductType -eq 1) {
  Write-Host "当前是客户端 Windows；本脚本按 Windows Server 设计，但通常也可用。" -ForegroundColor Yellow
}

Write-Step "安装基础依赖（Node 22 / Python 3.12 / Git / 7-Zip / Tailscale）"
$packages = @(
  "OpenJS.NodeJS.LTS",
  "Python.Python.3.12",
  "Git.Git",
  "7zip.7zip",
  "Tailscale.Tailscale"
)
foreach ($id in $packages) { Ensure-WingetPackage $id }

Write-Step "启用长路径支持"
Set-ItemProperty -Path "HKLM:\SYSTEM\CurrentControlSet\Control\FileSystem" -Name LongPathsEnabled -Value 1 -Type DWord

Write-Step "时区 / 时间同步"
Set-TimeZone -Id $Timezone
w32tm /resync | Out-Host

Write-Step "电源：永不睡眠、显示器不关（Windows Server 桌面体验需要保持桌面活跃）"
powercfg /change standby-timeout-ac 0
powercfg /change monitor-timeout-ac 0
powercfg /change disk-timeout-ac 0
powercfg /change hibernate-timeout-ac 0
powercfg /setactive SCHEME_MIN

Write-Step "创建目录"
New-Item -ItemType Directory -Force -Path $Root | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $Root "logs") | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $env:SystemDrive 'Backups') | Out-Null

Write-Step "检查微信 / QQ 客户端"
$wechat = Get-ChildItem "C:\Program Files\Tencent\WeChat" -ErrorAction SilentlyContinue
$qq = Get-ChildItem "C:\Program Files\Tencent\QQNT" -ErrorAction SilentlyContinue
if (-not $wechat) { Write-Host "    未检测到微信 PC 版：请从官网下载安装，登录后保持窗口可交互。" -ForegroundColor Yellow }
if (-not $qq) { Write-Host "    未检测到 QQ（QQNT）：NapCat 需要 Windows QQ 客户端，请先安装并登录。" -ForegroundColor Yellow }

Write-Step "完成"
Write-Host @"

接下来：
1) 安装并登录微信 / QQ 客户端（首次登录需要扫码，注意新设备风控）。
2) 把本机 .env、.dsh、data、config 按方案 §4.3 迁移到 $Root。
3) 在仓库根安装依赖：
   cd $Root
   npm install --prefix packages/dafeiyu-router
   npm install --prefix packages/dafeiyu-qq
   npm install --prefix packages/dafeiyu-wechat
   npm install --prefix packages/dafeiyu-panel
   npm install --prefix packages/dafeiyu-panel/web
   python -m pip install -r packages/dafeiyu-wechat/sidecar/requirements.txt
4) 执行 deploy\windows\register-startup.ps1 与 keep-session.ps1 -Install。
5) 首次手动启动并自检：
   `$env:DSH_HOME = "$Root\.dsh"
   .\dafeiyu.ps1 -Action start
   .\dafeiyu.ps1 -Action check
"@ -ForegroundColor Green
