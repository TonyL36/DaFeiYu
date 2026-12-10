# 大肥鱼 · 重启路由栈里的指定服务（只动你点名的那个）
#
# 为什么需要它：
#   - 改 `.dsh\profiles\web\cordis.patch.yml`（默认模型 / 插件配置）后，必须重启 3080 才装配；
#   - 改 `packages\dafeiyu-router\src\*.ts` 或 `dafeiyu.providers.yml` 的**结构**后，必须重启 8787；
#   - 而 `dafeiyu.ps1 -Action start` 在 8790 已在跑时会提前 return，**不**重启任何东西；
#     `-Action stop` 又会把 QQ / 微信 / NapCat 一起停掉。
#   所以这里只重启点名的服务，其余一概不碰。
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File d:\DaFeiYu\scripts\restart-service.ps1                # 路由 + DSH
#   powershell -NoProfile -ExecutionPolicy Bypass -File d:\DaFeiYu\scripts\restart-service.ps1 -Service router # 只重启 8787
#   powershell -NoProfile -ExecutionPolicy Bypass -File d:\DaFeiYu\scripts\restart-service.ps1 -Service dsh    # 只重启 3080
#
# 顺序固定：先路由（8787），再 DSH（3080）—— 免得 DSH 起来时路由还没人听。
# ⚠️ 正在 3080 里聊天的页面会断开（这是重启本身，不是出错）；脚本结束会打印新地址。

param(
  [ValidateSet('router', 'dsh')]
  [string[]]$Service = @('router', 'dsh'),
  [int]$RouterWaitSeconds = 60,
  [int]$DshWaitSeconds = 90
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$Logs = Join-Path $Root 'logs'
New-Item -ItemType Directory -Force -Path $Logs | Out-Null

function Test-Port([int]$p) {
  [bool](Get-NetTCPConnection -State Listen -LocalPort $p -ErrorAction SilentlyContinue)
}

function Wait-Port([int]$p, [int]$seconds) {
  $deadline = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $deadline) {
    if (Test-Port $p) { return $true }
    Start-Sleep -Milliseconds 500
  }
  return $false
}

# 停掉当前监听该端口的进程（只停它），等端口释放。
function Stop-Listener([int]$Port, [string]$Label) {
  if (-not (Test-Port $Port)) {
    Write-Host "$Label：$Port 当前没在监听，直接启动。"
    return
  }
  $owners = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue |
    Select-Object -ExpandProperty OwningProcess | Sort-Object -Unique
  foreach ($procId in $owners) {
    try {
      Stop-Process -Id $procId -Force -ErrorAction Stop
      Write-Host "$Label：已停止 $Port 上的进程 $procId"
    } catch {
      Write-Host "$Label：停止进程 $procId 失败：$($_.Exception.Message)"
    }
  }
  for ($i = 0; $i -lt 30; $i++) {
    if (-not (Test-Port $Port)) { return }
    Start-Sleep -Milliseconds 500
  }
  throw "$Port 15 秒内没释放（可能有别的进程占着），先手工查占用再试。"
}

# 用与 dafeiyu.ps1 相同的姿势起：cmd.exe + 重定向 + 无窗口，关掉终端也不会带走进程。
function Start-Hidden([string]$Name, [string]$WorkDir, [string]$Command) {
  $out = Join-Path $Logs "$Name.out.log"
  $err = Join-Path $Logs "$Name.err.log"
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = 'cmd.exe'
  $psi.Arguments = "/c `"$Command 1> `"$out`" 2> `"$err`"`""
  $psi.WorkingDirectory = $WorkDir
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  [System.Diagnostics.Process]::Start($psi) | Out-Null
}

$env:DSH_HOME = Join-Path $Root '.dsh'

if ($Service -contains 'router') {
  Write-Host '--- 路由 8787 ---'
  Stop-Listener 8787 '路由'
  Start-Hidden 'router' (Join-Path $Root 'packages\dafeiyu-router') 'npm start'
  if (-not (Wait-Port 8787 $RouterWaitSeconds)) {
    Write-Warning "路由 $RouterWaitSeconds 秒内没起来，看 logs\router.err.log："
    if (Test-Path (Join-Path $Logs 'router.err.log')) { Get-Content (Join-Path $Logs 'router.err.log') -Tail 20 }
    exit 1
  }
  try {
    $providers = Invoke-RestMethod -Uri 'http://127.0.0.1:8787/v1/providers' -TimeoutSec 8
    $terminal = @($providers.providers | Where-Object { $_.terminal } | ForEach-Object { $_.name })
    Write-Host "路由已就绪：$($providers.providers.Count) 个供应商；终端兜底 = $($terminal -join ', ')"
  } catch {
    Write-Host "路由已监听，但 /v1/providers 读不到：$($_.Exception.Message)"
  }
}

if ($Service -contains 'dsh') {
  Write-Host '--- DSH Web 3080 ---'
  Stop-Listener 3080 'DSH'
  Start-Hidden 'dsh' $Root 'npx -y @deepseek-ai/dsh@0.2.2-rc.5 web --no-open'
  if (-not (Wait-Port 3080 $DshWaitSeconds)) {
    Write-Warning "DSH $DshWaitSeconds 秒内没起来，看 logs\dsh.err.log："
    if (Test-Path (Join-Path $Logs 'dsh.err.log')) { Get-Content (Join-Path $Logs 'dsh.err.log') -Tail 20 }
    exit 1
  }
  # 每次启动都会重新生成令牌，日志里会打一行「dsh web: <带令牌地址>」。
  $url = 'http://127.0.0.1:3080'
  $outLog = Join-Path $Logs 'dsh.out.log'
  for ($i = 0; $i -lt 20; $i++) {
    $text = Get-Content $outLog -Raw -ErrorAction SilentlyContinue
    if ($text) {
      $hits = [regex]::Matches($text, 'dsh web:\s*(\S+)')
      if ($hits.Count -gt 0) { $url = $hits[$hits.Count - 1].Groups[1].Value.Trim(); break }
    }
    Start-Sleep -Milliseconds 500
  }
  Set-Content -Path (Join-Path $Logs 'dsh-url.txt') -Value $url -Encoding UTF8
  Write-Host "DSH 已就绪，新地址（也写进了 logs\dsh-url.txt）："
  Write-Host "  $url"
}

Write-Host ''
Write-Host '自检建议（约 1 分钟）：'
Write-Host '  1) 面板 8790 →「刷B站」点一次「现在跑一轮」；'
Write-Host '  2) 看 .dsh\bili-duty\headless-overlay.yml 的 agent-default-model 应为 dafeiyu-router / qwen4-max；'
Write-Host '  3) 看 logs\router.out.log 有没有新请求（这块目前还不记「用了谁」，属于下一步要补的遥测）。'
