# 兼容入口：只重启 DSH Web（3080）。
# 真正的实现（以及「只重启路由 8787」）在 restart-service.ps1。
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File d:\DaFeiYu\scripts\restart-dsh.ps1
& (Join-Path $PSScriptRoot 'restart-service.ps1') -Service dsh
exit $LASTEXITCODE
