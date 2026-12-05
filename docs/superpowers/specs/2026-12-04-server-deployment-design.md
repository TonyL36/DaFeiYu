# 大肥鱼服务器部署方案设计（Windows 优先 / Linux 备选，含学生特惠选型）

- 日期：2026-12-04
- 状态：**方案设计，未部署**。本文回答「有没有 Windows 云服务器 / 学生优惠怎么选 / 具体怎么搬上去」，并给出可执行的迁移与验收清单。
- 适用范围：把当前本机 `D:\DaFeiYu` 整套「大肥鱼」搬到一台常驻云服务器，保持 QQ 私聊、微信个人号私聊、B 站值守、控制面板、模型路由、DSH Agent 的能力。
- 关联：[项目主清单](project-checklist.md)、[控制面板使用说明](../panel-guide.md)、[微信通道设计](superpowers/specs/2026-11-30-dafeiyu-wechat-design.md)、[服务器部署脚本](../../deploy/README.md)。
- 2026-12-05 补充：价格对比、Windows 4C8G 选型与「远程访问 3080/面板」的落地做法见 [选型与远程访问补充稿](2026-12-05-server-sourcing-and-remote-access.md)（本文 §3、§4.7 以补充稿为准）。

## 1. 先回答三个问题

### 1.1 有没有 Windows 系统的服务器？

**有。** 主流云厂商都提供 **Windows Server 2019 / 2022 Datacenter（带桌面体验）** 镜像；阿里云 ECS、腾讯云 CVM / 轻量应用服务器、华为云 ECS、京东云、Azure 等都能开 Windows，系统授权通常已含在镜像/实例价格里。轻量应用服务器技术上也能装 Windows，但一般有「套餐限制 / 需补授权差价 / 控制台功能较少」的问题，具体以结算页为准（[腾讯云轻量价格总览（含 Windows 实例套餐）](https://cloud.tencent.com/document/product/1207/73452)、[轻量服务器装 Windows 的限制说明](https://blog.zestp.com/archives/138782)）。

### 1.2 这台项目能不能用 Linux？

**不能完整替代。** 当前仓库有三处 Windows 硬依赖：

| 能力 | 依赖 | Linux 可行性 |
| --- | --- | --- |
| 微信个人号通道 | `wechatauto-replica`（SQLCipher 解密 + UIA/OCR 点击）+ 本机微信客户端 | **不可用**：UIA 是 Windows 桌面接口，且需要登录后的交互桌面 |
| QQ 通道 | `napcat-shell` + Windows QQ 客户端注入 | 需换 NapCat Docker 方案并重做登录/启动链，**现仓库不包含** |
| 其余 | Node（router / QQ 适配器 / 面板 / DSH）、B 站插件、Python sidecar | 跨平台可用 |

结论：**要保留微信个人号，就必须 Windows Server（带桌面体验）**；只保留 QQ/B站/面板/路由时，Linux 可行但 QQ 侧要另做适配。本文以 Windows 为主线，Linux 作为「放弃微信通道」的备选。

### 1.3 学生特惠能不能覆盖 Windows / 4C8G？

学生特惠的「9.9 元 / 18 元每月」通常是 **Linux 入门套餐**（1C2G / 2C4G），Windows 往往需要：

- 在结算页把镜像换成 Windows（部分套餐不允许）；
- 补 Windows 授权差价 / 升级到更高套餐；
- 华为云「云创校园」2C4G 学生机是 **鲲鹏 ARM**，**不支持 Windows**（[华为云学生机说明](https://www.yunfuwuqiba.com/huawei/1605.html)）。

因此正确姿势是：**用学生身份拿低价入门套餐占位，再按实际需要补差价升到 x86 + Windows + 4C8G**，而不是指望 9.9 元套餐直接跑 Windows。

## 2. 资源评估（按当前代码实测口径）

| 组件 | 进程/内存 | 备注 |
| --- | --- | --- |
| Windows Server 2022 桌面体验 | 空闲约 2–3 GB | 必须「Desktop Experience」，Server Core 跑不了微信 UIA |
| 微信 PC 客户端 | 0.5–1.5 GB | 需保持登录、窗口可交互 |
| QQ + NapCat | 0.5–1.5 GB | NapCat 注入 Windows QQ |
| Node 进程组 | 0.5–1.5 GB | router 8787 / QQ 8080+8081 / 微信 8082+8083 / 面板 8790 / DSH 3080 |
| Python sidecar + OCR 依赖 | 0.3–0.8 GB | wechatauto / pillow / pywin32 等 |
| 磁盘 | 系统 60–100 GB | Windows 30 GB + 微信/QQ 数据 + 仓库 + 日志 + 备份余量 |
| 带宽 | 3–5 Mbps 起 | 只跑 IM/网页/日报，不需要大带宽；RDP 用 3–5M 更顺 |

**推荐配置：4 核 8 GB、系统盘 80–100 GB、带宽 3–5 Mbps、Windows Server 2022 桌面体验。**
**最低配置：2 核 4 GB、系统盘 60 GB**——能跑，但同时开微信+QQ+DSH+面板会比较紧，RDP 也会卡；不建议 2C2G / 1C1G 跑 Windows。

## 3. 厂商与学生优惠对比

> 价格为 2026-12 检索到的公开学生活动/价格页口径，**以结算页为准**；学生优惠一般要求学信网/学生认证或 24 岁以下，且常有限购、时长、是否可换 Windows 等限制。

| 厂商 | 学生/新人方案 | Windows 可用性 | 适合度 | 注意 |
| --- | --- | --- | --- | --- |
| **阿里云** | 云工开物·高校计划：轻量 2C2G 学生价约 9.9 元/月起，另有 300 元抵扣金（[2026 学生价格表](https://developer.aliyun.com/article/1783734)）；ECS 也有 99 元/年档（[价格表](https://developer.aliyun.com/article/1787482)） | ECS 正版 Windows Server 2019/2022；轻量需看套餐，通常要补差价 | ★★★★★ | 优先选 **x86 ECS**，别选轻量最低配；学生机升配/换 Windows 注意活动规则 |
| **腾讯云** | 云+校园/学生机（1C1G~2C4G 档，Windows 系统盘 50G 起，超配补差价） | 轻量/CVM 均有 Windows Server 实例套餐（[轻量价格页](https://cloud.tencent.com/document/product/1207/73452)） | ★★★★★ | 轻量 Windows 套餐价格高于 Linux；确认「Windows 实例套餐」再下单 |
| **华为云** | 云创校园：1C1G 9 元/月、2C4G 18 元/月（[说明](https://www.yunfuwuqiba.com/huawei/1605.html)） | **学生机为鲲鹏 ARM，不支持 Windows**；要 Windows 得选 x86 ECS，价格另算 | ★★★☆☆ | 想用 Windows 不要买鲲鹏学生机 |
| **京东云 / 百度智能云** | 有学生/新人特惠，活动波动大 | x86 Windows 镜像可用 | ★★★☆☆ | 生态/文档少，适合捡漏 |
| **Azure for Students** | $100 额度 / 12 个月，含 Windows Server，允许 Win10/11 VM（[官方 FAQ](https://learn.microsoft.com/en-us/azure/education-hub/faq)） | Windows 可用 | ★★☆☆☆ | 国内访问延迟高、需国际支付/学生验证；只适合试验，不适合长期挂 QQ/微信 |
| **海外 VPS**（RackNerd/Vultr 等） | 无学生价，Windows 需自备授权或加价 | 部分可装 | ★☆☆☆☆ | 国内 IM 延迟与风控风险高，不推荐主用 |

**推荐顺序：腾讯云（轻量/CVM Windows 套餐）≈ 阿里云（x86 ECS）> 华为云 x86 > Azure/海外（仅试验）。**
两家国内大厂对 QQ/微信/B 站的网络最稳；学生价用来压低入门成本，最终按「x86 + Windows Server 2022 + 4C8G」结算。

### 3.1 成本估算（粗算，月）

| 方案 | 配置 | 估算 |
| --- | --- | --- |
| 学生 Linux 入门（占位/备选） | 2C2G/2C4G | 9.9–18 元/月 |
| Windows 最低可用 | 2C4G + 60G + 3M | 约 60–120 元/月（视活动/厂商） |
| **推荐** | 4C8G + 80–100G + 5M | 约 150–300 元/月；年付/学生活动可再低 |
| 备份/快照 | 对象存储或快照 | 几元到几十元/月 |

如果预算紧：先买学生 Linux 套餐只跑 router/panel/DSH/B站，微信通道留在家里 Windows 机器（混合方案），等预算够再上 Windows 4C8G。

## 4. Windows 部署方案（推荐）

### 4.1 购机

1. 厂商控制台选 **x86 架构**、**Windows Server 2022 Datacenter 带桌面体验（Desktop Experience）**，不要 Server Core。
2. 4C8G / 80–100G 系统盘 / 3–5M 带宽；安全组只放 **RDP 3389**（最好只对固定 IP 或 Tailscale 网段），业务端口一律不对公网开放。
3. 设置强密码、开启快照；记录公网 IP、RDP 账号。
4. 首次开机后改时区为 **Asia/Shanghai**，开自动时间同步，电源计划设为「高性能 / 从不睡眠」。

### 4.2 系统与依赖

在服务器上以管理员 PowerShell 执行 `deploy/windows/install-deps.ps1`（本仓库提供），它会装/设置：

- Node.js 22 LTS、Python 3.12、Git、7-Zip、Tailscale；
- 长路径支持、时区、电源/睡眠、基础目录 `D:\DaFeiYu`；
- 提示后续手动安装微信 PC 版、QQ（NapCat 依赖本机 QQ）。

然后：

```powershell
cd D:\DaFeiYu
npm install --prefix packages/dafeiyu-router
npm install --prefix packages/dafeiyu-qq
npm install --prefix packages/dafeiyu-wechat
npm install --prefix packages/dafeiyu-panel
npm install --prefix packages/dafeiyu-panel/web
python -m pip install -r packages/dafeiyu-wechat/sidecar/requirements.txt
# DSH（按 README 的版本固定）
npx -y @deepseek-ai/dsh@0.2.2-rc.5 --version
```

B 站插件、DSH profile、凭据沿用 `.dsh` 目录（见 4.3）。

### 4.3 迁移数据与密钥

**必须带走**（不上 git，走 RDP 剪贴板或加密压缩包）：

| 路径 | 内容 |
| --- | --- |
| `D:\DaFeiYu\.env` | 模型/控制口密钥（从 `.env.example` 生成） |
| `D:\DaFeiYu\.dsh\.credentials.yaml` | DSH 供应商凭据 |
| `D:\DaFeiYu\.dsh\profiles\web\` | 面板/DSH profile（`cordis*.yml`、`package.json`；可重建 node_modules） |
| `D:\DaFeiYu\.dsh\bili-duty\` | B 站插件配置/状态（可重登，但配置省事） |
| `D:\DaFeiYu\data\` | 记忆、归档、表情库、面板数据、微信/QQ 控制令牌 |
| `D:\DaFeiYu\config\` | 人设、供应商注册表、面板历史 |

**不要带**：`node_modules`、`.venv`、`napcat-shell/logs`、`.dsh/sessions`（会话历史可按需保留）、`tmp`。到服务器重新 `npm install` / `pip install`。

微信/QQ 的**本机聊天库**不会随仓库走：新服务器上微信/QQ 登录后只有新消息；要保留旧微信本地库，需要在同一台机迁移微信数据目录（风险高，建议只迁 `data/memory` 的记忆摘要）。

### 4.4 启动顺序（首次手动，之后自启）

1. 登录服务器桌面（RDP 或云控制台 VNC），启动 **QQ** 并登录（NapCat 注入依赖 QQ 已登录）。
2. 启动 **微信** 并登录（手机扫码；注意新设备/IP 可能触发验证）。
3. 在 `D:\DaFeiYu` 运行：

```powershell
$env:DSH_HOME = "D:\DaFeiYu\.dsh"
.\dafeiyu.ps1 -Action start
.\dafeiyu.ps1 -Action check
```

`dafeiyu.ps1` 会依次拉起 router(8787)、QQ 适配器(8080/8081)、DSH Web(3080)、面板(8790)、微信 sidecar(8082)+适配器(8083)、NapCat。首次 NapCat/微信登录需要人工扫码，之后会话保持（见 4.5）。

### 4.5 保持交互桌面（Windows 服务器最容易踩的坑）

微信 UIA 依赖**已登录且未锁屏的桌面会话**。RDP 断开后 Windows 默认锁屏/切回登录桌面，UIA 会失败。两种做法：

- **推荐**：配置自动登录 + 关闭锁屏，RDP 断开时把会话切回 console：

```powershell
# 管理员 PowerShell；把 RDP 会话切回物理控制台，保持桌面活跃
tscon (Get-Process -Id $PID).SessionId /dest:console
```

仓库 `deploy/windows/keep-session.ps1` 提供：注册「RDP 断开事件（Event ID 24）→ 执行 tscon」的计划任务，避免每次手动。

- 或者：用云厂商的 **VNC/控制台**保持 console 会话，不用 RDP 日常操作（但日常维护不方便）。

同时设置：自动登录、屏保/锁屏关闭、显示器永不关闭、电源永不睡眠。

### 4.6 自启、守护、备份

- **自启**：`deploy/windows/register-startup.ps1` 注册「用户登录时」计划任务执行 `dafeiyu.ps1 -Action start -Quiet`；再注册每 10 分钟一次 `-Action check` 的看护任务（只报告，不自动重启，避免账号风控）。
- **备份**：`deploy/windows/backup.ps1` 每天把 `data/`、`config/`、`.env`、`.dsh`（排除 sessions/node_modules/cache）压到 `D:\Backups`，保留 14 天；有条件再上传对象存储/快照。
- **日志**：`logs/` 按天轮转；保留 7–14 天。
- **更新**：停机窗口内 `git pull` + `npm install` + 重启；升级前打快照。

### 4.7 远程访问与安全

- 面板 8790、DSH 3080、QQ/微信控制口 8080/8081/8082/8083、router 8787 **都只绑 127.0.0.1**，不要对公网开放。
- 远程维护用 **Tailscale / ZeroTier** 组网，或安全组只放你的固定 IP 连 3389。
- 关掉 Windows 自带远程协助；RDP 开 NLA、强密码、失败锁定；管理员账号改名。
- 云厂商安全组：入站只留 3389（限 IP）+ Tailscale；出站全放。
- 账号安全：QQ/微信/B站登录态是本机文件，备份要当密钥对待；不要把 `data/` 传到公开仓库。

## 5. Linux 备选方案（放弃微信个人号时）

**能跑**：router、QQ 适配器（若改用 NapCat Docker，需要单独适配启动链）、面板、DSH、B 站插件。
**不能跑**：微信个人号（UIA/微信客户端）。

部署形态（Ubuntu 22.04/24.04，2C4G 起）：

- Node 22 + Python 3.11 + `uv`，把本仓库放 `/opt/dafeiyu`，数据放 `/var/lib/dafeiyu`（符号链接到仓库 `data/`）。
- systemd 单元示例见 `deploy/linux/systemd/`：`dafeiyu-router.service`、`dafeiyu-panel.service`、`dafeiyu-dsh.service`（运行用户专用、`Restart=on-failure`、环境变量读 `/etc/dafeiyu/env`）。
- B 站插件/DSH profile 按 DSH 官方方式装；`DAFEIYU_PANEL_TOKEN` 等写 `EnvironmentFile`。
- 远程访问用 Tailscale/SSH 隧道，不暴露 8790/3080。

代价：QQ NapCat 的 Windows 注入方案要改成 Linux Docker 方案（登录、注入、启动脚本都不同），属于新的适配工作；微信通道彻底没有。**如果一定要完整能力，选 Windows。**

## 6. 账号 / 风控 / 合规风险

| 风险 | 说明 | 处置 |
| --- | --- | --- |
| QQ 新设备/IP 风控 | 云服务器 IP 登录可能触发短信/扫码/设备验证 | 首次在桌面手动登录；保留旧电脑登录态直到新机稳定；不要新旧同时在线 |
| 微信新设备验证 | 可能要求手机确认/好友辅助；服务器 IP 可能被判定异常 | 手动扫码登录；短期不要频繁切换网络；备份登录态前评估风险 |
| B 站登录 | Cookie 过期需重扫 | 迁移 `.dsh/bili-duty` 配置后重扫一次；保持每日低频率 |
| 账号封禁/申诉 | 自动化操作可能触发平台风控 | 保持拟人节流、低频率、不群发；本方案不做多开/群控 |
| Windows 授权 | 必须用云厂商正版镜像，不要用 Ghost/评估版 | 购机时选正版 Windows 镜像，保留授权信息 |
| 数据泄露 | `data/` 含聊天记录、`.env` 含密钥 | 磁盘/对象存储加密；备份访问控制；不接公网 |

## 7. 迁移执行清单

**T-1 天（准备）**

- [ ] 服务器开通、Windows 桌面体验、RDP 可用、时区/电源/自动登录配置完
- [ ] 依赖安装完、仓库/依赖装好、B 站插件/DSH profile 就绪
- [ ] 本机 `.env` / `.dsh` / `data` / `config` 打包并校验
- [ ] 快照/备份完成；旧机保持在线

**T 日（切换）**

1. 旧机 `dafeiyu.ps1 -Action stop`
2. 上传数据包到服务器并解压到 `D:\DaFeiYu`
3. 登录 QQ、微信（人工扫码）
4. `dafeiyu.ps1 -Action start` → `-Action check`（8 个端口）
5. 从主人 QQ 发一句「在吗」→ 确认 QQ 回；从微信发一条 → 确认微信回；面板能看会话；B 站状态正常
6. 观察 1 小时，确认无反复掉线/风控提示

**T+1 天（验收）**

- [ ] 重启服务器后能自动恢复（桌面自动登录 + 计划任务 + 服务自启）
- [ ] RDP 断开后微信仍能收发（4.5 的 tscon 任务生效）
- [ ] 24 小时稳定：无进程崩溃、无内存耗尽、日志无持续报错
- [ ] 备份任务产出可恢复的压缩包
- [ ] 把旧机降级为备份/测试机（不要同时登录同一账号）

## 8. 验收指标

| 项 | 目标 |
| --- | --- |
| 端口 | 8787/8080/8081/8082/8083/8790/3080 全部 LISTEN（8080 为 QQ 反向 WS，按实际） |
| QQ 私聊 | 主人发「在吗」30 秒内回，`data/memory/qq` 落盘 |
| 微信私聊 | 主人/朋友发消息 30 秒内回，`data/memory/wechat` 落盘 |
| 面板 | `http://127.0.0.1:8790`（经 Tailscale/RDP 本机）可登录，QQ/微信卡正常 |
| B 站 | `/api/bili/status` 正常、当日日报有产出 |
| 稳定性 | 连续 24h 无崩溃；重启后 10 分钟内全恢复 |
| 账号 | 无新增风控/验证提示 |

## 9. 附录

### A. 端口与绑定

| 端口 | 服务 | 绑定 |
| --- | --- | --- |
| 8787 | 模型路由 | 127.0.0.1 |
| 8080 | QQ OneBot 反向 WS | 127.0.0.1 |
| 8081 | QQ 控制口 | 127.0.0.1 |
| 8082 | 微信 sidecar | 127.0.0.1 |
| 8083 | 微信控制口 | 127.0.0.1 |
| 8790 | 控制面板 | 127.0.0.1 |
| 3080 | DSH Web | 127.0.0.1 |
| 6099 | NapCat WebUI | 127.0.0.1 |
| 3389 | RDP | 安全组限 IP / Tailscale |

### B. 本仓库提供的部署脚本

- `deploy/windows/install-deps.ps1` — 装依赖/设时区电源/建目录
- `deploy/windows/register-startup.ps1` — 注册开机/登录自启与看护任务
- `deploy/windows/keep-session.ps1` — RDP 断开后把会话切回 console（保 UIA）
- `deploy/windows/backup.ps1` — 每日备份
- `deploy/linux/` — systemd 单元与服务安装示例（放弃微信通道时用）
- `deploy/env.server.example` — 服务器环境变量清单

### C. 参考

- [阿里云 2026 学生服务器价格表](https://developer.aliyun.com/article/1783734)、[阿里云服务器价格表](https://developer.aliyun.com/article/1787482)
- [腾讯云轻量应用服务器价格总览（含 Windows 实例套餐）](https://cloud.tencent.com/document/product/1207/73452)
- [华为云学生机（鲲鹏 ARM 不支持 Windows）](https://www.yunfuwuqiba.com/huawei/1605.html)
- [Azure for Students FAQ（含 Windows Server / VM）](https://learn.microsoft.com/en-us/azure/education-hub/faq)
- [轻量服务器安装 Windows 的限制](https://blog.zestp.com/archives/138782)
