# =====================================================================
#  大肥鱼服务器引导脚本（一次性）
#  用法：RDP 登录 <SERVER_IP>（Administrator）→ 右键开始菜单 →
#        「Windows PowerShell (管理员)」→ 整段粘贴 → 回车
#  作用：开 SSH（仅密钥登录 Administrator 的 key）、放行 22/51820、
#        设时区与电源。跑完把最后几行输出发回来。
# =====================================================================
$ErrorActionPreference = 'Stop'

Write-Host '== 1/5 时区与电源 ==' -ForegroundColor Cyan
Set-TimeZone -Id 'China Standard Time'
powercfg /change standby-timeout-ac 0
powercfg /change monitor-timeout-ac 0
powercfg /change hibernate-timeout-ac 0

Write-Host '== 2/5 安装并启动 OpenSSH Server ==' -ForegroundColor Cyan
$cap = Get-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0
if ($cap.State -ne 'Installed') {
    Add-WindowsCapability -Online -Name $cap.Name | Out-Null
}
Set-Service sshd -StartupType Automatic
Start-Service sshd

Write-Host '== 3/5 写入部署公钥（Administrator）==' -ForegroundColor Cyan
$keyFile = 'C:\ProgramData\ssh\administrators_authorized_keys'
$pub = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIErpPUKYjiTXBd/l4v4idATBqxLqLJL/XQMc8xwpt8JC dafeiyu-deploy'
if (Test-Path $keyFile) {
    $old = Get-Content $keyFile -Raw
    if ($old -notmatch [regex]::Escape($pub)) { Add-Content -Path $keyFile -Value $pub -Encoding ascii }
} else {
    Set-Content -Path $keyFile -Value $pub -Encoding ascii
}
# 只允许 SYSTEM 与 Administrators 访问（否则 sshd 拒绝使用该文件）
icacls $keyFile /inheritance:r /grant '*S-1-5-18:F' /grant '*S-1-5-32-544:F' | Out-Null

Write-Host '== 4/5 防火墙 ==' -ForegroundColor Cyan
Remove-NetFirewallRule -DisplayName 'DaFeiYu-SSH' -ErrorAction SilentlyContinue
New-NetFirewallRule -DisplayName 'DaFeiYu-SSH' -Direction Inbound -Protocol TCP -LocalPort 22 -Action Allow | Out-Null
Remove-NetFirewallRule -DisplayName 'DaFeiYu-WireGuard' -ErrorAction SilentlyContinue
New-NetFirewallRule -DisplayName 'DaFeiYu-WireGuard' -Direction Inbound -Protocol UDP -LocalPort 51820 -Action Allow | Out-Null

Write-Host '== 5/5 自检 ==' -ForegroundColor Cyan
Get-Service sshd | Select-Object Name, Status, StartType | Format-Table -AutoSize
Write-Host 'SSH 主机指纹：'
ssh-keygen -lf C:\ProgramData\ssh\ssh_host_ed25519_key.pub
Write-Host ''
Write-Host '================================================' -ForegroundColor Green
Write-Host ' 引导完成。回本地对助手说「好了」即可。' -ForegroundColor Green
Write-Host '================================================' -ForegroundColor Green
