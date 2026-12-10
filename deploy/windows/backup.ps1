#Requires -RunAsAdministrator
<#
  每日备份：data / config / .env / .dsh（排除 sessions、node_modules、缓存、日志）。
  用法：powershell -ExecutionPolicy Bypass -File deploy\windows\backup.ps1 [-Dest C:\Backups] [-Keep 14]
  建议：用计划任务每天凌晨执行；有条件再把压缩包上传对象存储。
#>
param(
  [string]$Root = "D:\DaFeiYu",
  [string]$Dest = (Join-Path $env:SystemDrive 'Backups'),
  [int]$Keep = 14
)

$ErrorActionPreference = "Stop"
New-Item -ItemType Directory -Force -Path $Dest | Out-Null
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$name = "DaFeiYu-$stamp"
$stage = Join-Path $env:TEMP $name
$zip = Join-Path $Dest "$name.zip"

Write-Host "==> 准备临时目录 $stage"
Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $stage | Out-Null

function Copy-IfExists([string]$Source, [string]$Target) {
  if (Test-Path $Source) {
    Write-Host "    复制 $Source"
    Copy-Item -Path $Source -Destination $Target -Recurse -Force
  }
}

Copy-IfExists (Join-Path $Root "data") (Join-Path $stage "data")
Copy-IfExists (Join-Path $Root "config") (Join-Path $stage "config")
Copy-IfExists (Join-Path $Root ".env") $stage
Copy-IfExists (Join-Path $Root "dafeiyu.providers.yml") $stage

# .dsh：只取配置与凭据相关，排除会话/缓存/依赖
$dsh = Join-Path $Root ".dsh"
if (Test-Path $dsh) {
  $dshDest = Join-Path $stage ".dsh"
  New-Item -ItemType Directory -Force -Path $dshDest | Out-Null
  foreach ($item in @(".credentials.yaml", "profiles", "bili-duty", "storages", "qq-agent", "wechat-agent", "memory.md")) {
    Copy-IfExists (Join-Path $dsh $item) (Join-Path $dshDest $item)
  }
}

Write-Host "==> 压缩到 $zip"
Compress-Archive -Path (Join-Path $stage "*") -DestinationPath $zip -Force
Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue

Write-Host "==> 清理超过 $Keep 天的旧备份"
Get-ChildItem $Dest -Filter "DaFeiYu-*.zip" | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-$Keep) } | Remove-Item -Force

$size = (Get-Item $zip).Length / 1MB
Write-Host ("完成：{0}（{1:N1} MB）" -f $zip, $size) -ForegroundColor Green
Write-Host "注意：压缩包含聊天记录与密钥，按敏感数据保管；建议上传到加密的对象存储。" -ForegroundColor Yellow
