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
#   动作：start | napcat | stop | check | install-shortcuts | uninstall-shortcuts | panel | dsh
#   napcat 仅拉起 NapCat；-QrOnly 跳过快速登录，直接等扫码。
param(
  [ValidateSet('start', 'napcat', 'wechat', 'stop', 'check', 'install-shortcuts', 'uninstall-shortcuts', 'panel', 'dsh')]
  [string]$Action = 'start',
  [switch]$Quiet,
  [switch]$QrOnly
)

$ErrorActionPreference = 'Stop'

# 本地版路径写死 D:\DaFeiYu（服务器版是 C:\DaFeiYu）。两套部署各自独立、各自回滚。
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
# 微信 sidecar 依赖本机 Python 3；2026-12 起本机在 C:\Program Files\Python312，D: 是旧位置。
$Py        = ''
foreach ($cand in @('C:\Program Files\Python312\python.exe', 'D:\Python\Python313\python.exe')) {
  if (Test-Path $cand) { $Py = $cand; break }
}
if (-not $Py) {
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

function Start-NapCatChannel {
  if (Test-Port 6099) { return $true }

  $dir = Join-Path $Root 'napcat-shell'
  $required = @('launcher-user.bat', 'NapCatWinBootMain.exe', 'NapCatWinBootHook.dll', 'qqnt.json', 'loadNapCat.js', 'napcat.mjs')
  $missing = @($required | Where-Object { -not (Test-Path -LiteralPath (Join-Path $dir $_) -PathType Leaf) })
  if ($missing.Count) {
    Write-Warning ('NapCat Shell 缺少文件：{0}。请按 docs\mvp2-qq-napcat-guide.md 恢复完整安装包。' -f ($missing -join ', '))
    return $false
  }

  $launchers = @(Get-Process -Name 'NapCatWinBootMain' -ErrorAction SilentlyContinue | Where-Object { -not $_.HasExited })
  if (-not $launchers.Count) {
    $sessionId = (Get-Process -Id $PID).SessionId
    $qq = @(Get-Process -Name 'QQ' -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $sessionId -and -not $_.HasExited })
    if ($qq.Count) {
      Write-Warning '当前 Windows 会话还有 QQ 在运行。请在托盘退出 QQ 后再试；启动器不会强制关闭它。'
      return $false
    }

    $loginArg = ''
    if (-not $QrOnly -and $QqNumber) {
      if ($QqNumber -notmatch '\A[1-9][0-9]{4,11}\z') {
        Write-Warning 'bot-account.txt 或 DAFEIYU_QQ_BOT 不是有效的 QQ 号，已跳过 NapCat 启动；也可用 -QrOnly 直接扫码。'
        return $false
      }
      $loginArg = " -q $QqNumber"
    }
    New-Item -ItemType Directory -Force -Path $Logs | Out-Null
    if (-not $Quiet) { Write-Host '[NapCat] 正在启动 WebUI (6099)…' }
    Start-Hidden 'napcat' $dir "echo.| launcher-user.bat$loginArg"
  }

  if (Wait-Port 6099 15) {
    if (-not $Quiet) { Write-Host '[NapCat] WebUI 已启动；这不代表 QQ 已登录。如需扫码，请打开 http://127.0.0.1:6099。' }
    return $true
  }
  Write-Warning 'NapCat WebUI 在 15 秒内未监听 6099。检查 logs\napcat.out.log、napcat.err.log 与 Windows「应用程序」事件（QQ.exe）；此时不能从面板登录。'
  return $false
}

# 微信通道单独一个入口：sidecar(8082) → 适配器(8083)，缺哪个补哪个。
# 适配器只在 sidecar 探活通过后才进监听，所以必须先等 8082 就绪。
function Start-WeixinClient {
  # 微信客户端不在跑时自动拉起（登录态在客户端里，登录后 UIA 才能用）。
  if (Get-Process -Name 'Weixin' -ErrorAction SilentlyContinue) { return }
  $exe = $null
  foreach ($cand in @('C:\Tencent\Weixin\Weixin.exe', 'D:\Weixin\Weixin.exe')) {
    if (Test-Path $cand) { $exe = $cand; break }
  }
  if (-not $exe) {
    Write-Host '[微信] 没找到 Weixin.exe，跳过自动启动客户端。'
    return
  }
  if (-not $Quiet) { Write-Host '[微信] 微信客户端没在跑，自动启动…' }
  Start-Process -FilePath $exe | Out-Null
  for ($i = 0; $i -lt 20; $i++) {
    if (Get-Process -Name 'Weixin' -ErrorAction SilentlyContinue) { break }
    Start-Sleep -Milliseconds 500
  }
  # 客户端启动到窗口可枚举/库可解密还要几秒；不追求精确，后面的探针会补。
  Start-Sleep -Seconds 6
}

function Start-WeChatChannel {
  # UIA 只能看同一个 Windows 会话：session 0（SYSTEM 开机任务）里起的 sidecar
  # 永远看不到用户桌面上的微信窗口。开机任务跳过，交给登录时运行的
  # 「DaFeiYu-WeChat」任务在交互会话里起（UIA 依赖已登录且未锁屏的桌面）。
  if ((Get-Process -Id $PID).SessionId -eq 0) {
    if (-not $Quiet) { Write-Host '[微信] 当前在 session 0（非交互桌面），跳过；登录后由 DaFeiYu-WeChat 任务拉起。' }
    return
  }
  Start-WeixinClient
  if (-not (Test-Path $Py)) {
    Write-Host "未找到 $Py，跳过微信通道（QQ / 面板不受影响）。"
    return
  }
  if (-not (Test-Port 8082)) {
    if (-not $Quiet) { Write-Host '[微信] sidecar (8082)…' }
    Start-Hidden 'wechat-sidecar' (Join-Path $Root 'packages\dafeiyu-wechat\sidecar') "`"$Py`" wechat_sidecar.py"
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

function Invoke-WeChatOnly {
  New-Item -ItemType Directory -Force -Path $Logs | Out-Null
  # 自己写一行启动记录再放手：不靠外层 cmd 的 `>>` 重定向（子进程会继承文件句柄，把日志锁死）。
  try {
    $sidNow = (Get-Process -Id $PID).SessionId
    Add-Content -Path (Join-Path $Logs 'wechat-task.log') -Encoding UTF8 `
      -Value ("==== {0} session={1} ====" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $sidNow)
  } catch { }
  $wechatToken = Get-WeChatToken
  $env:DAFEIYU_WECHAT_SIDECAR_TOKEN = $wechatToken
  $env:DAFEIYU_WECHAT_CONTROL_TOKEN = $wechatToken
  Start-WeChatChannel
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
    # 面板已经在跑不代表聊天通道正常；只补缺失组件，不停止现有服务。
    if (-not $Quiet) { Write-Host '大肥鱼面板已经在运行，检查 QQ / NapCat / 微信通道…' }
    if (-not (Test-Port 8081)) {
      Start-Hidden 'qq' (Join-Path $Root 'packages\dafeiyu-qq') 'npm start'
      # 2026-12-07：开机时 tsx 偶发启动挂起（进程在、8081 不监听、日志只有 npm 两行）。
      # 这里等 60 秒，没起来就杀掉重启一次；重启仍失败则告警，交给 logs\qq.out.log 的「启动：」行定位。
      if (-not (Wait-Port 8081 60)) {
        if (-not $Quiet) { Write-Host '[2/5] QQ 适配器 60 秒内没监听 8081，自动重启一次…' }
        Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
          Where-Object { $_.CommandLine -match 'dafeiyu-qq' -and $_.CommandLine -match 'src[\\/]cli\.ts' } |
          ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
        Start-Sleep -Seconds 2
        Start-Hidden 'qq' (Join-Path $Root 'packages\dafeiyu-qq') 'npm start'
        if (-not (Wait-Port 8081 60)) {
          Write-Warning 'QQ 适配器重启后仍未监听 8081；看 logs\qq.out.log 的「启动：」阶段行与 qq.err.log。'
        }
      }
    }
    [void](Start-NapCatChannel)
    Start-WeChatChannel
    if (-not $Quiet) { Start-Process $PanelUrl }
    return
  }

  if (-not $Quiet) { Write-Host '[1/5] 路由 router (8787)…' }
  Start-Hidden 'router' (Join-Path $Root 'packages\dafeiyu-router') 'npm start'
  Start-Sleep -Seconds 5

  if (-not $Quiet) { Write-Host '[2/5] QQ 适配器 (8080/8081)…' }
  Start-Hidden 'qq' (Join-Path $Root 'packages\dafeiyu-qq') 'npm start'
  # 2026-12-07：开机时 tsx 偶发启动挂起（进程在、8081 不监听、日志只有 npm 两行）。
  # 这里等 60 秒，没起来就杀掉重启一次；重启仍失败则告警，交给 logs\qq.out.log 的「启动：」行定位。
  if (-not (Wait-Port 8081 60)) {
    if (-not $Quiet) { Write-Host '[2/5] QQ 适配器 60 秒内没监听 8081，自动重启一次…' }
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
      Where-Object { $_.CommandLine -match 'dafeiyu-qq' -and $_.CommandLine -match 'src[\\/]cli\.ts' } |
      ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Seconds 2
    Start-Hidden 'qq' (Join-Path $Root 'packages\dafeiyu-qq') 'npm start'
    if (-not (Wait-Port 8081 60)) {
      Write-Warning 'QQ 适配器重启后仍未监听 8081；看 logs\qq.out.log 的「启动：」阶段行与 qq.err.log。'
    }
  }

  if (-not $Quiet) { Write-Host '[3/5] DSH Web (3080)…' }
  Start-Hidden 'dsh' $Root 'npx -y @deepseek-ai/dsh@0.2.2-rc.5 web --no-open'

  if (-not $Quiet) { Write-Host '[4/5] 控制面板 (8790)…' }
  Start-Hidden 'panel' (Join-Path $Root 'packages\dafeiyu-panel') 'npm start'
  Start-Sleep -Seconds 6

  Start-WeChatChannel

  $napcatReady = Start-NapCatChannel

  if (-not $Quiet) {
    Write-Host ''
    Write-Host '已发送启动请求。正在打开控制面板；各通道状态以自检为准。'
    Start-Process $PanelUrl
  }

  # NapCat 未就绪时没有必要等待 QQ 登录。
  if ($napcatReady) { Invoke-NotifyDshUrl }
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
  'napcat' { if (-not (Start-NapCatChannel)) { exit 1 } }
  'wechat' { Invoke-WeChatOnly }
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
