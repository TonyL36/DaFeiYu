# 大肥鱼 · B站白天不定时跑一轮（被 Windows 计划任务按随机延迟调用）
$log = "C:\DaFeiYu\logs\bili-dayrun.log"
$runUri = "http://127.0.0.1:3080/api/bili-duty/run"
$statusUri = "http://127.0.0.1:3080/api/bili-duty/status"
$now = Get-Date
$line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') dayrun "
try {
  # 夜间（22:00–08:00）不跑：夜里是主人和我的时间，值班轮也默认不主动开腔
  if ($now.Hour -lt 8 -or $now.Hour -ge 22) {
    $line += "跳过（夜间 $($now.Hour) 点）"
  } else {
    $st = (Invoke-WebRequest -Uri $statusUri -TimeoutSec 8 -UseBasicParsing).Content | ConvertFrom-Json
    $picked = [int]$st.pickedToday
    $perDay = [int]$st.config.perDay
    if ($perDay -gt 0 -and $picked -ge $perDay) {
      $line += "跳过（额度已满 $picked/$perDay）"
    } else {
      $r = Invoke-WebRequest -Uri $runUri -Method Post -TimeoutSec 20 -UseBasicParsing
      $line += "HTTP $($r.StatusCode)"
    }
  }
} catch {
  $line += "失败：$($_.Exception.Message)"
}
try { Add-Content -Path $log -Value $line -Encoding UTF8 } catch { }
