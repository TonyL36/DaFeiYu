# 服务器访问手册（Runbook）

- 日期：2026-12-07
- 适用：Windows Server 2022 上的大肥鱼（面板 8790 / DSH 3080 / QQ / 微信 / 路由）
- 目标：**在家里或手机上，用浏览器和几个客户端，随时进去看面板、DSH、桌面**，且不把任何业务端口暴露到公网。
- 前置：[服务器选型与远程访问设计](superpowers/specs/2026-12-05-server-sourcing-and-remote-access.md)、[部署包说明](../../DEPLOY.md)（解压后生成）

---

## 0. 最终形态

```
家里笔记本 (10.8.0.2) ─┐
                      ├─ WireGuard 加密隧道 ──▶ 服务器 (公网 IP, 10.8.0.1)
手机 (10.8.0.3) ──────┘                          ├─ RDP 3389   ← 只对 10.8.0.0/24
                                                  ├─ SSH 22     ← 只对 10.8.0.0/24
                                                  └─ 8790 / 3080 ← 只绑 127.0.0.1，靠 SSH 转发
```

公网只开一个口：**UDP 51820**。其余全部走隧道。

---

## 1. 先填这张表

后面所有命令里的 `<...>` 都从这里取。

| 项 | 值 | 备注 |
| --- | --- | --- |
| 云厂商 | `<阿里云/腾讯云/京东云/…>` | 安全组在厂商控制台 |
| 公网 IP | `<1.2.3.4>` | 控制台首页能看到 |
| 服务器管理员 | `Administrator` | 首次 RDP 用它 |
| 服务账号 | `dafeiyu` | 建议单独建，跑服务和 SSH |
| WireGuard 网段 | `10.8.0.0/24` | 固定，别改 |
| 服务器 WG 地址 | `10.8.0.1` | |
| 笔记本 WG 地址 | `10.8.0.2` | |
| 手机 WG 地址 | `10.8.0.3` | |

> 填完把这份文件当内部资料，别外发（里面有网络结构）。

---

## 2. 端口与地址速查

| 端口 | 服务 | 绑定 | 谁能访问 |
| --- | --- | --- | --- |
| 51820/UDP | WireGuard | 0.0.0.0 | 公网（唯一入口） |
| 3389 | RDP | 0.0.0.0 | 仅 10.8.0.0/24 |
| 22 | SSH | 0.0.0.0 | 仅 10.8.0.0/24 |
| 8790 | 控制面板 | 127.0.0.1 | 仅本机（SSH 隧道 / RDP 桌面） |
| 3080 | DSH Web | 127.0.0.1 | 同上 |
| 8787 | 模型路由 | 127.0.0.1 | 内部 |
| 8080/8081 | QQ 适配器 | 127.0.0.1 | 内部 |
| 8082/8083 | 微信 sidecar/适配器 | 127.0.0.1 | 内部 |
| 6099 | NapCat WebUI | 127.0.0.1 | 内部（RDP 桌面里用） |

---

## 3. 第一次进服务器

### 3.1 云控制台 VNC（永远可用，先练手）

厂商控制台 → 实例 → 「远程连接 / VNC」。这是**唯一不依赖网络配置**的入口，WireGuard 配坏了也进得去。

进去先做四件事（管理员 PowerShell）：

```powershell
# 1) 时区、电源、屏幕
Set-TimeZone -Id 'China Standard Time'
powercfg /change standby-timeout-ac 0
powercfg /change monitor-timeout-ac 0
powercfg /change hibernate-timeout-ac 0

# 2) 确认是桌面体验（不是 Server Core）
(Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').InstallationType   # 应为 Server

# 3) 建服务账号（跑服务 + SSH，不用 Administrator 日常跑）
net user dafeiyu '<强密码>' /add
net localgroup "Remote Desktop Users" dafeiyu /add

# 4) 打开 RDP（云镜像一般已开）
Set-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server' -Name fDenyTSConnections -Value 0
Enable-NetFirewallRule -DisplayGroup "远程桌面"
```

### 3.2 RDP（WireGuard 配好之后）

本机：`mstsc /v:10.8.0.1`，账号 `dafeiyu`。

**第一次登录后必做**：装完微信/QQ 后，RDP 断开会让桌面锁屏，微信 UIA 直接失效。仓库里的 `deploy\windows\keep-session.ps1` 就是干这个的（监听 RDP 断开事件 → `tscon` 切回 console），部署时一定要注册：

```powershell
cd D:\DaFeiYu
.\deploy\windows\keep-session.ps1
```

### 3.3 SSH（Trae、隧道都要用）

见第 5 节。

---

## 4. 配 WireGuard（一次，约 20 分钟）

> 为什么不用 Tailscale：国内 DERP 中继经常抽风。自建 WireGuard 只依赖你自己服务器的 UDP，最稳。

### 4.1 服务器端

```powershell
# 安装（任选其一）
winget install --id WireGuard.WireGuard -e
# 或从 https://www.wireguard.com/install/ 下载 Windows 版

# 生成密钥对（wg.exe 随 WireGuard 安装）
$wg = 'C:\Program Files\WireGuard\wg.exe'
& $wg genkey | Set-Content C:\WireGuard\server.key
Get-Content C:\WireGuard\server.key | & $wg pubkey | Set-Content C:\WireGuard\server.pub
```

`C:\WireGuard\wg0.conf`：

```ini
[Interface]
Address = 10.8.0.1/24
ListenPort = 51820
PrivateKey = <服务器私钥>

[Peer]
# 笔记本
PublicKey = <笔记本公钥>
AllowedIPs = 10.8.0.2/32

[Peer]
# 手机
PublicKey = <手机公钥>
AllowedIPs = 10.8.0.3/32
```

安装为服务（开机自启、断线自动恢复）：

```powershell
& 'C:\Program Files\WireGuard\wireguard.exe' /installtunnelservice C:\WireGuard\wg0.conf
Get-Service WireGuardTunnel$wg0     # 应为 Running
```

防火墙：

```powershell
New-NetFirewallRule -DisplayName 'WireGuard' -Direction Inbound -Protocol UDP -LocalPort 51820 -Action Allow
New-NetFirewallRule -DisplayName 'RDP-WG'     -Direction Inbound -Protocol TCP -LocalPort 3389 -RemoteAddress 10.8.0.0/24 -Action Allow
New-NetFirewallRule -DisplayName 'SSH-WG'     -Direction Inbound -Protocol TCP -LocalPort 22   -RemoteAddress 10.8.0.0/24 -Action Allow
```

**厂商安全组**：入站只留 `UDP 51820`（来源 `0.0.0.0/0`），其余全删——包括 3389 和 22。这是最关键的一步。

### 4.2 笔记本

装 WireGuard 客户端 → 新建隧道：

```ini
[Interface]
Address = 10.8.0.2/24
PrivateKey = <笔记本私钥>

[Peer]
PublicKey = <服务器公钥>
Endpoint = <公网 IP>:51820
AllowedIPs = 10.8.0.0/24
PersistentKeepalive = 25
```

`AllowedIPs` 只写 `10.8.0.0/24`（分流），不影响你正常上网。

### 4.3 手机

同一个配置，`Address = 10.8.0.3/24`。WireGuard App 支持扫码导入（把配置生成二维码）。

### 4.4 验证

```powershell
ping 10.8.0.1
Test-NetConnection 10.8.0.1 -Port 3389
Test-NetConnection 10.8.0.1 -Port 22
```

三个都通，网络层就算成了。

---

## 5. 配 SSH

### 5.1 服务器

```powershell
Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0
Set-Service sshd -StartupType Automatic
Start-Service sshd
```

**如果这条报 `0x800f0954`**（京东云等云镜像常把 Windows Update 关掉），改离线装：

```powershell
iwr https://github.com/PowerShell/Win32-OpenSSH/releases/download/v9.5.0.0p1-Beta/OpenSSH-Win64.zip -OutFile C:\osh.zip
Expand-Archive C:\osh.zip C:\osh -Force
C:\osh\OpenSSH-Win64\install-sshd.ps1
Set-Service sshd -StartupType Automatic
Start-Service sshd
```

装了 sshd 之后，公钥落点用 `C:\ProgramData\ssh\administrators_authorized_keys`（Administrator 登录），
并把 ACL 收紧：`icacls 该文件 /inheritance:r /grant '*S-1-5-18:F' /grant '*S-1-5-32-544:F'`。

### 5.2 本机密钥

```powershell
ssh-keygen -t ed25519 -C dafeiyu
type $env:USERPROFILE\.ssh\id_ed25519.pub
```

把公钥粘到服务器：

- `dafeiyu` 是普通用户 → `C:\Users\dafeiyu\.ssh\authorized_keys`
- 如果放进了 Administrators 组 → Windows 只认 `C:\ProgramData\ssh\administrators_authorized_keys`，且 ACL 只留 SYSTEM + Administrators

### 5.3 验证

```powershell
ssh dafeiyu@10.8.0.1 "hostname"
```

能返回主机名就对了。

---

## 6. 本机访问面板和 DSH

### 6.1 一键隧道（推荐）

```powershell
cd D:\DaFeiYu
.\deploy\windows\tunnel.ps1 -Server 10.8.0.1 -User dafeiyu -KeyFile $env:USERPROFILE\.ssh\id_ed25519
```

它做三件事：端口预检、起 `ssh -N`、断了 5 秒重连。日志在 `logs\tunnel.log`。

然后本机浏览器：

```
http://127.0.0.1:8790     控制面板
http://127.0.0.1:3080     DSH
```

### 6.2 手动命令（脚本坏了时用）

```powershell
ssh -N -L 8790:127.0.0.1:8790 -L 3080:127.0.0.1:3080 dafeiyu@10.8.0.1
```

**端口规则（实测，别改）**：

| 端口 | 能否改 | 原因 |
| --- | --- | --- |
| 面板 `8790` | ❌ **必须原样** | 面板 Origin 白名单写死 `http://127.0.0.1:8790`；换端口页面能开、登录 403 |
| DSH `3080` | ✅ 可换 13080 | DSH 不校验 Host/Origin；本机 3080 被本地 DSH 占时用 `-DshLocalPort 13080` |

### 6.3 面板首次进入

1. 打开 `http://127.0.0.1:8790`
2. 首次会进入**设置密码**（`/api/auth/setup`），设完自动登录
3. 密码存在 `D:\DaFeiYu\data\panel\credentials.json`；**忘了就删这个文件再刷新页面重设**
4. 登录失败有指数退避（1 秒起、最长 30 秒），连续错会被 429

### 6.4 DSH 的 token 在哪

DSH 每次启动重新生成令牌，地址会打进日志：

- 服务器上 `D:\DaFeiYu\logs\dsh.out.log` 里搜 `dsh web:`
- 或在服务器桌面跑 `.\dafeiyu.ps1 -Action dsh`，会直接用带令牌的地址打开浏览器
- 面板「总览」里也有 DSH 入口

带 token 的地址**不要当永久书签**——重启就失效；书签存 `http://127.0.0.1:3080` 即可，进去后按日志里的地址补 token。

### 6.5 建议的书签

```
面板   http://127.0.0.1:8790
DSH    http://127.0.0.1:3080
```

两个都只在隧道开着时有效，这是设计如此。

---

## 7. 手机访问

### 7.1 推荐：WireGuard + 微软远程桌面

1. 手机连 WireGuard（10.8.0.3）
2. 打开「Remote Desktop」App，添加 PC：`10.8.0.1`，账号 `dafeiyu`
3. 进桌面后，在服务器浏览器里开 `http://127.0.0.1:8790`

这是手机上唯一"什么都能干"的方式，也能顺手看微信/QQ。

### 7.2 为什么不能手机直接开面板网址

面板只认回环 Host（`127.0.0.1 / localhost / ::1`），你用 `http://10.8.0.1:8790` 会被自己的安全闸拦成 403。绕过去要么 SSH 端口转发（手机端用 Termius 之类），要么改代码拆闸——都不划算。

### 7.3 只想要"看一眼状态"

用 RDP 最省事；或者让大肥鱼每天把摘要私聊发到 QQ/微信（`dafeiyu.ps1` 已有的通知链路）。

---

## 8. 日常操作

### 8.1 开机 / 重启后

```powershell
cd D:\DaFeiYu
$env:DSH_HOME = 'D:\DaFeiYu\.dsh'
.\dafeiyu.ps1 -Action start
.\dafeiyu.ps1 -Action check      # 8 个端口全绿才算好
```

顺序有讲究：**路由(8787) + QQ 适配器(8080/8081) 先起，再拉 NapCat**，否则 NapCat 会一直重试 8080（不致命，但日志难看）。`start` 已经按这个顺序做了。

### 8.2 改完代码

```powershell
git -C D:\DaFeiYu diff            # 先审
.\dafeiyu.ps1 -Action stop
.\dafeiyu.ps1 -Action start
.\dafeiyu.ps1 -Action check
```

改面板前端还要 `npm --prefix packages/dafeiyu-panel run build:web`。

### 8.3 每天看一眼

| 看什么 | 在哪 |
| --- | --- |
| 端口全绿 | `dafeiyu.ps1 -Action check` |
| 面板的 QQ/微信卡是否在线 | `http://127.0.0.1:8790` |
| 微信是否还"可交互" | RDP 看微信窗口是否在、有没有锁屏 |
| 日志 | `D:\DaFeiYu\logs\`、面板「日志」页 |

### 8.4 备份

`deploy\windows\backup.ps1` 每天把 `data/`、`config/`、`.env`、`.dsh` 压到 `D:\Backups`，保留 14 天。注册计划任务：

```powershell
schtasks /Create /TN "DaFeiYu-Backup" /SC DAILY /ST 04:00 /RU SYSTEM /TR "powershell -NoProfile -ExecutionPolicy Bypass -File D:\DaFeiYu\deploy\windows\backup.ps1"
```

---

## 9. 排障速查

| 症状 | 先查 | 处置 |
| --- | --- | --- |
| 隧道秒断、日志连续失败 | `ssh dafeiyu@10.8.0.1` 能否手动连 | 密钥没配好 / sshd 没起 / 防火墙没放 10.8.0.0/24 |
| 面板打不开（连接被拒） | 隧道是否在跑、`Test-Port 8790` | 重启隧道；确认命令行里是 `-L 8790:127.0.0.1:8790` |
| 面板 403「Host 不是回环地址」 | 地址栏是不是 `10.8.0.1:8790` | 改回 `127.0.0.1:8790` |
| 面板能打开但**登录 403** | 本地端口是不是 8790 | 必须 8790，不能换 18790 之类 |
| 面板白屏 | 前端产物 | `npm --prefix packages/dafeiyu-panel run build:web` |
| 面板显示「未配置」 | 环境变量 `DAFEIYU_*` | 对照 `deploy\env.server.example` |
| DSH 打不开 / 401 | 本地 3080 是否被本地 DSH 占；token 是否过期 | `-DshLocalPort 13080`；从 `logs\dsh.out.log` 取新地址 |
| RDP 连不上 | `ping 10.8.0.1` | WG 没连 / 安全组没开 51820 / 防火墙 |
| RDP 一断开微信就不回 | `keep-session.ps1` 是否注册 | 重新跑它；确认 `tscon` 任务在 |
| 手机连不上 | WG 配置 `AllowedIPs` | 必须含 `10.8.0.0/24` |
| NapCat 6099 不起、QQ 闪退 | `icacls D:\DaFeiYu` 是否 Medium；QQ 版本 | 设 Medium；确认 QQ 还是 9.9.35-52892 |
| 微信扫码后 sidecar 读不到消息 | sidecar 8082 是否在、微信窗口是否可交互 | 看 `logs\` 下 sidecar 日志 |

---

## 10. 安全红线

1. **安全组只开 UDP 51820**。3389/22 对公网开会被爆破，3080/8790 对公网开等于把服务器控制权交出去（DSH 带 shell 工具）。
2. **面板/DSH 永远只走 127.0.0.1**，不要用 Nginx 反代改 Host 绕闸。
3. 面板密码 ≥ 12 位、单独一个，不复用；登录失败退避是有限的，别暴力试。
4. 部署包、`data/`、`.dsh/.credentials.yaml`、`data/qq/bot-account.txt` 都是密钥级材料，别进公开仓库、别发群。
5. 服务器上跑服务的账号（`dafeiyu`）和 AI 工具（Trae/WorkBuddy）最好分开，别都给 Administrator。
6. QQ 锁 **9.9.35-52892**，别升级；`D:\Tencent\QQNT\versions\config.json` 的 `readyVersion` 保持空串。

---

## 11. 命令速查卡

```powershell
# 连服务器
mstsc /v:10.8.0.1
ssh dafeiyu@10.8.0.1

# 隧道（本机）
.\deploy\windows\tunnel.ps1 -Server 10.8.0.1 -User dafeiyu -KeyFile $env:USERPROFILE\.ssh\id_ed25519
ssh -N -L 8790:127.0.0.1:8790 -L 3080:127.0.0.1:3080 dafeiyu@10.8.0.1

# 面板 / DSH
start http://127.0.0.1:8790
start http://127.0.0.1:3080

# 服务
cd D:\DaFeiYu; $env:DSH_HOME='D:\DaFeiYu\.dsh'
.\dafeiyu.ps1 -Action start | stop | check | dsh

# 健康
Test-NetConnection 10.8.0.1 -Port 3389
Test-NetConnection 10.8.0.1 -Port 22
Get-Service 'WireGuardTunnel$wg0'

# DSH 令牌
Select-String 'dsh web:' D:\DaFeiYu\logs\dsh.out.log | Select-Object -Last 1
```
