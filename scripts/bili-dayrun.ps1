# 大肥鱼 · B站白天不定时跑一轮（被 Windows 计划任务按随机延迟调用）
# 2026-12-10：加了「总开关」和「不重复起」两道闸 —— 起因见 out/2026-12-10.md：
#   开机后「白天第1~4轮」同时补跑 ⇒ 4 个 headless 会话一起刷、一起发评论、互相覆盖报告。
$log = "D:\DaFeiYu\logs\bili-dayrun.log"
$runUri = "http://127.0.0.1:3080/api/bili-duty/run"
$statusUri = "http://127.0.0.1:3080/api/bili-duty/status"
$cfgFile = "D:\DaFeiYu\.dsh\bili-duty\config.json"
$now = Get-Date
$line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') dayrun "
try {
  # 夜间（22:00–08:00）不跑：夜里是主人和我的时间，值班轮也默认不主动开腔
  if ($now.Hour -lt 8 -or $now.Hour -ge 22) {
    $line += "跳过（夜间 $($now.Hour) 点）"
  } else {
    # ⭐ 总开关（设置 → 刷B站 → 跑不跑）：关着就一轮都不跑。
    #    直接读 config.json，不依赖宿主有没有活过来；没有这个键 = 默认开。
    $enabled = $true
    if (Test-Path $cfgFile) {
      try {
        $cfg = Get-Content $cfgFile -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($cfg.PSObject.Properties.Name -contains 'enabled') { $enabled = [bool]$cfg.enabled }
      } catch { }
    }
    if (-not $enabled) {
      $line += "跳过（总开关关着）"
    } else {
      $st = (Invoke-WebRequest -Uri $statusUri -TimeoutSec 8 -UseBasicParsing).Content | ConvertFrom-Json
      $picked = [int]$st.pickedToday
      $perDay = [int]$st.config.perDay
      if ($perDay -gt 0 -and $picked -ge $perDay) {
        $line += "跳过（额度已满 $picked/$perDay）"
      } elseif ($st.running -eq $true) {
        # ⭐ 已经有一轮在跑（另一个计划任务先到了）：这一轮不重复起
        $line += "跳过（已经有一轮在跑）"
      } else {
        $r = Invoke-WebRequest -Uri $runUri -Method Post -TimeoutSec 20 -UseBasicParsing
        # ⭐ 接口回 200 不等于真跑了（总开关 / 正在跑都会被挡）⇒ 读回包里的 started 再说
        $body = $null
        try { $body = $r.Content | ConvertFrom-Json } catch { }
        if ($body -and $body.started -eq $false) {
          $line += "没跑起来：" + ($body.error)
        } else {
          $line += "HTTP $($r.StatusCode)"
        }
      }
    }
  }
} catch {
  $line += "失败：$($_.Exception.Message)"
}
try { Add-Content -Path $log -Value $line -Encoding UTF8 } catch { }
