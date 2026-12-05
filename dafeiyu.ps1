# 大肥鱼 · 一键运维脚本（启动 / 停止 / 自检 / 安装快捷方式）
#
# 设计目标：给「不想碰命令行」的使用者用。
#   - 所有服务都用隐藏窗口启动，日志写进 logs\*.log，不再弹一堆窗口。
#   - 对外只暴露桌面快捷方式：启动 / 停止 / 自检 / 面板。
#   - 内部控制令牌落 data\qq\control-token.txt（QQ / 面板共用）、
#     data\wechat\control-token.txt（微信 sidecar + Node 控制口共用）。
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File dafeiyu.ps1 -Action start
#   动作：start | stop | check | install-shortcuts | uninstall-shortcuts | panel | dsh
param(
  [ValidateSet('start', 'stop', 'check', 'install-shortcuts', 'uninstall-shortcuts', 'panel', 'dsh')]
  [string]$Action = 'start',
  [switch]$Quiet
)

$ErrorActionPreference = 'Stop'

$Root      = 'd:\DaFeiYu'
$Logs      = Join-Path $Root 'logs'
$TokenFile = Join-Path $Root 'data\qq\control-token.txt'
$WeChatTokenFile = Join-Path $Root 'data\wechat\control-token.txt'
$PanelUrl  = 'http://127.0.0.1:8790'
$DshWeb    = 'http://127.0.0.1:3080'
$QqControl = 'http://127.0.0.1:8081'
$DshLog    = Join-Path $Logs 'dsh.out.log'
$Pwsh      = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$Self      = Join-Path $Root 'dafeiyu.ps1'
$BotFile   = Join-Path $Root 'data\qq\bot-account.txt'
# 微信 sidecar 依赖本机 Python 3；默认用固定路径，找不到再退回 PATH 上的 python。
$Py        = 'D:\Python\Python313\python.exe'
if (-not (Test-Path $Py)) {
  $foundPy = Get-Command python.exe -ErrorAction SilentlyContinue
  if ($foundPy) { $Py = $foundPy.Source }
}
$Ports     = 8787, 8790, 8080, 8081, 3080, 8082, 8083

# 要登录的 QQ（bot）账号属于本机隐私，不入库：放 local 文件 data\qq\bot-account.txt，
# 或设环境变量 DAFEIYU_QQ_BOT。文件缺失且未设环境变量时，NapCat 不指定账号。
$QqNumber = ''
if (Test-Path $BotFile) { $QqNumber = (Get-Content $BotFile -Raw).Trim() }
if (-not $QqNumber) { $QqNumber = [string]$env:DAFEIYU_QQ_BOT }

function Test-Port([int]$Port) {
  [bool](Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)
}

function Get-ControlToken {
  if (-not (Test-Path $TokenFile)) {
    New-Item -ItemType Directory -Force -Path (Split-Path $TokenFile) | Out-Null
    Set-Content -Path $TokenFile -Value ([guid]::NewGuid().ToString('N')) -Encoding ascii
  }
  (Get-Content $TokenFile -Raw).Trim()
}

# 微信侧令牌：sidecar（8082）与 Node 控制口（8083）共用同一个值，都只绑 127.0.0.1。
function Get-WeChatToken {
  if (-not (Test-Path $WeChatTokenFile)) {
    New-Item -ItemType Directory -Force -Path (Split-Path $WeChatTokenFile) | Out-Null
    Set-Content -Path $WeChatTokenFile -Value ([guid]::NewGuid().ToString('N')) -Encoding ascii
  }
  (Get-Content $WeChatTokenFile -Raw).Trim()
}

# DSH 3080 自带启动令牌（每次启动重新生成），日志里会打一行「dsh web: <带令牌地址>」。
# 这里把那行的地址取出来用；取不到就退回不带令牌的地址，靠浏览器里的 30 天 Cookie 兜底。
function Get-DshUrl {
  if (Test-Path $DshLog) {
    $text = Get-Content $DshLog -Raw -ErrorAction SilentlyContinue
    if ($text) {
      $hits = [regex]::Matches($text, 'dsh web:\s*(\S+)')
      if ($hits.Count -gt 0) { return $hits[$hits.Count - 1].Groups[1].Value.Trim() }
    }
  }
  return $DshWeb
}

# 打开 DSH 控制台：直接带令牌，省得每次手动拼 token。
function Open-Dsh {
  Start-Process (Get-DshUrl)
}

# QQ 是否已登录成功（NapCat 上线）；用于决定能不能私聊推送。
function Test-QqOnline {
  try {
    $r = Invoke-RestMethod -Uri "$QqControl/internal/health" `
      -Headers @{ 'X-Control-Token' = (Get-ControlToken) } -TimeoutSec 3
    return [bool]$r.online
  }
  catch { return $false }
}

# 通过 QQ 控制口给主人本人发一条私聊（控制口只放行主人）。发不出去就返回 $false。
function Send-OwnerPrivate([string]$Text) {
  $headers = @{ 'X-Control-Token' = (Get-ControlToken) }
  try {
    $cfg   = Invoke-RestMethod -Uri "$QqControl/internal/config" -Headers $headers -TimeoutSec 4
    $owner = $cfg.config.ownerQQ
    if (-not $owner) { return $false }
    $body  = @{ to = [int64]$owner; text = $Text } | ConvertTo-Json -Compress
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($body)
    Invoke-RestMethod -Uri "$QqControl/internal/send-private" -Method Post -Headers $headers `
      -ContentType 'application/json; charset=utf-8' -Body $bytes -TimeoutSec 8 | Out-Null
    return $true
  }
  catch { return $false }
}

# 等 QQ 登录成功后，把带令牌的 DSH 地址私聊给主人一次；超时或未上线就静默放弃，不影响启动。
function Invoke-NotifyDshUrl([int]$WaitSeconds = 120) {
  $deadline = (Get-Date).AddSeconds($WaitSeconds)
  while ((Get-Date) -lt $deadline -and -not (Test-QqOnline)) { Start-Sleep -Seconds 5 }
  if (-not (Test-QqOnline)) { return }
  $url = Get-DshUrl
  [void](Send-OwnerPrivate "大肥鱼已经起来了。控制台地址（本机浏览器点开一次即可，之后免令牌）：$url")
}

# 用 .NET 起一个「无窗口、与调用者控制台解绑」的常驻进程。
# 关键点：CreateNoWindow + 子进程自己把输出重定向到文件（不用管道），
# 这样关掉启动窗口 / 终端也不会把服务一起带走。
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

# 等某个端口进入监听，超时返回 $false。
function Wait-Port([int]$Port, [int]$TimeoutSeconds) {
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  while ((Get-Date) -lt $deadline) {
    if (Test-Port $Port) { return $true }
    Start-Sleep -Milliseconds 500
  }
  return $false
}

# 微信通道单独一个入口：sidecar(8082) → 适配器(8083)，缺哪个补哪个。
# 适配器只在 sidecar 探活通过后才进监听，所以必须先等 8082 就绪。
function Start-WeChatChannel {
  if (-not (Test-Path $Py)) {
    Write-Host "未找到 $Py，跳过微信通道（QQ / 面板不受影响）。"
    return
  }
  if (-not (Test-Port 8082)) {
    if (-not $Quiet) { Write-Host '[微信] sidecar (8082)…' }
    Start-Hidden 'wechat-sidecar' (Join-Path $Root 'packages\dafeiyu-wechat\sidecar') "$Py wechat_sidecar.py"
    if (-not (Wait-Port 8082 30)) {
      Write-Host '[微信] sidecar 30 秒内没就绪，先不起适配器；看 logs\wechat-sidecar.err.log。'
      return
    }
  }
  if (-not (Test-Port 8083)) {
    if (-not $Quiet) { Write-Host '[微信] 适配器 (8083)…' }
    Start-Hidden 'wechat' (Join-Path $Root 'packages\dafeiyu-wechat') 'npm start'
  }
}

function Invoke-Start {
  New-Item -ItemType Directory -Force -Path $Logs | Out-Null
  # 这些环境变量会被下面启动的子进程继承
  $env:DSH_HOME = Join-Path $Root '.dsh'
  $env:DAFEIYU_QQ_CONTROL_TOKEN = Get-ControlToken
  $wechatToken = Get-WeChatToken
  $env:DAFEIYU_WECHAT_SIDECAR_TOKEN = $wechatToken
  $env:DAFEIYU_WECHAT_CONTROL_TOKEN = $wechatToken

  if (Test-Port 8790) {
    # 主体已在跑。以前这里直接 return，导致后加的微信两进程永远起不来；现在只补缺口。
    if (-not $Quiet) { Write-Host '大肥鱼主体已经在运行了，检查微信通道…' }
    Start-WeChatChannel
    if (-not $Quiet) { Start-Process $PanelUrl }
    return
  }

  if (-not $Quiet) { Write-Host '[1/5] 路由 router (8787)…' }
  Start-Hidden 'router' (Join-Path $Root 'packages\dafeiyu-router') 'npm start'
  Start-Sleep -Seconds 5

  if (-not $Quiet) { Write-Host '[2/5] QQ 适配器 (8080/8081)…' }
  Start-Hidden 'qq' (Join-Path $Root 'packages\dafeiyu-qq') 'npm start'

  if (-not $Quiet) { Write-Host '[3/5] DSH Web (3080)…' }
  Start-Hidden 'dsh' $Root 'npx -y @deepseek-ai/dsh@0.2.2-rc.5 web --no-open'

  if (-not $Quiet) { Write-Host '[4/5] 控制面板 (8790)…' }
  Start-Hidden 'panel' (Join-Path $Root 'packages\dafeiyu-panel') 'npm start'
  Start-Sleep -Seconds 6

  Start-WeChatChannel

  if (-not $Quiet) { Write-Host '[5/5] NapCat 注入 QQ (6099)…' }
  Start-Hidden 'napcat' (Join-Path $Root 'napcat-shell') "echo.| launcher-user.bat -q $QqNumber"

  if (-not $Quiet) {
    Write-Host ''
    Write-Host '已全部拉起（路由 / QQ / 微信 / DSH / 面板，约 20-40 秒陆续就绪）。正在打开控制面板…'
    Start-Sleep -Seconds 8
    Start-Process $PanelUrl
  }

  # 等 QQ 登录成功后，把带令牌的 DSH 地址私聊给主人一次（失败不影响启动）。
  Invoke-NotifyDshUrl
}

function Invoke-Stop {
  if (-not $Quiet) {
    $ans = Read-Host '确认停止全部大肥鱼进程吗？(Y/N)'
    if ($ans -notmatch '^[Yy]') { Write-Host '已取消。'; return }
  }

  $procIds = @()
  foreach ($p in $Ports) {
    $conn = Get-NetTCPConnection -State Listen -LocalPort $p -ErrorAction SilentlyContinue
    if ($conn) { $procIds += ($conn | Select-Object -ExpandProperty OwningProcess) }
  }
  $procIds = $procIds | Sort-Object -Unique

  if ($procIds) {
    foreach ($procId in $procIds) {
      try { Stop-Process -Id $procId -Force -ErrorAction Stop; Write-Host "已停止进程 $procId" }
      catch { Write-Host "停止进程 $procId 失败：$($_.Exception.Message)" }
    }
  }
  else {
    Write-Host '没有发现监听中的大肥鱼进程。'
  }

  Write-Host '正在关闭 QQ / NapCat…'
  Get-Process -Name 'NapCatWinBootMain', 'QQ' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Write-Host '完成。'
}

function Invoke-Check {
  $token = ''
  if (Test-Path $TokenFile) { $token = (Get-Content $TokenFile -Raw).Trim() }
  $headers = @{ 'X-Control-Token' = $token }
  $wechatToken = ''
  if (Test-Path $WeChatTokenFile) { $wechatToken = (Get-Content $WeChatTokenFile -Raw).Trim() }
  $wechatHeaders = @{ 'X-Control-Token' = $wechatToken }

  $targets = @(
    @{ n = '路由router'; p = 8787; u = 'http://127.0.0.1:8787/health' },
    @{ n = 'QQ适配器';   p = 8080; u = '' },
    @{ n = 'QQ控制口';   p = 8081; u = 'http://127.0.0.1:8081/internal/health' },
    @{ n = '控制面板';   p = 8790; u = 'http://127.0.0.1:8790/api/auth/state' },
    @{ n = 'DSH Web';    p = 3080; u = '' },
    @{ n = 'NapCat';     p = 6099; u = '' },
    @{ n = '微信sidecar'; p = 8082; u = '' },
    @{ n = '微信适配器'; p = 8083; u = 'http://127.0.0.1:8083/internal/health'; h = $wechatHeaders }
  )

  $bad = 0
  foreach ($x in $targets) {
    $listening = Test-Port $x.p
    $code = '--'
    if ($x.u) {
      $h = if ($x.h) { $x.h } else { $headers }
      try { $r = Invoke-WebRequest -Uri $x.u -Headers $h -TimeoutSec 4 -UseBasicParsing; $code = [string]$r.StatusCode }
      catch { $code = 'X' }
    }
    $mark = '[ OK ]'; $state = '未监听'
    if ($listening) { $state = '监听中' }
    if (-not $listening) { $mark = '[FAIL]'; $bad++ }
    elseif ($code -eq 'X') { $mark = '[WARN]' }
    Write-Host ("{0} {1,-12} 端口 {2}  {3}  HTTP {4}" -f $mark, $x.n, $x.p, $state, $code)
  }

  Write-Host ''
  if ($bad -eq 0) { Write-Host '结论：八个服务端口全部在监听，程序已启动。' }
  else { Write-Host "结论：有 $bad 个服务没起来；先停止再启动，或看 logs 目录里的 *.err.log。" }
}

function New-Lnk([string]$Path, [string]$Target, [string]$ArgLine, [string]$WorkDir, [int]$Style) {
  $sh = New-Object -ComObject WScript.Shell
  $lnk = $sh.CreateShortcut($Path)
  $lnk.TargetPath = $Target
  if ($ArgLine) { $lnk.Arguments = $ArgLine }
  if ($WorkDir) { $lnk.WorkingDirectory = $WorkDir }
  $lnk.WindowStyle = $Style
  $lnk.Save()
}

function Invoke-Install {
  $desktop = [Environment]::GetFolderPath('Desktop')
  $startup = [Environment]::GetFolderPath('Startup')

  $argStart = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Minimized -File `"$Self`" -Action start"
  $argStop = "-NoProfile -ExecutionPolicy Bypass -File `"$Self`" -Action stop"
  $argCheck = "-NoProfile -ExecutionPolicy Bypass -File `"$Self`" -Action check"

  New-Lnk (Join-Path $desktop '大肥鱼 启动.lnk')    $Pwsh $argStart $Root 7
  New-Lnk (Join-Path $desktop '大肥鱼 停止.lnk')    $Pwsh $argStop  $Root 1
  New-Lnk (Join-Path $desktop '大肥鱼 自检.lnk')    $Pwsh $argCheck $Root 1
  New-Lnk (Join-Path $desktop '大肥鱼 面板.lnk')    'cmd.exe' "/c start `"`" $PanelUrl" $Root 7
  New-Lnk (Join-Path $desktop '大肥鱼 DSH.lnk')     $Pwsh "-NoProfile -ExecutionPolicy Bypass -File `"$Self`" -Action dsh" $Root 7
  New-Lnk (Join-Path $startup '大肥鱼(开机自启).lnk') $Pwsh "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Self`" -Action start -Quiet" $Root 7

  Write-Host '已在桌面创建快捷方式：大肥鱼 启动 / 停止 / 自检 / 面板 / DSH'
  Write-Host '（「启动」会一并拉起路由、QQ、微信通道、DSH 和面板；微信仅私聊开放。）'
  Write-Host '已设置开机自启：登录 Windows 后自动静默启动。'
}

function Invoke-Uninstall {
  $desktop = [Environment]::GetFolderPath('Desktop')
  $startup = [Environment]::GetFolderPath('Startup')
  $targets = @(
    (Join-Path $desktop '大肥鱼 启动.lnk'),
    (Join-Path $desktop '大肥鱼 停止.lnk'),
    (Join-Path $desktop '大肥鱼 自检.lnk'),
    (Join-Path $desktop '大肥鱼 面板.lnk'),
    (Join-Path $desktop '大肥鱼 DSH.lnk'),
    (Join-Path $startup '大肥鱼(开机自启).lnk')
  )
  foreach ($t in $targets) { if (Test-Path $t) { Remove-Item $t -Force; Write-Host "已删除 $t" } }
  Write-Host '完成。'
}

switch ($Action) {
  'start' { Invoke-Start }
  'stop' { Invoke-Stop }
  'check' { Invoke-Check }
  'install-shortcuts' { Invoke-Install }
  'uninstall-shortcuts' { Invoke-Uninstall }
  'panel' { Start-Process $PanelUrl }
  'dsh' { Open-Dsh }
}

if (-not $Quiet -and $Action -in @('stop', 'check', 'install-shortcuts', 'uninstall-shortcuts')) {
  Write-Host ''
  Read-Host '按回车关闭' | Out-Null
}
