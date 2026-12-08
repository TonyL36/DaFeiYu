# 服务器选型价格对比与远程访问方案（补充稿）

- 日期：2026-12-05
- 状态：**决策补充稿**。接续 [2026-12-04 服务器部署方案](2026-12-04-server-deployment-design.md)，替换其 §3 的价格表并补全 §4.7 的「远程怎么访问 3080 / 面板」。
- 一句话结论：**买京东云轻量 4C8G（Windows Server 2022 桌面体验），450 元/年先把整套跑起来；远程改文件走 RDP 桌面 / Trae Remote-SSH / SMB，访问 3080 和面板只走 RDP 或 SSH 隧道，绝不开公网。**

---

## 1. 结论先行（照这个下单）

| 项 | 决定 | 理由 |
| --- | --- | --- |
| 厂商 | **京东云（首选）**，腾讯云（备选） | 4C8G/5M/180G 轻量 450 元/年、1798 元/3 年，且官方文档写明 Windows 镜像免费提供正版 License |
| 配置 | 4C8G / 系统盘 ≥80G / 带宽 5M | 与设计稿 §2 的资源评估一致；180G 系统盘远超要求，微信+QQ+DSH+面板同时开不挤 |
| 镜像 | Windows Server 2022 Datacenter **桌面体验** | Server Core 跑不了微信 UIA；Linux 方案要放弃微信个人号 |
| 时长 | 先买 1 年 | 450 元试错成本低；跑稳了再续 3 年 |
| 不买 | 华为云云创校园学生机 | 鲲鹏 ARM，**装不了 Windows** |
| 不买 | 1C1G / 2C2G 学生机 | Windows 起步就要 2C4G，2C2G 官方基本不支持 Windows |

> 下单动作：结算页把镜像切到 **Windows Server 2022 Datacenter（带桌面体验）**，确认该 SKU 能选 Windows 再付款。若这个促销 SKU 只有 Linux，改买腾讯云轻量 4C8G 的 Windows 套餐。

---

## 2. 价格对比

### 2.1 学生 / 新客价（已核实的公开活动价，截至 2026-12-05）

多数「9.9 元 / 18 元每月」的学生机是 **Linux 入门套餐**，只能跑路由、面板、DSH、B 站；跑不了微信，QQ 也要换 Docker 方案。

| 厂商 | 方案 | 折扣后价 | 折年 | 能装 Windows？ |
| --- | --- | --- | --- | --- |
| 阿里云 | 轻量 2C2G / 200M 峰值（学生专区） | 9.9 元/月；新客 38 元/年抢购、68 元/年兜底 | 38–119 元 | 需升配并加价 |
| 阿里云 | ECS 学生机 2C2G | 99 元/年（3 年内续费同价） | 99 元 | 可，但 2C2G 跑 Windows 很紧 |
| 腾讯云 | 轻量入门 2C2G / 2M / 100G 流量 | 35 元/月 | 420 元 | Windows 套餐另计 |
| 腾讯云 | 学生机 1C1G | 65 元 + 满 65 减 64 券 | ≈1 元首月 | 不建议 |
| 京东云 | 轻量 2C2G / 3M / 40G | 68 元/年（3 年 398 元） | 68 元 | 2C2G 档不给 Windows（下单页无此镜像） |
| 京东云 | 轻量 2C4G / 5M / 60G | 158 元/年（3 年 528 元） | 158 元 | 可试，内存偏紧 |
| 移动云 | 云领校园 通用入门型 | 1.5 折起，188.88 元/年起 | 188.88 元 | 需移动号码 + 学生认证 |
| 华为云 | 云创校园 1C1G / 2C4G | 9 元/月、18 元/月 | 108 / 216 元 | ❌ 鲲鹏 ARM，不支持 Windows |
| Azure | Azure for Students | $100 额度 / 12 个月 | ≈0 | 可，但国内延迟高、支付麻烦 |

来源：[阿里云 2026 学生价格表](https://developer.aliyun.com/article/1783734)、[腾讯云轻量价格总览](https://cloud.tencent.com/document/product/1207/73452)、[京东云 2026-10 价格表](https://www.atengyun.com/3945.html)、[移动云校园页](https://www.jl.10086.cn/ecloud/market/campus.html)、[华为云学生机说明](https://www.yunfuwuqiba.com/huawei/1605.html)。

### 2.2 真正要买的：Windows 4C8G

| 厂商 / 产品 | 配置 | 价格 | Windows 授权口径 | 年成本判断 |
| --- | --- | --- | --- | --- |
| **京东云 轻量云主机** | 4C8G / 5M / 180G SSD / 500G月流量 | **450 元/年**；1798 元/3 年 | 官方文档：Windows 镜像**免费提供正版 License** | ★ 最低，首选 |
| 腾讯云 轻量 4C8G | 4C8G / 5M / 60G / 500G月流量 | Linux 新客 450 元/年；Windows 同配置基础价一致 + 系统授权费 | 官方口径「Windows 额外收授权费」 | 估 600–900 元/年 |
| 阿里云 轻量 4C8G | 4C8G / 200M 峰值 / 70G | Linux 新客 1159 元/年 | Windows 需换套餐或加价 | 估 1500 元/年以上 |
| 移动云 通用型 4C8G | 4C8G / 2M / 40G+100G | 138 元/月起（新客 5 折）≈1656 元/年 | 需结算页确认 | 1656 元/年，2M 带宽偏小 |
| 京东云 CVM 4C8G | 4C8G / 5M / 60G | 3500 元/年 | 含 | 专业级，对个人不划算 |

> Windows 加价幅度没有统一公开价：腾讯/阿里按「同配置基础价 + 授权费」或单列 Windows 套餐，实际必须到结算页选 Windows 镜像才看得到。**京东云是唯一在文档里明确写「免费提供正版 License」的**，这也是它排第一的原因。
>
> 参考：[京东云镜像计费规则](https://docs.jdcloud.com/cn/virtual-machines/billing-rules-image)、[京东云轻量镜像说明](https://docs.jdcloud.com/cn/iavm/image)、[腾讯云轻量价格总览](https://cloud.tencent.com/document/product/1207/73452)。

### 2.3 三年总成本

| 方案 | 3 年合计 |
| --- | --- |
| 京东云 轻量 4C8G（3 年付 1798） | **1798 元** |
| 腾讯云 轻量 4C8G Windows（估算） | 1800–2700 元 |
| 阿里云 轻量 4C8G Windows（估算） | 4000–5000 元 |
| 移动云 4C8G | 4968 元 |
| 京东云 CVM 4C8G | 10500 元 |

结论：**同样满足「4C8G + Windows + 5M」，京东云轻量比腾讯云省一半、比阿里省 2/3。**省下来的钱够买一年的模型额度。

### 2.4 最小配置：实测口径（2026-12-05 本机采样）

本机 Windows 桌面全栈运行时的实测值（非纯净 Server，量级参考）：

| 组件 | 进程 | 内存 |
| --- | --- | --- |
| DSH Web（3080） | node | 553 MB |
| 面板（8790） | node | 82 MB |
| QQ 适配器（8080/8081） | node | 95 MB |
| 微信适配器（8083） | node | 87 MB |
| 微信 sidecar（8082） | python | 35 MB |
| 模型路由（8787） | node | 15 MB |
| B 站插件 | python | 28 MB |
| **我们自己的代码合计** | 8 进程 | **≈ 895 MB** |
| QQ 客户端 + NapCat | 18 进程 | 757 MB |
| 微信客户端系（含 WeChatAppEx） | 27 进程 | 1356 MB |
| **全栈合计** | | **≈ 3.0 GB** |

- CPU：采样 10 秒，整栈平均 **0.3 核以下**（DSH 0.1%、sidecar 1.6%，其余 0%）——CPU 不是瓶颈。
- Windows Server 2022 桌面体验基线：**2–2.5 GB**。
- **稳态占用 ≈ 5.0–5.5 GB**，再留 0.5–1 GB 给 RDP 会话和服务器上的浏览器。

| 目标 | 内存 | CPU | 系统盘 | 判断 |
| --- | --- | --- | --- | --- |
| 全功能（QQ+微信+DSH+面板+B站），舒适 | **8 GB** | 2 核 | 80 GB | ✅ 推荐；唯一的硬指标是内存 |
| 全功能，硬扛（2C4G） | 4 GB | 2 核 | 60 GB | ⚠️ 能全启，但常年 90%+，靠页面文件 |
| 砍掉微信（Linux） | 2 GB | 1 核 | 40 GB | ✅ 0.9 GB 栈 + 1 GB 系统，稳 |
| 只 DSH+面板+路由+B站（Linux） | 2 GB | 1 核 | 40 GB | ✅ 学生机 9.9 元档就够 |

2C4G 的真实失败方式不是蓝屏，是**静默失败**：微信 UIA 点击/OCR 超时（消息发不出去但不报错）、NapCat 注入的 QQ 被系统回收、DSH 跑长任务时 node OOM 被杀、RDP 一开浏览器内存雪崩。

京东云 8 GB 三档（同活动）：

| 配置 | 价格 | 备注 |
| --- | --- | --- |
| 2C8G / 3M / 200G 流量 / 80G 盘 | 368 元/年 | 理论最省的 8 GB 方案，但 3M 带宽 + 流量少 |
| 2C8G / 5M / 500G 流量 / 80G 盘 | 418 元/年 | CPU 够用，盘小 |
| **4C8G / 5M / 500G 流量 / 180G 盘** | **450 元/年** | 只贵 32–82 元，CPU 和盘都翻倍 |

**所以「必须 4C8G」的准确说法是：必须 8 GB 内存；CPU 2 核就够，但 4C8G 只贵几十块，没有理由买 2C8G。**

磁盘现状：`D:\DaFeiYu` 共 2.3 GB（`.dsh` 1.4 GB、`data` 486 MB、`packages` 309 MB），加 Windows 30 GB、微信/QQ 数据几 GB——**系统盘 60 GB 是底线，80 GB 推荐**，促销的 180 GB 富余。

---

## 3. 远程改文件：Trae / WorkBuddy 能不能用

**能，但四条路各有前提。** 服务器是 Windows，所以不能用「Linux 那套 ssh + 远程开发」直接套。

| 路径 | 怎么连 | 适合 | 坑 |
| --- | --- | --- | --- |
| **A. RDP 到桌面，在服务器上装 Trae** | 微软远程桌面进服务器，直接开 Trae 改 `D:\DaFeiYu` | 最稳，零额外配置 | 每次改文件都要 RDP；断开会话要 `tscon` 保活（已有 `keep-session.ps1`） |
| **B. Trae Remote-SSH** | 服务器装 OpenSSH Server，Trae「远程资源管理器 → 添加 SSH 连接」 | 体验最接近本地开发 | Trae 的远端组件对 **Windows 目标**支持不保证；连不上就退 C/D |
| **C. SFTP 插件** | Trae/VS Code 装 SFTP，保存即上传 | 只改几个文件 | 没有终端、没有补全索引；多人同时改会覆盖 |
| **D. SMB 映射盘 + 任意编辑器** | WireGuard 内网 + 服务器共享 `D:\DaFeiYu`，本地映射 `Z:` | 最通用，任何编辑器都行 | 必须走 VPN，不能把 445 开公网 |
| E. Git 中转 | 本地改 → push → 服务器 `git pull` | 改动多、要留痕 | 服务器要能连 GitHub，且改完仍要重启服务 |

**推荐组合：日常用 B（能连上的话），连不上用 D；临时救火用 A。**

### 3.1 Trae 具体步骤

```powershell
# 服务器上（管理员 PowerShell）
Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0
Set-Service sshd -StartupType Automatic
Start-Service sshd
New-NetFirewallRule -Name sshd -DisplayName "OpenSSH" -Enabled True -Direction Inbound -Protocol TCP -Action Allow -LocalPort 22 -RemoteAddress 10.8.0.0/24
```

然后 Trae → 远程资源管理器 → SSH → `dafeiyu@10.8.0.1`（WireGuard 内网地址）。
连不上（远端组件报平台不支持）就走 C/D，不要在服务器上折腾 WSL——WSL 里没有微信，等于白装。

### 3.2 WorkBuddy 具体步骤

WorkBuddy 的「助理」是**手机 IM 远程控制电脑上的 WorkBuddy**（[官方说明](https://www.codebuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Assistant)）。所以只要：

1. 在服务器桌面装 WorkBuddy 并登录，保持常驻；
2. 手机微信/QQ 里给「助理」下发任务，它就在服务器上改文件。

前提与坑：

- **必须有活的桌面会话**：和微信 UIA 一样，RDP 断开后要 `tscon` 回 console，否则任务中断。
- 设置里开「允许锁屏运行」（[说明](https://www.codebuddy.ai/docs/zh/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Assistant-Remote-Control)），并关掉屏保/睡眠。
- WorkBuddy 在 **Windows Server SKU** 上是否官方支持未验证，装完先跑一个「读文件」任务试。
- 它和 DSH 一样是「有全盘权限的 agent」，**等于服务器上又多了一个能改一切的东西**，账号和额度要单独管。

### 3.3 改完必须做的三件事

```powershell
git -C D:\DaFeiYu status          # 先看改了什么
git -C D:\DaFeiYu diff            # 审一遍（第三方 AI 改的尤其要审）
.\dafeiyu.ps1 -Action stop
.\dafeiyu.ps1 -Action start
.\dafeiyu.ps1 -Action check       # 8 个端口全绿
```

- 面板前端改动要额外 `npm --prefix packages/dafeiyu-panel run build:web`，否则页面还是旧的。
- 后端（router / QQ / 面板 / 微信）都是 `tsx` 直接跑 TS，**不用编译，但必须重启进程**。
- 不要在家里的 DSH 和服务器的 DSH 上同时改同一份 `data/`——会话、记忆、投递记录会打架。

---

## 4. 3080 和控制面板怎么访问（重点）

> 逐步操作版（含 WireGuard 配置、密钥、手机、排障表）见 [服务器访问手册](../../server-access-runbook.md)；本节只讲原理和约束。

### 4.1 先讲清一个硬约束：面板「只认本机」

面板代码里写死了：

- [`config.ts`](../../../packages/dafeiyu-panel/src/config.ts) 的 `normalizeHost()` **只接受** `127.0.0.1 / localhost / ::1`，`DAFEIYU_PANEL_HOST=0.0.0.0` 或网卡 IP 会直接抛错拒启；
- [`auth.ts`](../../../packages/dafeiyu-panel/src/middleware/auth.ts) 校验请求的 `Host` 头必须是回环名，POST 还校验 `Origin`。

**所以：即使你挂在 VPN 后面，用 `http://10.8.0.1:8790` 访问也会被自己的安全闸挡成 403——这不是配置错了，是设计如此。** 想访问，必须让请求「看起来来自本机」。这是好事：它强制你不把面板暴露出去。

### 4.2 三条可用路径

**A. RDP 进桌面，用服务器上的浏览器开**（最简单，推荐日常）

```
http://127.0.0.1:3080   # DSH Web，地址带每次启动生成的 token
http://127.0.0.1:8790   # 控制面板
```

你本来就要 RDP 看微信/QQ，顺手就看了。RDP 断开前记得让 `keep-session.ps1` 把会话切回 console，否则桌面程序（含浏览器里的轮询）会僵。

**B. SSH 本地端口转发**（推荐日常；有一条端口硬规则）

```powershell
# 本地 PowerShell；10.8.0.1 是服务器的 WireGuard 地址
ssh -N -L 8790:127.0.0.1:8790 -L 3080:127.0.0.1:3080 dafeiyu@10.8.0.1
```

然后本地浏览器开 `http://127.0.0.1:8790`（面板）和 `http://127.0.0.1:3080`（DSH）。

**规则：面板的本地端口必须也是 8790，不能换。** 实测结论：

| 请求 | 结果 |
| --- | --- |
| `GET /api/auth/state`，Host `127.0.0.1:8790`，Origin `http://127.0.0.1:8790` | 200 |
| 同上，但 Origin 换成 `http://127.0.0.1:18790` | **403 Origin 不被允许** |
| 同上，Host 换成 `10.8.0.1:8790` | **403 Host 不是回环地址** |
| DSH `GET /`，Host 换成 `evil.example.com` / `127.0.0.1:13080` | 401（只差 token，**不校验 Host/Origin**） |

原因：[`allowedOrigins()`](../../../packages/dafeiyu-panel/src/middleware/auth.ts#L40-L42) 写死 `http://127.0.0.1:<面板端口>`。页面能打开、静态资源能加载，但**登录和保存全是 POST，Origin 对不上就 403**——表现为「能打开但登不进去」。

所以：面板 `8790→8790` 固定；DSH 不校验，本机 3080 被占用时可以 `-L 13080:127.0.0.1:3080`。

**C. 手机**

- 装 WireGuard + 微软远程桌面（RDP），直接连服务器桌面开浏览器——**手机上看面板最省事的方式**；
- 不接受 RDP 的话，用 Termius / JuiceSSH 的端口转发，转 3080/8790 到手机本地，再开浏览器；
- 不建议在手机上装 VPN + 反代折腾。

### 4.3 不要做的三件事

| 做法 | 为什么不行 |
| --- | --- |
| 安全组放行 3080 / 8790 | DSH 带 shell 工具，拿到 URL 等于拿到服务器 root；面板带 QQ/微信控制令牌。这是最容易被扫到的口子 |
| 用 Nginx/Caddy 反代并改写 `Host`/`Origin` 成 `127.0.0.1` | 技术上能通，但等于把安全闸绕过去，以后再升级面板行为会变，属于自找麻烦 |
| 改面板代码放开 Host 白名单 | 同样绕闸，且要长期维护这个 patch |

### 4.4 3080 的 token 会变

DSH 每次启动重新生成启动令牌，地址打在日志里。所以：

- 隧道地址可以固定（`127.0.0.1:3080`，或本机 3080 被占用时的 `:13080`），但 **token 每次都变**，别把带 token 的 URL 当永久书签；
- 取地址：`.\dafeiyu.ps1 -Action check` 之后看日志，或 `-Action dsh`；
- 面板「总览」里有 DSH 入口，日常从面板点进去更省事。

### 4.5 一键隧道脚本（在**本机**跑）

[`deploy\windows\tunnel.ps1`](../../../deploy/windows/tunnel.ps1) 已经把上面这套包好了：

```powershell
# 在本机 D:\DaFeiYu 下执行（不是服务器）
.\deploy\windows\tunnel.ps1 -Server 10.8.0.1 -User dafeiyu
# 本机 3080 被本地 DSH 占着时：DSH 换 13080，面板仍是 8790
.\deploy\windows\tunnel.ps1 -Server 10.8.0.1 -User dafeiyu -DshLocalPort 13080
```

它做三件事：**端口预检**（面板 8790 被占直接报错，不让你换成别的端口踩 403 的坑）、起 `ssh -N` 转发、断开后 5 秒自动重连；日志在 `logs/tunnel.log`，连续 5 次秒断会停下并给排查提示。

服务器端一次性准备（装了 OpenSSH Server 之后，Trae Remote-SSH 也能复用）：

```powershell
# 服务器（管理员）
Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0
Set-Service sshd -StartupType Automatic
Start-Service sshd
# 防火墙只放 WireGuard 网段
New-NetFirewallRule -Name sshd -DisplayName "OpenSSH" -Enabled True -Direction Inbound `
  -Protocol TCP -Action Allow -LocalPort 22 -RemoteAddress 10.8.0.0/24
```

```powershell
# 本机
ssh-keygen -t ed25519 -C dafeiyu          # 已有就跳过
type $env:USERPROFILE\.ssh\id_ed25519.pub # 把输出粘到服务器对应用户的 authorized_keys
.\deploy\windows\tunnel.ps1 -Server 10.8.0.1 -User dafeiyu -KeyFile $env:USERPROFILE\.ssh\id_ed25519
```

> 公钥落点：普通用户是 `C:\Users\dafeiyu\.ssh\authorized_keys`；如果该账号在 Administrators 组，Windows 只认 `C:\ProgramData\ssh\administrators_authorized_keys`，且 ACL 要只留 SYSTEM 和 Administrators。建议按 §7 建一个普通 `dafeiyu` 账号跑服务。

开机自启：把这行命令注册成「用户登录时」的计划任务即可，脚本自带重连循环。

**本地和远程想同时开**：两边都占 8790 会冲突。要么停掉本地面板（推荐，避免两份数据打架），要么把本地面板挪到 8791 启动（`$env:DAFEIYU_PANEL_PORT=8791`，它的 Origin 白名单跟着 `config.port` 走，本机照样能用）。

### 4.6 想要 `http://panel.xxx` 这种自定义网址？

**那才需要改代码**，而且不推荐：

- [`config.ts`](../../../packages/dafeiyu-panel/src/config.ts) 的 `normalizeHost()` 只放行回环名，要先加一个「额外允许的 host」环境变量；
- [`auth.ts`](../../../packages/dafeiyu-panel/src/middleware/auth.ts) 的 `LOOPBACK_NAMES` 和 `allowedOrigins()` 要同步放行该域名；
- 两处必须一起改，只改一处就是「能打开、登不进」或「直接拒启」。

改完等于把面板的 DNS-rebinding 防护拆掉一半，收益只是省掉一个 `127.0.0.1:8790` 的记忆成本——**用浏览器书签就能解决，不值当**。

---

## 5. 网络层推荐架构（一次性配好，后面省心）

```
公网 ──UDP 51820──▶ 服务器 WireGuard (10.8.0.1)
                        ├─ RDP 3389  只允许 10.8.0.0/24
                        ├─ SSH 22    只允许 10.8.0.0/24
                        └─ 3080/8790 只绑 127.0.0.1，靠隧道
```

- 云防火墙 / 安全组：**只开 UDP 51820**；3389、22、3080、8790 一律不对公网开。
- 家里电脑、手机装 WireGuard 客户端，各给一个 `10.8.0.x`。
- 没有 WireGuard 需求时的最小版：安全组 3389 只放你家宽带出口 IP（动态 IP 变了要改），SSH 不开，面板只能 RDP 看。
- 应急通道：云厂商控制台的 **VNC / 远程连接**，WireGuard 挂了还能进。

> Tailscale / ZeroTier 也能用，但国内 DERP 中继经常抽风；自建 WireGuard 只依赖你自己服务器的 UDP，最稳。

---

## 6. 上线当天顺序（浓缩版）

1. 京东云下单 → 镜像选 Windows Server 2022 桌面体验 → 设强密码 → 防火墙只开 51820。
2. RDP 进去：时区 Asia/Shanghai、电源高性能、关睡眠/锁屏、配自动登录。
3. 管理员 PowerShell 跑 `deploy\windows\install-deps.ps1`。
4. 迁 `.env`、`.dsh\`、`data\`、`config\`（加密压缩，别走公开网盘）。
5. 装微信 PC 版、QQ，人工扫码登录；NapCat 起。
6. `.\dafeiyu.ps1 -Action start` → `-Action check`。
7. 注册 `register-startup.ps1`（自启+看护）、`keep-session.ps1`（RDP 断开保桌面）、`backup.ps1`（每日备份）。
8. 装 OpenSSH Server + WireGuard，验证：隧道开 3080/8790、Trae 连得上、RDP 断开后微信还能收发。
9. 稳定 24h 后再停旧机，别两台同时登同一账号。

### 6.1 如果镜像只有 Windows Server 2019

**可以，但必须在下单/开机后先验三件事，验完再迁数据**（换系统会清盘）：

```powershell
# 1) 是不是桌面体验（这条不过就重装）
(Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').InstallationType
#   "Server"      = 桌面体验 ✅ 能跑微信 UIA
#   "Server Core" = 无 GUI   ❌ 直接换镜像

# 2) 内核版本（2019 = 10.0.17763，即 Win10 1809）
[Environment]::OSVersion.Version
```

3) 装微信 4.x、扫码登录；装 QQ NT，跑 NapCat 注入。

风险点：微信 4.0+ 官方只写「Windows 10 及以上」，2019 的 1809 内核属于擦边；QQ NT 的最低要求正好是 1809，也是擦边。能装上并登录就没事，装不上立刻换镜像——**别等迁完 `data/` 才发现**。

生命周期：2019 扩展支持到 2029-01-09，2022 到 2031-10-14。打算跑 3 年以上、或者同价位能选 2022，就选 2022；2019 的优点是内存占用略低，对 4C8G 是加分。

数据中心版 / 标准版对本项目没有区别（差的是虚拟化授权），不用为此加钱。

---

## 7. 待确认 / 风险

- [ ] 京东云 450 元那个 SKU 是否真的能选 Windows 镜像（下单页确认；不能就换腾讯云）
- [ ] 腾讯云轻量 Windows 套餐的实际加价（结算页看）
- [ ] Trae Remote-SSH 对 Windows 目标的实际支持（装完试一次）
- [ ] WorkBuddy 在 Windows Server 2022 上能否装、能否锁屏运行
- [ ] 微信/QQ 在云 IP 首次登录的风控（预留手机验证时间，别在深夜切）
- [ ] 轻量 500G/月流量够不够（只跑 IM+网页，按设计稿估算够；RDP 也走这个流量）
- [ ] 第三方 AI 工具（Trae/WorkBuddy）在服务器上的权限边界——建议单独建 `dafeiyu` 账号跑服务，AI 工具用另一个账号，别都给 Administrator
