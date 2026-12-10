# 大肥鱼（DaFeiYu）

基于 DSH 的个人 AI 伙伴。当前已有本地路由、QQ 私聊文字通道、**微信个人号私聊通道（本机实测通过）**和部分 B 站能力；服务器常驻尚未交付。

## 当前进度

以 [项目主清单](docs/project-checklist.md) 为唯一当前状态入口，包含原始 R1–R7、最早 MVP1 任务和剩余执行顺序。

已确认下一阶段包含 QQ 原生搜索、多轮对话、分类归档、统一人设，以及 **QQ 看图 + 本地表情库**，不包含实时生图。设计获批不表示这些功能已经上线。

## 目录
- `docs/superpowers/specs/` — 设计文档
- `docs/superpowers/plans/` — 实现计划
- `docs/install-log/` — 安装留痕
- `packages/dafeiyu-router/` — 模型两层路由（免费模型 / 千问，可择 DeepSeek）
- `packages/dafeiyu-qq/` — QQ 私聊文字通道与 B 站日报桥
- `packages/dafeiyu-wechat/` — 微信个人号通道（Node 适配器 + 本地 Python UIA/DB sidecar）
- `config/persona/` — 大肥鱼人设
- .dsh/downloads/qq-rescue-2026-12-05/ — 第三方程序备份（QQ 9.9.35 安装包、NapCat 归档、备选框架）；动 QQ/NapCat 前先读其中的 README
- `deploy/` — 服务器部署脚本（Windows 自启 / 保桌面 / 备份；Linux systemd 示例）
- 服务器部署方案（Windows/Linux + 学生特惠选型）：[设计稿](docs/superpowers/specs/2026-12-04-server-deployment-design.md)
- 服务器访问手册（RDP / WireGuard / SSH 隧道 / 手机 / 排障）：[Runbook](docs/server-access-runbook.md)

## 快速开始（本地对话）

### 1. 启动路由代理（必须先启动）

代理把 DSH 的请求按「简单/复杂」自动分流到免费模型或千问。

```powershell
cd packages/dafeiyu-router
npm install
npm start
# → [dafeiyu-router] listening on http://localhost:8787
```

代理会自动从 `d:\DaFeiYu\.dsh\.credentials.yaml` 读取已配置的 API 密钥，无需重复填写。

### 2. 启动 DSH

```powershell
$env:DSH_HOME="d:\DaFeiYu\.dsh"
npx -y @deepseek-ai/dsh@0.2.2-rc.5 web
```

打开输出的本地地址（带 token），添加工作目录 `d:\DaFeiYu`。

DSH 已预配置为默认走 `dafeiyu-router` 代理——你不需要手动选模型，代理会自动判断：

| 输入特征 | 路由 | 实际模型 |
|---|---|---|
| 短闲聊、简单问答 | L1 | 智谱 `glm-4.7-flash`（免费） |
| 看图/表情 | L1 | 智谱 `glm-4.6v-flash`（免费） |
| 含「写代码/总结/分析」等关键词、长文本、需工具 | L2 | yuyu 网关 `deepseek-v4.1-flash` |

**降级顺序**（`src/route.ts` 的 `fallbackChain`）：

- L1 失败（智谱 429/5xx）→ 先升到 L2：yuyu 通用 → yuyu 编码 → **最后**才是 DeepSeek 官方兜底；
- L2 失败 → yuyu 编码/通用轮流 → DeepSeek 官方兜底，**不降回 L1**（复杂任务被免费小模型悄悄答掉比报错更难发现）；
- `deepseek-fallback` 带 `terminal: true`，永远排在链尾；视觉模型只接图片，文本请求不会甩给它。

### 3. 验证

- 发「你好」→ 应走 L1（智谱免费层高峰期限流属正常）
- 发「帮我写代码实现快速排序」→ 应走 L2（yuyu，正常返回）

## 路由模块

`packages/dafeiyu-router/` — 两层路由 + OpenAI 兼容代理。

```
cd packages/dafeiyu-router
npm test        # 运行当前路由测试，验收记录见项目主清单
npm start       # 启动代理（端口 8787）
```

核心文件：
- `src/classify.ts` — 输入复杂度分类（L1/L2）
- `src/route.ts` — 按层级 + priority 选供应商
- `src/config.ts` — 从 YAML 读注册表 + 读 DSH 密钥
- `src/proxy.ts` — 转发请求到真实供应商
- `src/server.ts` — HTTP 代理服务

注册表在项目根 `dafeiyu.providers.yml`（不含密钥）。换供应商只改这个文件。

## QQ 通道（私聊 / 补发 / 漏回）

```powershell
cd packages/dafeiyu-qq
npm start                # 8080 反向 WS + 8081 控制口（需 DAFEIYU_QQ_CONTROL_TOKEN）

# 主动发消息 / 漏回补发（走控制口，不直连 NapCat；只允许主人、已有私聊往来的联系人或 sendAllowlist 里的号）
npm run send -- --to <QQ号> --text "……"
npm run send -- --to <QQ号> --text "……" --question "（当初漏掉的问题）" --at "2026-12-02T14:51:00+08:00"
npm run send -- --missed            # 只读：NapCat 日志里收到、逐字记忆里没有的疑似漏回
npm run send -- --answer-missed 2   # 限量补答：单次 ≤5、同一人 1 小时 ≤1、间隔 20s
```

- 每条主动消息都会写投递记录、归档与逐字记忆；同 `idempotencyKey` 24h 内不重复发。
- 漏回补答：**每次启动后只扫一次**「上次进程停止 → 本次启动」这段（每分钟心跳定位，最长回看 6 小时），最多补 2 条、同一人 1 小时 ≤1；不做定时扫描也不做全量扫描。`DAFEIYU_QQ_AUTO_MISSED=0` 关闭后只剩面板/CLI 手动补答。
- `[sticker:REF]` 标记在出站前统一处理：能解析的发表情图，解析不到的**直接丢弃**，不会以 `[sticker:思考]` 这种字面文本发出去。
- 设计见 [QQ 漏回补发与出站渲染设计](docs/superpowers/specs/2026-12-02-qq-outbound-and-backfill-design.md)。

## 微信通道（个人号，本机私聊实测通过）

读走本地库解密（SQLCipher），写走 UIA 点击/Layout（微信窗口需保持可交互）。两个进程都只绑 `127.0.0.1`，缺 token 不启动。

```powershell
# 1. sidecar（127.0.0.1:8082）
cd packages/dafeiyu-wechat/sidecar
$env:DAFEIYU_WECHAT_SIDECAR_TOKEN="<随机串>"
$env:DAFEIYU_WECHAT_CONTROL_TOKEN="<随机串>"
python wechat_sidecar.py

# 2. Node 通道（控制口 127.0.0.1:8083，控制面板从这里接）
cd packages/dafeiyu-wechat
$env:DAFEIYU_WECHAT_SIDECAR_TOKEN="<同上>"
$env:DAFEIYU_WECHAT_CONTROL_TOKEN="<同上>"
npm start
```

- 权限：主人私聊 → 完整工具集；其他私聊与所有群聊 → 受限工具集（无 shell/文件/子代理等）
- 表情包：私聊可用（与 QQ 共用 `data/nekowhale` 表情库），说「发个开心表情包」直接发图，Agent 回复里也可带 `[sticker:情绪]`；群聊暂不开放
- 一键启动：桌面「大肥鱼 启动」（或 `dafeiyu.ps1 -Action start`）**在交互桌面会话里**会连带拉起微信 sidecar(8082) 与适配器(8083)，令牌自动生成在 `data/wechat/control-token.txt`；`-Action check` 可查 8 个端口
- **前提：微信客户端必须已登录并在跑**。UIA 只能看同一个 Windows 会话，所以 `-Action start` 在 **session 0**（SYSTEM 开机任务）会跳过微信通道；登录后由计划任务 **`DaFeiYu-WeChat`**（Administrator / Interactive）执行 `dafeiyu.ps1 -Action wechat` 在交互桌面里拉起。RDP 断开请用 `deploy\windows\keep-session.ps1` 把会话切回控制台，否则 UIA 也会失效。
- **自检只看端口**：微信「在线」还要求 `clientAlive=true`（客户端窗口在）和 `listenerRunning=true`；以面板「总览 / 微信」卡或 `http://127.0.0.1:8083/internal/state` 为准。
- 控制面板：导航按通道 + 任务分（总览 / 对话 / QQ / 微信 / 格物班 / B站 / 登录 / 人设 / 模型 / 设置）；总览页有「微信」卡（在线 / 主人 / 监听 / 群白名单数 / 插件），「微信」页有「微信通道配置」卡（总开关、主人 wxid、群白名单、触发词、限流、历史；保存要二次密码并落审计）。面板侧需要同名 `DAFEIYU_WECHAT_CONTROL_TOKEN`，没配时如实显示「未配置」而不是报故障
- 群聊默认不响应，需在 `data/wechat/config.json` 的 `groups` 里加 `xxx@chatroom` 白名单
- 停用：`$env:DAFEIYU_WECHAT=0`
- 设计、风险与实机验收记录：[微信通道设计](docs/superpowers/specs/2026-11-30-dafeiyu-wechat-design.md)
- 非格物班聊天策略（表情雨/斗图/关系档位/群纯反应过滤）：[策略设计稿](docs/superpowers/specs/2026-12-04-wechat-chat-strategy-design.md)（**未实施**，待评审；格物班群不在此文范围）

## 安全
- 密钥只放本机 `.env` / DSH Settings，绝不入库。
