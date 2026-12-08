# 大肥鱼主清单：原始需求与当前交付

- 用途：供项目用户和实施助手确认“还有什么没做”，控制范围和验收顺序。
- 类型：reference；唯一维护当前交付状态的清单。
- 最近核实：**2026-12-08**（仓库由 `D:\DaFeiYu` 迁到 `C:\DaFeiYu` 后的回退修复：B站日报/评论推送路径、B站 MCP 依赖、微信会话隔离、面板运维 QQ 目录、打包/备份脚本、3 份文档损坏；四包测试 230/190/76/36 全绿，详见 §7 条目 12）。上一版：2026-11-29（面板重写 R4/R6 落地 + B 站内容/关键词两块补齐 + 值班章程量化闸门后复跑）。面板后端 `tsc --noEmit` 通过、**13 文件 170 项单测全绿**（含 sudo 17 项、人设提案流 19 项、QQ 一键重登 10 项、B 站归档解析与日报路由 4 项）；`typecheck:web` 通过、`build:web` 43 modules 产出 `index-CZfUsUBI.js` 197.42 kB（gzip 64.45kB）/ `index-D9M0F7Hy.css` 13.29kB（gzip 3.25kB）；后端 `dependencies` 仍为空。**面板后端已重启生效**：旧 19:26 非 watch 进程（PID 31764）已停，新进程带同值令牌启动，本节新增的 B 站路由与 `keywords` list 写面均实测 200 / 新 400 文案（见留痕 §4.16）。端到端：QQ 进程带同值 `DAFEIYU_QQ_CONTROL_TOKEN` 重启后控制口 8081 监听，对 8 个 `/api/*` 端点真实冒烟全部 200（health / qq / account / conversations / persona / logs / audit / bili）。**同日追加「一键运维」交付**：`dafeiyu.ps1`（start/stop/check/install-shortcuts/uninstall-shortcuts/panel）+ 桌面 5 快捷方式 + Startup 开机自启；修复旧启动方式的**进程解绑缺陷**（`Start-Process` 起的子进程随启动窗口被一起杀死 → 改用 .NET `ProcessStartInfo` + `CreateNoWindow`），全量重启后**六端口全 LISTEN**、`-Action check` 六行全 `[ OK ]`（见留痕 §4.17）。用户报「B 站关键词消失」经查证为**误判**：`.dsh\bili-duty\config.json` 的 `keywords` 完好（`KPL/算法/俄乌局势/中美关系/国际新闻`）。
- 责任路径：实施助手在每次交付后更新证据；用户决定新增范围和平台外发授权。
- 新鲜度：每次功能、配置、依赖或部署变更后核对；活跃开发期间至少每 7 天复查。超过周期，或关联代码已变而证据未更新，标记“待复验”。
- 事实来源：当前代码和平台回执优先于旧对话中的完成声明；设计文档说明目标，不说明已经实现。

## 1. 当前结论

**目前是 MVP1 基础能力已有、MVP2 私聊文字通道已有、MVP3 部分可用；QQ 侧核心能力（搜索/多轮/看图/归档）已全部真机验收通过。**

关键偏差：QQ 原生 Agent、搜索、看图、归档均已真机验证可用；剩余未闭环项为 B站双端送达回执验收、本地表情库（缺素材）、QQ 群@/白名单/限流等边界能力。
多轮上下文（`history.ts`）与纯文本输出（`format.ts`）已在单轮路线生效；归档模块已接线并**默认写入 `<repo>/data/archive`**（`DAFEIYU_ARCHIVE_DIR` 覆盖，`DAFEIYU_ARCHIVE=0` 关闭），**真机落盘验收通过**。

图片最终范围已经确定：**QQ 看图 + 本地审核表情库**。不包含实时生图、自动网上搜图转发、自研 B 站图片评论。
图片回复在最初设计第 7.2 节已有，属于原主线；新增表情库只是其受控实现。先完成会话和附件边界，不加深单轮代理旁路。

新增交付（2026-11-29）：**本机可视化控制面板** `packages/dafeiyu-panel` 已可运行。同日完成**面板重写 R4/R6**，前端由旧的「四区」（健康/对话/B 站/调教）重构为**六个导航**：总览 / 对话 / 人设 / 值守 / 账号 / 设置，每页首屏只回答一个问题。新增能力：**人设提案流**（AI 只产结构化 diff，采纳/回滚均需二次密码，immutable 段不可改）、**按会话查看逐字对话与记忆摘要**、**QQ 纯面板一键重登**、**账号可改**。**只绑回环，公网/远程访问本期不做**，上线前须重审设计 §11 残余风险。

## 2. 原始 R1–R7 对账

| 原编号 | 最初验收目标 | 状态 | 已有证据 | 尚缺什么 |
| --- | --- | --- | --- | --- |
| R1 | QQ 私聊与群 @，由 Agent 回复 | 部分完成 | 反向 WS、私聊文字、16 项适配器测试；原生 Agent 接线（`agent.ts`，默认开启）、多轮上下文、看图接线（默认开启）、归档接线（默认写 `data/archive`）、群白名单（默认 10003）、本地表情库（CogView-3-flash 生图）；47 项单测 | 群 @ 真机验收、白名单扩展、限流、判重、真实回执；搜索/看图/表情库真机已验证生成，QQ 发图回执待验 |
| R2 | 微信一期预留适配器接口，不接个人微信 | 已完成（2026-11-30 个人微信私聊实测通过；群聊待指定测试群验收） | `packages/dafeiyu-wechat`（Node 适配器 + Python UIA/DB sidecar）；通道统一接口 `src/channel.ts`；设计见 [微信通道设计](superpowers/specs/2026-11-30-dafeiyu-wechat-design.md) §12；主人私聊「你是大肥鱼吗？」13s 收到回复并落库 | 群聊 A3–A5 真实群验收；官方通道仍属 MVP5 |
| R3 | B 站搜索、视频与评论读取、日报 | 部分完成 | 原生插件 2.0.2 已装，有真实日报；状态接口 HTTP 200、loggedIn=true；自动刷 `peakValley=true`、评论 `autoComment=true` 已回读 | QQ 中实际按需检索、每日双端成功投递验收；原生评论/私信真机回执 |
| R4 | 本机 Web UI / CLI 对话 | 基础已建立，端到端待复验 | 宿主本轮 HTTP 200；历史模型调用与路由接入记录 | 新人设实际加载、完整 Web/CLI 对话复验；HTTP 存活不等于模型回答正常 |
| R5 | Linux 常驻，本机关机后仍在线 | 未开始部署 | 没有项目 Compose、Dockerfile、systemd unit 或服务器验收记录 | 服务器资源评估、容器与守护、凭据迁移、重启恢复、本机关机实测 |
| R6 | 自有 API、分层路由、可换供应商 | 核心已实现，扩展与故障验收未齐 | 注册表、代理、四类路由、36 项测试；本轮 `/v1/models` HTTP 200 | 最初提到的权重未实现；网络异常/超时故障转移未覆盖；工具和视觉请求的能力兼容需要验证 |
| R7 | 全程留档，可随时查验 | 有留档，本轮修正状态漂移 | README、安装记录、原设计、ADR、增补设计 | 继续随交付更新本清单；尚无自动文档检查 CI |

“未完成”与“延后”分开：群 @ 和微信接口是原目标欠账；正式微信接入和服务器迁移是后续 MVP，不在当前图片工作里偷偷展开。

## 3. 最早 MVP1 的 Task 1–9

原计划的许多 `[ ]` 没有随实施更新，也混有旧提交步骤；不据此判定全部没做，亦不盲目全勾选。

| 最早任务 | 当前核对结果 | 证据或剩余工作 |
| --- | --- | --- |
| Task 1：DSH 侦察 | 完成历史留痕 | 安装日志包含失败、缓存修复、版本与 CLI 结果 |
| Task 2：启动与本地对话 | 启动有证据；完整对话验收待复验 | 本轮 HTTP 可访问；历史浏览器人工步骤与后续代理验证不能混算 |
| Task 3：供应商配置 | 配置与部分调用有证据 | 历史千问成功；旧智谱返回限流不是两家均成功验收 |
| Task 4：路由包骨架 | 已实现 | 包、类型配置、运行入口、测试文件存在 |
| Task 5：分类 | 已实现并扩展 | 当前为 chat/vision/coding/complex 四类，不是早期五条单测的版本 |
| Task 6：选择与升级 | 核心已实现 | 优先级、供应商切换、状态码降级；不能据此宣称超时和所有网络失败都可恢复 |
| Task 7：注册表与示例 | 已实现 | `config.ts`、示例 YAML、`.env.example` |
| Task 8：人设 | 已统一落地 | 正式文件 `config/persona/dafeiyu.persona.md` 已更新为 v4；QQ `resolvePersonaPath` 向上查找仓库根 `config/persona/` 可解析；B 站 `personaPrompt` 同步为同一 v4 文本 |
| Task 9：README 与留痕 | 文档已有，旧状态已提示 | README 原写 QQ 为后续、测试 25 项；本轮添加主清单入口和当前边界 |

历史计划里的提交步骤不是本轮提交授权。本轮不提交、不清理用户现有改动。

## 4. 当前增补功能与运行配置

| 项目 | 状态 | 核实结果 |
| --- | --- | --- |
| 原生 Agent 接回 QQ | **代码已落地、默认开启** | `adapter.ts` 优先走 `agent.ts`（`dsh --profile headless`），失败回退单轮转发；`DAFEIYU_QQ_AGENT=0` 才关闭。**主人单轮上限 15 分钟**（`data/qq/config.json` 的 `agentTimeoutMs` / 环境变量 `DAFEIYU_QQ_AGENT_TIMEOUT_MS`，1–60 分钟，面板可改、热生效；非主人仍 2 分钟）；超时/崩溃/空答案时**主动私聊主人**告知「这轮没跑完、下面的回答没查证」，不再静默降级 |
| 搜索、来源与多轮上下文 | **多轮+搜索均已真机验收通过** | `history.ts` 两条路线都在用；headless 的 `web_search` 由 DSH `dsh-web` seam 提供，**只内置 DeepSeek 系 provider**（`deepseek-official` 走 Anthropic Messages + `web_search_20250305`；`deepseek-search-api` 走 DeepSeek 专有 `/v1/tools/search`），均需 `DEEPSEEK_API_KEY`。经核实 ZAI/QWEN 密钥**不能**直接替代（wire format/端点不兼容）；已定由用户通过 DSH 凭据 UI 提供 `DEEPSEEK_API_KEY`（已写入 `.credentials.yaml` 的 `refs`，由 Agent overlay 重新打开 `credentials` 插件读取）。真机探针（2026-11-28）：问俄乌最新新闻 → 返回带日期+URL 的真实来源（VietnamPlus + 路透），结论符合人设，纯文本无 markdown。模型推理仍走 `dafeiyu-router/qwen4-max`，DeepSeek key 仅用于搜索 |
| “温和小傲娇”统一人设 | **已统一为 v4** | `config/persona/dafeiyu.persona.md` 与 B 站 `personaPrompt` 同为 v4，含“纯文本、像人不像说明书”约束 |
| QQ 看图、本地表情库 | **看图真机验收通过；表情库已实现并验证生成** | 看图：`buildVisionContent`+`handleVision` 走 vision 路由（glm-4.6v-flash），`DAFEIYU_QQ_VISION=0` 才关闭；真机（2026-11-28）：用户发鲸鱼娘表情包 → 返回准确描述且贴合人设。NapCat 图片为 QQ 公网 CDN URL，`resolveImageSource` 统一处理（公网直传/本地 URL 下载转 base64/本地文件读取转 base64）。表情库：`emoji.ts` 实现「关键词 → L2 写 prompt → CogView-3-flash 生图 → 本地缓存」，`DAFEIYU_QQ_EMOJI=0` 关闭；触发词「发个xxx表情包/来个xxx表情」等；真机生成验证通过（开心主题 65KB PNG 落盘） |
| 分类本地归档 | **真机验收通过** | `archive.ts`（chats/pushes/reports/sources/deliveries）；CLI 默认写 `<repo>/data/archive`（`DAFEIYU_ARCHIVE_DIR` 覆盖，`DAFEIYU_ARCHIVE=0` 关闭）；7 项单测已过；真机（2026-11-28）：`data/archive/chats/qq/2026-11-28.md` 与 `deliveries/2026-11-28.jsonl` 真实落盘，含图片、文字、看图回复、Agent 回复 |
| B 站关键词 | **本轮已设置并回读** | AI、算法、俄乌局势、中美关系、国际新闻；原生 host 同步成功 |
| 浏览与接收账号分离 | 本地配置已核实 | 浏览 UID 10005，接收 UID 10004；不展示登录凭证 |
| QQ 日报目标 | 契约已改造（2026-11-30 修正收件人语义）、端到端送达回执待验收 | `data/qq/config.json`：`biliPushEnabled`（总开关，默认 `true`）+ `biliPushTargets`（**额外**收件人，去重后上限 20）。**主人 QQ 始终会收到**；空数组 = 只推主人，填了就在主人之外顺带再推给他们。旧 `DAFEIYU_BILI_PUSH_UID` 已移除，改用 `DAFEIYU_BILI_PUSH_TARGETS` / `DAFEIYU_BILI_PUSH_ENABLED` |
| 每日日报定时运行 | 已开启，端到端待验收 | `peakValley=true`、`noon/night=true`；仍需双端送达回执验收 |
| 双端各一份成功送达 | 未闭环验收 | 旧报告有 21026 失败；换账号正确不能代替换号后的真实送达回执 |
| 评论 | 原生开启，非审批系统 | `autoComment=true`、`mentionName=傻额36`、`dmMode=both`、`dmUid=10004`、`perDay=5`、`replyToComments=false`；无事前审批 |
| 大肥鱼表情包（nekowhale） | **代码已落地、真机表情段待验收** | `sticker.ts` 封装 `StickerKit`（搜索/取图/`parseReply`）；`adapter.ts` 表情请求先走 nekowhale（未命中回退 CogView 生图），回复里 `[sticker:情绪词]` 拆成文字段+表情段按序发送；`meta/nekowhale.json` 322 张离线知识库；GIF 懒下载到 `<repo>/data/nekowhale`（已 gitignore）；`DAFEIYU_STICKER=0` 关闭。47 项单测通过；真机已见 `[sticker:得意]` 生效，图片段/回执/归档仍待验收 |
| QQ 通道掉线可观测性 | **已上线并真机验证** | ① `adapter.ts` 通道健康探针：离线超 `DAFEIYU_QQ_HEALTH_WARN_MS`（默认 60s）告警一次、重连复位（2026-11-29 实测告警一次后不再刷屏，重连后未再触发）；② `napcat*.json` 的 `fileLog: true` 生效，日志实际写入 `napcat-shell/logs/2026-11-29_14-15-18.342.log`（含 `debug` 级）。探针只告警不自愈，NapCat 掉登录仍需人工扫码重登 |
| 表情包/看图按「理解+回应」而非描述 | **已修复（2026-11-29）** | 缺陷：无配文时视觉提示为「说说你看到了什么」，且 `extractImages` 丢掉 NapCat `sub_type`，分不清表情包与内容图，机器人只做视觉描述。修复：`ImageRef` 保留 `subType`/`summary` + `isStickerImage()`；新增 `VISION_GUIDANCE` 进 system（读懂图/表情想表达什么、结合上下文回应、不要只描述；表情包当成情绪接话）；无配文占位改中性。回归：`adapter.test.ts` +6 用例，QQ 包 **10 文件 122 项全绿**、`tsc --noEmit` exit 0。**模型侧验收（用例/评分/阈值/分诊）见留痕 §9，需真实发表情包复验** |
| 主动推送计入会话上下文 | **已修复（2026-11-29）** | 缺陷：B 站日报经 `applyPushBridge → adapter.sendPrivate()` 主动推送时**不写会话历史**，用户追问「为什么值得」被回「没接上上下文」（留痕见 `data/memory/qq/10002%3A10001.jsonl`）。修复：`sendPrivate()` 确实发出后按 `assistant` 记入 `ConversationStore.key(self_id, userId)`，离线不记、反查不到 `self_id` 只发不记；新增 `selfIdOf(ws)` 反查。回归：`adapter.test.ts` +2 用例，QQ 包 **10 文件 116 项全绿**、`tsc --noEmit` exit 0。**QQ 进程已重启（见留痕 §4.16），待真实会话复验收** |
| 本机可视化控制面板 | **重写后代码 + 构建 + 单测全绿；本机端到端已接通** | `packages/dafeiyu-panel`：`node:http` 只绑 `127.0.0.1:8790`；**六导航 IA**（总览/对话/人设/值守/账号/设置）；`/api/*` **五道闸**（Host + `Sec-Fetch-Site` + Origin + 身份凭据 + sudo 票），`/api/auth/*` 只免第四道；静态资源只校验前三道。文件即库 `data/panel/{settings.json,profiles.json,audit.jsonl,credentials.json}` 原子写 + 链式哈希审计，断链 `verify` 回 500 并给序号。**人设提案流**（`store/persona.ts` + `routes/persona.ts`，immutable 段哈希校验、apply 前段落数校验、版本可回滚、P1–P6 硬约束单测 19 项）。**sudo 二次密码**（`store/sudo.ts`，TTL 5min、单次使用、绑签发会话）。单测 **13 文件 170 项全绿**、`tsc --noEmit` 面板与 `web/` 双通过、`vite build` 产出 `index-CZfUsUBI.js` 197.42kB（gzip 64.45kB）。**B 站内容在面板可见**（`/api/bili/report` 代理 + `/api/bili/watched` 直读插件归档 `digest/<月>.md`，实测 138 行）、**关键词可在面板配**（`list` 字段 + 值守页编辑器）。**端到端**：QQ 进程带 `DAFEIYU_QQ_CONTROL_TOKEN` 重启后控制口 8081 监听，8 个 `/api/*` 端点真实冒烟全部 200（`conversations` 因尚无落盘记忆返回 `n=0`，属如实空态）。**面板后端已重启**（旧 19:26 PID 31764 已停），上述新 B 站路由已在 8790 实测生效：`/api/bili/report` 200、`/api/bili/watched` 200（total 138） | 公网/远程访问未做（本期明确不做，需重审设计 §11）；浏览器 a11y 快照已确认登录门渲染且**无 JS 报错**，登录已在留痕 §4.16 只读验证、登录后六页点击全流程与像素截图待补（不代用户改配置；截图受工作区根目录限制）；**真机**「QQ 发图体现上下文」「记忆摘要可见」「B站日报双端实收」「面板 B 站归档可见 / 关键词读写生效」待用户侧触发验证 |
| 旧自研发布器 | 搁置，未接入 | `biliPost.ts` 与 `post_comment.py` 保留不启用，不擅自删除 |

日报 QQ 桥会在**文件内容变化**时尝试推送，不保证“每天恰好一次”。`sendPrivate()` 返回 true 只表示提交 WebSocket 发送，并非 QQ 成功回执；此时持久化摘要会留下漏发风险，需要按增补设计修正。
“B站日报”当前只读取已有本地报告；“刷B站”也没有触发新一轮检索。不能把这一文本快捷入口算作 QQ 按需浏览已完成。

## 5. 唯一待执行清单与顺序

以下为交付清单，不复制各文件的代码实施步骤；技术细节链接到对应设计。每项完成必须补代码、测试和实际验收证据。

### P0：收回原定主线

- [x] 对照原始需求与最早任务核实当前进度。
- [x] 确定 QQ 看图 + 本地表情库，不做实时生图。
- [x] 原生接口更新五组关注词并核实仅 keywords 变化。
- [ ] 补原有白名单、限流、判重和连接认证边界，再扩大 QQ 工具与附件能力。
- [x] 原生 Agent 已接线（**默认开启**，`DAFEIYU_QQ_AGENT=0` 关闭）；搜索已真机验收通过（`DEEPSEEK_API_KEY` 由 DSH 凭据 UI 写入 `.credentials.yaml` 的 `refs`，Agent overlay 重开 `credentials` 插件读取），多轮不串号已有 `history` 单测。
- [x] 修复人设默认路径，统一正式人设为 v4；**真机对话已验证**（Agent 回复风格贴合"温和小傲娇"人设，纯文本无 markdown）。
- [x] 归档模块与投递状态已实现并有单测，CLI 默认写入 `data/archive`；**真机落盘验收通过**（chats/deliveries 真实生成）。
- [x] 看图已接线（**默认开启**，`DAFEIYU_QQ_VISION=0` 关闭）；**真机验收通过**（用户发图 → 返回准确描述，贴合人设）；`resolveImageSource` 处理公网 URL/本地 URL/本地文件三种来源。
- [x] 重启 NapCat 并扫码重登 10002（2026-11-29）：快速登录被 QQ 拒绝（原话「你的用户身份已失效，为保证账号安全，请你重新登录」），改用二维码登录成功；已核实 `napcat_10002.json` 被加载、反向 WS 连上 `ws://127.0.0.1:8080`、主人私聊收到回复（含 `[sticker:打招呼]`）、磁盘日志真实写入。**扫码这一步不可代做，须用户本人**。
- [ ] 准备真实可用且来源/许可清楚的本地表情素材并验收 QQ 实际图片段、回执和归档；空目录不算库已交付。
- [ ] 按既定“每日 + 按需”要求补齐调度和推送运行配置，验证 QQ 10001 与 UID 10004 各一份、重启不重发；不因核对清单直接触发外发。
- [ ] 完成 MVP2/3 联合验收与留痕后，再标记里程碑完成。

### P1：补原清单欠账

- [ ] 群 @ 入口，默认不开全群响应，需名单与群授权。
- [x] 统一通道接口、微信适配器骨架与官方接入边界说明。**2026-11-30**：`packages/dafeiyu-wechat` 交付私聊闭环；官方 iLink 因不支持群聊在[设计 §3](superpowers/specs/2026-11-30-dafeiyu-wechat-design.md)排除。
- [ ] 路由超时和网络故障转移、工具/视觉兼容验证；权重按原设计列入增强项，不冒充已有。
- [ ] 更新本地启动与恢复指南，进行 Web/CLI、人设、代理与 QQ 的复验。

### P2：按原路线后续交付

- [ ] MVP4：服务器资源评估、Docker 化、systemd、凭据迁移、监控与备份、恢复与关机验收。
- [ ] MVP5：官方微信通道接入（个人微信号通道已于 2026-11-30 另行交付，见下节；官方 iLink 不支持群聊，仍不采用）。

### 微信个人号通道（2026-11-30，私聊实测通过；群聊待验收）

- 设计与风险：[微信通道设计](superpowers/specs/2026-11-30-dafeiyu-wechat-design.md)；执行顺序：[微信通道计划](superpowers/plans/2026-11-30-dafeiyu-wechat-channel.md)
- [x] W0 通道契约 + W2 适配器 + W3 控制口 + W4 群级插件/红包钩子；`npx tsc --noEmit` 通过，`npx vitest run` 43 项全绿。
- [x] W1 sidecar 实机起服：`/health` 返回真实 wxid；缺 token 401、非回环 Host 403。
- [x] 私聊闭环实测：Node `/internal/send-private` → sidecar → 微信 8.5s 落库；主人提问「你是大肥鱼吗？」13s 后收到 Agent 回复；`Listener` → `/internal/ingest` 推送正常，自身消息判定 `ignored-self`。
- [ ] 群聊实测按用户指令暂停（群发送曾出现「发出后被撤回」）：A3 群 @ 回复、A4 白名单、A5 限流 待用户指定测试群后验收。
- [x] 面板接入（2026-11-30）：`loopback.ts` 增加 `wechat` 目标（`http://127.0.0.1:8083`）；新增 [routes/wechat.ts](../packages/dafeiyu-panel/src/routes/wechat.ts) —— `GET /api/wechat/state`、`GET|POST /api/wechat/config`、`POST /api/wechat/send-owner`，两条写路由进 `SUDO_ROUTES`；总览页新增「微信」卡并并入一句话结论，账号页新增「微信通道配置」卡（before 对照 + 只提交改动字段 + 二次密码）。写面字段白名单与微信侧上限一致（`groups` 可空、`groupTriggers` 不可空、端口不可写），收件人由 `/internal/state` 的 `ownerWxid` 推导、占位值直接拒发。缺 `DAFEIYU_WECHAT_CONTROL_TOKEN` 时四条路由均回 `200 + configured:false` 且**不发请求**。面板单测 **15 文件 184 项全绿**（新增 `test/wechat.test.ts` 10 条）。

### 新增范围：本机可视化控制面板（已完成，公网部分不做）

- [x] P0 安全地基：只绑回环、四道闸、body/URL 上限、限流、原子写、链式哈希审计。
- [x] 密码登录（2026-11-29 追加）：首次打开设密码（scrypt 哈希落 `data/panel/credentials.json`），之后密码登录走 `HttpOnly; SameSite=Strict` 会话 Cookie（12h、进程内存）；`DAFEIYU_PANEL_TOKEN` 降为可选兼容通路；`/api/auth/*` 只免第四道闸。
- [x] P1/P2 只读可观测：B 站健康、QQ 连接与掉线证据、对话归档尾部、B 站推送日志。
- [x] P3 写面白名单：人设调教（全局 / 按用户 / 按群 / 群内单人）、主动看视频、扫码重登、给主人 QQ 留言。
- [x] P4 前端：Vite + React + TS 四区，密码登录页 + 二次确认 + 结果提示；`vite build` 与 `tsc --noEmit` 通过。
- [x] P5 文档：[面板使用指南](../panel-guide.md)，本清单与新鲜度表更新。
- [ ] 公网/远程访问：本期明确不做。要做先重审设计 §11 的 R-1…R-8 并补 TLS、反代与鉴权方案。

### 面板重写（2026-11-29 决策，进行中）

用户判定现有面板「臃肿难用」，并新增 4 类能力诉求（QQ 一键重登、主人账号可改、人设提案式编辑、记忆与总结查看）。用户 2026-11-29 选定**路线 A：前后端全量重写**（前端保留 React + Vite）。**同日 R0 事实核查后改为「保留安全内核、增量演进」**——现后端已零运行时依赖、S1–S12 中 11 条被 119 项测试锁住，唯一缺口 S7 是 R3 待做（设计 §0.7 / 计划 R0 结论）。

- 设计与决策：[面板重写设计](superpowers/specs/2026-11-29-dafeiyu-panel-rewrite-design.md)（含 ADR、12 条安全不变量、人设提案流硬约束）
- 执行顺序与验收门槛：[面板重写计划](superpowers/plans/2026-11-29-dafeiyu-panel-rewrite-plan.md)
- [x] R-1 独立快修：B 站日报跑通。**2026-11-29 实跑验证**：在 headless profile 补注册 `qwen-token-plan-individual-cn` 后，手动一轮值班 `刷B站结束（manual，code=0）`，挑中 3 条、报告追加写入 `out/2026-11-29.md`（公开评论 1 条 rpid 325505902704 + B站私信 UID 10004）。推送 UID（`DAFEIYU_BILI_PUSH_UID`）经用户决定并入 R2 的配置文件通路，本轮不改 env。
- [x] R0 地基核查与收口。**2026-11-29**：复跑面板 10 文件 / 119 项全绿、QQ 包全绿、两个 `tsc --noEmit` 通过；S1–S12 中 11 条被现有测试锁住（矩阵见设计 §0.7），唯一缺口 S7（sudo）并入 R3。据此**不改后端**，收口为「保留安全内核、增量演进」，后端 `dependencies` 仍为空。
- [x] R1 只读可观测 + 总览聚合。**2026-11-29 落地（含一处实现偏差）**：只读端点齐备 —— `GET /api/health`（面板自检 + 审计链）、`/api/bili/status`、`/api/qq/state`、`/api/diagnostics/qq`、`/api/archive/{list,tail}`、`/api/logs/{list,tail}`；上游不可达统一返回 `{ok:false, reachable, configured, error, at}` 不抛给用户。**偏差**：未单列 `/api/overview` 聚合端点，总览页改为前端并行轮询 `health` + `qq/state` + `bili/status` 聚合（[OverviewView.tsx](../packages/dafeiyu-panel/web/src/views/OverviewView.tsx#L9-L11)），功能等价。8 端点真实冒烟全 200。
- [ ] R2 QQ 侧：会话落盘 / 长期记忆 / 上下文注入 / 图片带上下文。**2026-11-29 代码与单测落地**：新增 `config.ts`（`data/qq/config.json`，env 兜底 + 原子写）、`history.ts` 逐字落盘（默认 10 天 TTL、凭证行不落盘、坏行跳过）、`memory.ts` 分级摘要（L1 每 20 条 / L2 每 4 段，摘要永久）、[adapter.ts](../packages/dafeiyu-qq/src/adapter.ts) 上下文注入（人设 → 语气 → 长期摘要 → 最近逐字 → 本轮，**发图与发文字共用**）、控制口扩到 7 路由（config 读写 + reload）。QQ 包 **104 项全绿**、`tsc --noEmit` 通过（顺带修掉 `envInt` 把空环境变量误当 `0`、导致默认主人 QQ 变 `1` 的真实缺陷）。**待实机验收**：真实 QQ 发图体现上下文、摘要文件生成、面板改 `data/qq/config.json` → reload 生效（`DAFEIYU_QQ_CONTROL_TOKEN` 尚需面板与 QQ 两边配同值）。
- [x] R3 写面 + 二次密码（sudo）。**2026-11-29 落地**：`store/sudo.ts`（TTL 5min、单次使用、绑签发会话）+ `routes/sudo.ts`（`POST /api/auth/sudo`，含退避限流与审计 `auth.sudo`）+ `routes/account.ts`（`POST /api/account/qq`，字段白名单 + 越界 400），`server.ts` 给 8 条写路挂第五道闸（sudo 在字段校验之前）。面板单测 **17 项 sudo 用例全绿**；实机验收并入 R7。
- [x] R4 人设提案流。**2026-11-29 落地**：`store/persona.ts`（段落解析 + immutable 段哈希、版本目录 `config/persona/history/` 读写、apply 前段落数校验、propose 不落盘的 mtime 守卫）+ `routes/persona.ts`（`GET /api/persona`、`POST /api/persona/propose`、`POST /api/persona/apply`、`POST /api/persona/rollback`、`GET /api/persona/history`）；propose 只调 router（8787）产结构化 diff、不落盘；apply/rollback 挂第五道闸 sudo。人设真源 `config/persona/dafeiyu.persona.md`，B 站副本只对照漂移（`biliCopyUpToDate`）。**单测 19 项**逐条覆盖 P1–P6：propose 后文件 mtime 不变、diff 触碰 immutable 段被拒、篡改后 apply → 409、apply → rollback 回到上一版、无 sudo apply → 403。前端 `PersonaView`（当前人设分段 + immutable 标记 / 提案 diff 对照 / 版本历史）。
- [x] R6 前端重做（六个导航新 IA）。**2026-11-29 落地**：`web/src/views/` 六页 `OverviewView / ConversationsView / PersonaView / DutyView / AccountView / SettingsView`；`App.tsx` 六导航外壳（登录页 + 首次设密码 + 锁定 + sudo 弹框注册）；旧四页 `HealthView / BiliView / ChatView / StyleView` 已删，功能全部迁入新六页（调教滑杆并入对话页 `AttitudeEditor`），无「旧版有、新版没有」落差。`typecheck:web` 与 `build:web`（43 modules，`index-CZfUsUBI.js` 197.42kB）通过。
- [ ] R7 端到端验收与文档同步。**进行中**：已过 —— 单测 14 文件 174 项全绿（S1–S12 逐条有测试锁定）、`typecheck`/`typecheck:web`/`build:web` 通过、后端 `dependencies` 为空、8 个 `/api/*` 端点真实冒烟全 200、浏览器 a11y 快照确认登录门渲染且**无 JS 报错**；面板后端已带同值令牌重启、`/api/bili/report` 与 `/api/bili/watched` 实测 200（留痕 §4.16）；文档同步本轮完成（设计、计划、`panel-guide.md`、本清单 + [2026-11-29 开发日志](install-log/2026-11-29-panel-rewrite.md)）。**待**：登录六页点击全流程（不代用户改配置）、像素截图（受工作区根目录限制）、真机「发图带上下文 / 记忆摘要可见 / 日报双端实收 / B 站归档可见 / 关键词读写生效 / **群聊共享记忆与发言人标注生效**」。
- [x] R5 QQ 一键重登（纯面板）。**2026-11-29 落地**：`napcat.ts`（WebUI 登录 + 6 条 QQLogin 接口 + 二维码落盘读取，`credential` 只存内存、401 重登重试一次）+ `routes/qq-login.ts`（`GET /api/qq/login/state` 只读、`POST .../start`、`POST .../poll` 需 sudo，含 3s/1s 节流与终态只上报一次）；`loopback.ts` 加 `napcat` 白名单。QQ 包 114 项、面板 146 项全绿，`tsc --noEmit` 双通过。**实机验证**：直打真实 `127.0.0.1:6099` 得 `isLogin:true`、两个快速登录账号（10001/谨旸、10002/威力）、二维码 data URL（约 597 字节）。前端二维码展示 + 扫码按钮并入 R6。
- [x] 附：B 站日报推送目标契约改造（用户 2026-11-29 强调）。**默认跟随主人 QQ、主人 QQ 改了推送目标随之改、可扩展多收件人**：`QqConfig.biliPushUid: number` → `biliPushEnabled: boolean` + `biliPushTargets: number[]`（空 = 跟随 `ownerQQ`，去重后上限 20），新增 `biliRecipients()` 统一解析；`BiliReporter` 单目标 → 多目标 + **逐目标送达记账**（`{hash, delivered:[...]}`，某个收件人离线只补它，其他人不重复收）；旧 `DAFEIYU_BILI_PUSH_UID` 移除，改 `DAFEIYU_BILI_PUSH_TARGETS` / `_ENABLED`；面板 `account.ts` 同步（`bool` / `uids` 两种字段类型）。QQ 包 **114 项**、面板 **146 项**全绿，`tsc --noEmit` 双通过。真实数据实跑：`data/qq/config.json` → 收件人 `[10001]`；主人改 10086 → 收件人 `[10086]`；今日报告 5 条会推给 10001。**待**：QQ 进程带 `DAFEIYU_QQ_CONTROL_TOKEN` 重启后端到端收到日报。
- [x] 补：面板显示 B 站读到的东西（用户 2026-11-29 追问「3080 没展示吗」）。**先澄清边界**：`http://127.0.0.1:3080/` 是 DSH 自身 Web，根路径要 DSH 登录故回 401，B 站内容本来在它的「设置 → 刷B站」里，并未丢；真正断的是**面板这侧**——旧卡读 `data/archive/reports/bilibili/`，而写入方 `snapshotReport()` 全仓无调用者，目录从未生成，所以恒空。**修法**：新增 `GET /api/bili/report`（代理插件 `/api/bili-duty/report`，只认 `YYYY-MM-DD` 的 `day`）与 `GET /api/bili/watched`（**不代理**插件 `/api/bili-duty/watched`——2026-11-29 实测该接口结构性恒 `total:0`，因为它只解析 `seen.md` 的 `| 日期 | BV | … |` 表格行，而值班章程写的是 `digest/<月>.md` 里的 `日期 · BV · 标题 · UP · 结论 · 链接` 行；面板改为**只读直读插件归档** `digest/<月>.md`，解析规则「认不出的行直接丢、不猜」，标题含「 · 」不错位、同日同 BV 去重）。前端 `DutyView` 用「B 站日报」正文卡 + 「它刷过的视频」列表卡替换原空卡，各 60s 轮询。**实证**：对真实 `digest/2026-11.md` 跑解析得 138 行（挑中 10 / 跳过 128）；上游 status 为 `ranToday:2 / pickedToday:5 / version 2.0.2`、report `exists:true / textLen:6174`。单测加 4 项（report 恒 200 带 `reachable`、归档缺失/目录缺失/解析挑中与跳过三种口径）。
- [x] 补：面板配 B 站关键词（用户 2026-11-29 追问「关键词没处加」）。**根因两处**：写面把 `keywords` 声明为 `text`，而插件 schema 是 `z.array(z.string())`，传字符串会被插件 `normalize()` **静默丢弃**；且前端根本没有输入框。**修法**：`bili-write.ts` 加 `list` 字段类型（每项非空、≤60 字符、总数 ≤50，越界 400），`DutyView` 加「关注关键词」编辑器（按行拆分、dirty 期间不被轮询覆盖、保存走 sudo「修改 B 站关注关键词」）。**未做**：UP 主订阅——插件 schema 无对应字段，只能按关键词搜，已如实说明不做；插件 2.0.2 → 2.5.3 升级需重装依赖 + 保留用户 `duty.md` + 重启 DSH，超本轮范围，待用户裁决。

- [x] 补：QQ 会话粒度改「一个私聊一份、一个群一份」（用户 2026-11-29 拍板）。**改法（QQ 侧）**：[adapter.ts](../packages/dafeiyu-qq/src/adapter.ts) 群聊会话键 `${selfId}:g${groupId}:u${userId}` → `${selfId}:g${groupId}`（群里所有人共享一段记忆），新增 `withSpeakerTag` 给群消息进模型/写逐字前加「昵称(QQ号)：」前缀（昵称取群名片 → 昵称 → QQ 号，私聊不加），`buildContext` 群聊回放窗口上调到 ≥ 24 条（`GROUP_HISTORY_MESSAGES`）。**改法（面板侧）**：`routes/conversations.ts` `parseKey` 新增群级键分支（`selfId:g群号` → 只有 groupId）、[ConversationsView.tsx](../packages/dafeiyu-panel/web/src/views/ConversationsView.tsx) `labelOf` 增「群 <群号>」、`AttitudeEditor` 增「有 groupId 无 userId → 按群」分支（`style.ts` 的 `group:<群号>` 档位本就存在）。旧版群内单人键仍可解析查看，**已成孤儿**。**单测**：QQ 包 `adapter.test.ts` 加 2 项（群键 + 前缀落盘 / 私聊不加前缀）、面板新增 `test/conversations.test.ts` 4 项。QQ 包 10 文件 **124 项**、面板 14 文件 **174 项**全绿，`tsc --noEmit` 双通过、`typecheck:web` 通过、`build:web` 43 modules → `index-DZbSU0ud.js` 197.53kB（gzip 64.47kB）。**已重启生效**：QQ 进程与面板后端均已带同值令牌重启（QQ `<- NapCat connected`），群聊改走 `${selfId}:g${groupId}` 新键并带发言人前缀；**待实机验收**真机群聊体现共享记忆与发言人标注。
- [x] 补：会话记忆沉淀（用户 2026-11-29 要求「把和 10001、10006 的对话沉淀一下，碎片可以清掉」）。**做法**：把 `data/memory/qq` 整目录备份到 `%TEMP%\dafeiyu-memory-bak-20261129-212142`；用一次性脚本（跑完已删 `tools/seed-memory.ts`）从归档 `data/archive/chats/qq/2026-11-28|29.md` 回填 10006 的 48 条逐字，再对两个 key 各跑 `memory.reset` + `maybeSummarize`（阈值压到 1）⇒ 两条 L2 长期摘要生成、`segments.jsonl` 折空、`index.json` 记水位。**逐字未清**（等用户确认后再清）。
- [x] 补：值班章程「判据」量化闸门 + 搜索排序口径（用户 2026-11-29 授权「改章程加量化闸门」，用于治「B 站推的播放质量都很低」）。**根因**：不是工具缺信号（`bili_search` 本就支持 `order` 且返回 `play`/`duration`），而是章程「判据」整节**零量化** + **未规定搜索排序**（工具默认 `totalrank`）。**实测推翻预设**：`order="click"` 是**全站热度榜**（关键词「AI」前 10 条播放 2200 万–3700 万、发布 118–2304 天、**7 天内 0 条**），与「近 7 天优先」**直接冲突** ⇒ 章程改为**每关键词 `totalrank` + `pubdate` 双跑**当候选池，`click` 只当「有没有人看」的参考。**改动**（`d:\DaFeiYu\.dsh\bili-duty\duty.md` 5 处）：版本行、第 1/2 步排序口径 + 「**先过闸门、再看内容**」、「判据」换成 **9 行量化闸门表**（发布 ≤7 天 / 播放 ≥200（深度稿 ≥3 分钟且命中方向 ⇒ 放宽 ≥50；≤24h 豁免）/ 时长 ≥30 秒且 >60 分钟录播默认跳过 / 方向词表命中 / 题材排除表 / 引流排除表 / 发布时间读不到按跳过），报告「档位」判据与「判据」解耦、归档行补**量化跳过写法**。**复跑验证（只读，改完即跑）**：5 关键词 × `{totalrank,pubdate}` 去重 **97 候选 → 通过 21 / 挡掉 76**（挡：没命中方向 28 / 方向外 19 / >7 天 16 / >60 分钟 6 / <30 秒 3 / 播放 <200 且非 24h 1 / 时间读不到 3），**通过项最高播放仅 108844** ⇒ 印证「**低播放 ≠ 不值得**」（真正该看的 `BV1Dk1LzfEox` 273 / `BV1w511z8Ew8` 20 / `BV1Fp1LzkESx` 2507），主判据=相关性 + 新鲜度，播放量只当噪声下限。**安全**：本机 sha `e4051f2f…623f` ≠ 插件 shipped / 账本 `743574e1…4749` ⇒ `ensureCharter` 保留本机改动、**不写 `duty.md.new`**（实测 `False`）。**待生效**：下一轮值班即按新闸门跑。用例 / 阈值 / 失败分诊见 [留痕 §10](install-log/2026-11-29-panel-rewrite.md#L295)。

用户已拍板的取舍（覆盖既有取向）：逐字对话**落盘**、保留 7–10 天、摘要永久 + 可再摘要；主人 QQ 号**可写**（撤销「永久只读」，改由 sudo 兜底）；**会话粒度 = 一个私聊一段记忆、一个群一段记忆**（群里所有人共享，靠发言人前缀区分，不再按群内每人各存一份）。

### 本期明确不做

- 自研评论审批系统及免审批切换。
- 自研 B 站图片评论发布器、修改第三方插件包。
- 实时 AI 生图、自动搜图直接转发、UI 重绘、多租户或新数据库服务。

基础顺序：**访问边界 → 原生会话/搜索/人设 → 归档/回执 → QQ 图片 → 每日双端闭环 → 补齐原清单 → 服务器与微信**。
这是实现依赖关系，不是撤回已确认的图片范围；不会为抢先演示图片再搭一条独立聊天旁路。

## 6. 文档事实源与新鲜度

**不重复规则：当前交付状态只维护在本清单；需求、决策、实施步骤各有唯一文档。旧记录保留为历史并标注，不能作为当前状态的另一份权威清单。**

| Doc | Diátaxis quadrant (tutorial / how-to / reference / explanation) | Responsibility path | Source of truth | Last verified | Verification cadence | Staleness signal |
| --- | --- | --- | --- | --- | --- | --- |
| [主清单](project-checklist.md) | reference | 助手交付后更新，用户定范围 | 代码、测试、原生配置、平台回执 | 2026-11-30 | 每次交付 / 7 天 | 已变更无新证据 |
| [最初设计](superpowers/specs/2026-11-28-dafeiyu-design.md)（architectural） | explanation | 用户批准，助手维护关联决策 | 原始 R1–R7 与获批范围 | 2026-11-28 范围核对 | 每次范围变更 / 30 天 | 新决策未链接 |
| [MVP1 计划](superpowers/plans/2026-11-28-mvp1-foundation.md) | how-to | 助手标注历史计划 | 原始步骤，仅供追溯 | 2026-11-28 状态核对 | 不再作为当前执行计划 | 读者将旧勾选当现状 |
| [DSH 留痕](install-log/2026-11-28-dsh-install.md) | reference | 助手追加真实记录 | 历史命令输出 | 2026-11-28 核对 | 安装 / 依赖变更 | 早期失败或待办被当最新 |
| [QQ 留痕](install-log/2026-11-28-mvp2-qq-channel.md) | reference | 助手追加联调结果 | 历史文本私聊日志 | 2026-11-28 核对 | 联调 / 协议变更 | “全链路”被误读成 Agent 全功能 |
| [面板重写留痕](install-log/2026-11-29-panel-rewrite.md) | reference | 助手追加真实记录 | 本日命令输出与复跑证据 | 2026-11-29 核对 | 面板 / QQ 变更 | 过程记录被当成验收完成 |
| [QQ 操作指南](mvp2-qq-napcat-guide.md)（operational） | how-to | 助手更新，用户按指南运行 | 当前入口、原生配置 | 2026-11-28 静态，登录重启未复验 | 启动配置变化 / 7 天 | 账号、端口、变量或步骤变化 |
| [B 站 ADR](decisions/ADR-0001-reuse-dsh-bili-scroll.md)（architectural） | explanation | 用户决策，助手追加覆盖关系 | 最新修订“原生为主” | 2026-11-28 核对 | 原生插件 / 评论决策变化 | 正文旧审批方向被误用 |
| [增补设计](superpowers/specs/2026-11-28-qq-agent-search-archive-design.md)（architectural） | explanation | 助手实施与验收 | 用户已批准的目标 | 2026-11-28，图片范围已确定 | 每次实施边界变化 | 被当成已上线 |
| [人设 v4 候选](superpowers/specs/2026-11-28-dafeiyu-persona-v4-proposal.md) | reference | 助手候选稿，正式配置落地后关联 | 风格建议，不是运行提示词 | 2026-11-28 文件核对 | 正式人设更新 | 候选与运行混淆 |
| [阶段零计划](superpowers/plans/2026-11-28-qq-agent-phase0-verification.md) | how-to | 助手逐项记录证据 | 实施前接口侦察 | 2026-11-28，运行契约仍待验证 | 每次前置验证 | 前置通过被当成功能交付 |
| [面板使用指南](panel-guide.md) | how-to | 助手更新，用户按指南运行 | 当前启动命令、环境变量、端口与六导航操作 | 2026-11-30 补微信控制口/令牌与两处微信卡片（184 项测试同轮） | 端口/环境变量/启动步骤变化 / 7 天 | 命令、端口或 token 流程变化 |
| [面板设计](superpowers/specs/2026-11-29-dafeiyu-panel-design.md) | explanation | 用户批准，助手维护安全边界 | 注入点、写面白名单、§11 残余风险 | 2026-11-29 实施核对 | 暴露面或写面变化 / 30 天 | 公网化前未重审 §11 |
| [面板计划 P0–P5](superpowers/plans/2026-11-29-dafeiyu-panel-p0-p5.md) | how-to | 助手标注执行顺序 | 阶段产出与验收门槛 | 2026-11-29 全部阶段完成 | 完成即转历史参考 | 读者把计划当交付证据 |
| [面板重写设计](superpowers/specs/2026-11-29-dafeiyu-panel-rewrite-design.md) | explanation | 助手维护，用户批准路线与取舍 | §0.7 决策 + §2 十二条安全不变量 + §3 六导航 IA + §5 提案流 P1–P6 | 2026-11-29 R4/R6 落地 | 路线或安全边界变化 / 30 天 | §0.7 与实现漂移 |
| [面板重写计划](superpowers/plans/2026-11-29-dafeiyu-panel-rewrite-plan.md) | how-to | 助手标注 R0–R7 执行顺序 | 阶段产出与验收门槛；R0 已收口为「保留安全内核、增量演进」 | 2026-11-29 R1–R6 落地、R7 进行中 | 每阶段完成 / 范围变更 | 把「代码落地」当「已实机验收」 |

### 运维新鲜度矩阵

| 运维信息 | 当前证据 | 触发复验 | 尚需交付 |
| --- | --- | --- | --- |
| 宿主和路由存活 | 本轮两个 HTTP 200 | 进程重启、升级、换端口 | 完整模型对话探针及恢复说明 |
| QQ 登录和连接 | 仅历史联调成功，不声称本轮重登 | NapCat 重启、账号或 token 变化 | 白名单/认证、端到端回执和启动参数 |
| 每日任务与投递 | 自动刷已开启（`peakValley=true`），旧私信留有失败记录 | 调度开关、账号、网络或回执逻辑变化 | 双端闭环、失败提示、不重复投递 |
| 归档与恢复 | 模块已实现并默认启用，尚无真实数据写入 | 第一条数据写入、目录/格式变化 | 脱敏与恢复、删除验证；确认 `data/` 已被 `.gitignore` 忽略 |
| 服务器常驻 | 未部署 | 首次部署、资源/版本变化 | systemd/容器、监控和恢复操作手册 |
| 指标/仪表盘 | 尚无统一指标面板 | 新增状态接口或告警 | 明确“已提交/已确认/失败/未知”的指标口径，不伪报已有监控 |
| 面板存活与鉴权 | 2026-11-30 本机实测五道闸、审计链、六导航；15 文件 184 项单测全绿（另 QQ 包 10 文件 124 项）；8 个 `/api/*` 端点带令牌真实冒烟全 200；B 站归档解析 138 行实证；本轮新增微信 4 条路由（缺 token 回 `configured:false`、无 sudo 票 403、写配置落 `wechat.config.update` 审计，均有单测） | 端口/token/前端构建变化，公网化 | 公网前重审设计 §11；QQ 控制口 token 与 8081 监听、`DAFEIYU_WECHAT_CONTROL_TOKEN` 与 8083 监听需在部署时一并配置（一键启动器已自动注入） |

文档交付检查：本轮对改动文件执行本地链接/锚点检查及 `git diff --check`；运行两个包测试与类型检查。仓库尚未配置文档 CI，不能声称每次 PR 自动执行。
后续每个文档变更需关联功能条目、运行同样检查并记录结果；引入 CI 时将链接检查和格式检查作为每次文档 PR 必跑项。
发布/迁移前必须具备最新启动恢复指南、凭据迁移说明、归档恢复说明及验收记录；缺失项不能靠安装日志替代。
发现误导旧文档时优先加历史/覆盖说明并链接事实源，保留原始证据，不静默改写历史。已退出当前流程的计划标记为历史参考，不删除。
可发现性验证：从 README 一次点击到本清单，从本清单到每一份需求、计划和证据；不要求读者翻聊天记录寻找下一步。

## 7. 本轮确实完成的动作

1. 核对最初 R1–R7、MVP1 Task 1–9 与 MVP1–5 路线；识别实现、运行和留档之间的差距。
2. 原生 POST `/api/bili-duty/config` 仅提交 keywords，回读确认 host 同步成功且其他字段未改变。
3. 只读探测 DSH `/api/bili-duty/status` 与 router `/v1/models` 均 HTTP 200。插件状态 loggedIn=true，不等同 B 站外部凭据完整验证。
4. QQ 47 项、router 36 项测试全通过，两个 `tsc --noEmit` 通过。单测覆盖纯文本转换、多轮历史、归档落盘（写到临时目录）与 Agent 任务构造；不含真实看图、搜索、表情或双端送达。
5. 落地 QQ 原生 Agent 接线（`agent.ts`）、看图（`buildVisionContent`/`handleVision`）、归档模块与单测，并更新统一人设 v4。原生 Agent 与看图现**默认开启**（`DAFEIYU_QQ_AGENT=0` / `DAFEIYU_QQ_VISION=0` 关闭），归档默认写入 `data/archive`；三者真机验收待做。本轮没有发送公开评论或测试推送、没有重启服务、没有提交。
6. 交付本机可视化控制面板 `packages/dafeiyu-panel`：`node:http` server（只绑 `127.0.0.1:8790`）+ 四道闸 + 文件即库 + 链式哈希审计 + 前端四区（健康 / 对话 / B 站 / 调教）。证据：面板单测 9 文件 104 项通过、面板与 `web/` 两处 `tsc --noEmit` 通过、`vite build` 40 modules 产出 `index-jfMtKobn.js` 167.81kB（gzip 55.15kB）；HTTP 探针实测 `GET /` 200、`GET /api/nope` 带 token 仍 404、跨站 Origin 403 并落审计；浏览器实测错 token 401、健康区拉到 NapCat 真实日志尾部、对话区两天归档可切、B 站扫码真实出二维码并进入 waiting 轮询、调教预设改滑杆后保存二次确认并落盘 `data/panel/settings.json` + 审计 seq。**只做了本机，未做公网，未提交。**（注：此「四区」版本已被下方重写取代。）
7. **面板重写 R-1 → R6 落地、R7 进行中**：
   - 后端收口为「保留安全内核、增量演进」；新增 **sudo 第五道闸**（R3）、**人设提案流**（R4，`store/persona.ts` + `routes/persona.ts`）、**QQ 一键重登**（R5，`napcat.ts` + `routes/qq-login.ts`），`loopback.ts` 加 napcat / router 白名单。
   - 前端由「四区」重构为**六导航**（R6）：`OverviewView / ConversationsView / PersonaView / DutyView / AccountView / SettingsView`，旧四页已删、功能全部迁入。
   - 证据（本轮复跑）：面板 `tsc --noEmit` 通过、**13 文件 170 项单测全绿**、`typecheck:web` 通过、`build:web` 43 modules 产出 `index-CZfUsUBI.js` 197.42kB（gzip 64.45kB）、后端 `dependencies` 为空；QQ 进程带 `DAFEIYU_QQ_CONTROL_TOKEN` 重启后 8081 监听、NapCat connected、B 站推送桥启用；8 个 `/api/*` 端点带令牌真实冒烟全 200。**面板后端已重启生效**：旧 19:26 非 watch 进程（PID 31764）已停，本轮新增的 `/api/bili/report`、`/api/bili/watched`（读 `digest/<月>.md`）与 `keywords` list 写面均已在 8790 实测生效（report 200 / watched 200 / 51 项超限 → 新 400 文案，见留痕 §4.16）；前端静态产物已换新。
   - 本轮**未提交**；浏览器全流程截图受工作区根目录限制未取（仅确认首屏无 console 报错）；真机「发图带上下文 / 记忆摘要可见 / 日报双端实收」待用户侧触发。
   - 过程记录见 [面板重写留痕](install-log/2026-11-29-panel-rewrite.md)。
8. **2026-12-02 漏回补发与出站标记泄漏**：
   - P1 漏回：QQ 用户 `<QQ号>` 14:51 的提问在 `dafeiyu-qq` 重启窗口（15:08:44 起、15:08:58 连上）被 NapCat 侧丢弃，adapter 未收到，归档与逐字记忆均无记录；已按主人要求补发（临时切换 `ownerQQ` 后立即还原，正式化方案见设计稿 §4）。
   - P2 标记泄漏：`[sticker:REF]` 以字面文本外发（用户确认多次出现）已修——`parseReply` 未命中标记改为丢弃，`sendReply` / `sendPrivate` / `sendStickerReply` 三个出口统一 `stripStickerMarks` 兜底；新增 9 项单测，`dafeiyu-qq` 12 文件 **158 项全绿** + `tsc --noEmit` 通过。常驻进程**未重启**，修复下次重启生效。
   - 设计稿：[QQ 漏回补发与出站渲染设计](superpowers/specs/2026-12-02-qq-outbound-and-backfill-design.md)（P0/P1 已落地；P2 面板并行实施中；P3 outbox+inbound、P4 启动门控待确认）。
   - P1 已落地（代码 + 单测，重启后生效）：`src/backfill.ts`（`/internal/send`：多收件人、主人/白名单/已有私聊往来三重判定、幂等台账、deliveries+chats+逐字记忆、可选补记问题）、`src/missed.ts`（NapCat 日志与逐字记忆差集 → 疑似漏回；补答限量：单次 ≤5、同人 1 小时 ≤1、间隔 20s）、`src/send-cli.ts`（`npm run send`）、`src/control.ts` 三条新路由；`dafeiyu-qq` 15 文件 **177 项测试全绿** + `tsc --noEmit` 通过。
   - P2 面板已落地：`packages/dafeiyu-panel/src/routes/qq-messages.ts`（`/api/qq/{contacts,send,missed,answer-missed}`，写面走 sudo + 审计、不记正文）+ 账号页「发消息」卡（**主人默认勾选**、联系人多选/组合、手动输入）+ 会话页「漏回消息」卡；面板 **16 文件 195 项单测全绿**、`typecheck`/`typecheck:web`/`build:web` 通过。
   - P3 启动补答已落地：`dafeiyu-qq` **每次启动后只扫一次**「上次进程停止 → 本次启动」窗口（每分钟心跳定位；无心跳回看 30 分钟，最长 6 小时），每轮最多 2 条、同一人 1 小时 ≤1、间隔 20s；不做定时扫描、不做全量扫描（`DAFEIYU_QQ_AUTO_MISSED=0` 关闭）。实测重启后日志输出「启动后漏回补答：补 0 条（窗口 …）」。手动补答仍可走面板「漏回消息」按钮或 `npm run send -- --answer-missed N`。
   - 生效状态：QQ 适配器（8080/8081）与控制面板（8790）均已重启，`/internal/send`、`/internal/missed`、`/api/qq/*` 实测在线；面板重启后需用原密码重新登录。outbox 离线队列、入站缓冲重放与 launcher 启动门控（P3b/P4）未做。
9. **2026-12-05 微信「在线」误报与 QQ 重登失败排查**：
   - 现象：用户没登录微信，面板总览仍报微信在线；QQ 一键重登失败；B 站尚未测。
   - 微信根因：适配器 `online` 只按「sidecar `/health` 探针新鲜度」推算（`adapter.ts` 原 L479），而 sidecar 在微信客户端关掉后仍能读库、仍回 `ok:true / dbReady:true`；实测 `/health` 里 `guiReady:false`、`guiError:"未找到微信主窗口，请确认微信已登录并运行"`，客户端进程（`weixin.exe`）确实不在跑。=> 把「sidecar 活着」当成了「微信在线」。
   - 修法：sidecar `/health` 增 `clientAlive`（枚举 `weixin.exe` 的 Qt 主窗口，纯窗口枚举、不初始化 UIA）与 `clientError`；适配器在线 = `sidecarReachable && clientAlive && 探针未过期`，`lastOnlineAt` 只在客户端在跑时刷新，`/internal/state` 增 `clientAlive` / `sidecarError`；面板总览与登录页加「客户端 / 微信客户端」证据与原因，登录页 QQ 卡在 NapCat WebUI 连不上时直接说明「NapCat 没注入成功」；`docs/panel-guide.md` §5.6 同步。
   - 证据：`dafeiyu-wechat` **7 文件 76 项测试全绿**（状态快照新增 3 条：客户端不在 → 离线、客户端消失立即转离线、sidecar 不可达双置 false），`tsc --noEmit` 通过；面板 `typecheck` / `typecheck:web` 通过，`web` 用 `node build.mjs` 重建（`index.js` 287KB）。重启 sidecar + 适配器后实测 `/internal/state`：`online:false, clientAlive:false, sidecarReachable:true, sidecarError:"未找到微信主窗口…"`。
   - QQ：`logs/napcat.out.log` 显示 NapCat 启动的 QQ 随后 `Process exited.`，6099 不监听。复核时面板 8790、QQ 适配器 8080/8081 正常，OneBot 已指向本机，QQ 健康检查为 `online:false`。Windows 应用日志记录 `QQ.exe` 9.9.33.52230 在 `QQNT.dll+0x26b6e3a` 以 `0x80000003` 反复退出，20:41 仍复现。用户已确认官方 QQ 独立启动、登录正常，故障仅在 NapCat 启动方式下出现；蓝屏与随后出现的 PCIe 已更正告警保留为系统排查线索，未证实因果。当前没有经过验证的新安装包或可直接使用的隔离运行环境，保留现用 QQ 与登录资料。
   - 已修正一键启动在面板在线时跳过 NapCat 的分支，增设 `-Action napcat -QrOnly` 及 6099 就绪检查；面板只读轮询，不再反复换码，并过滤旧二维码。前端已重建；独立 Windows 用户与干净 Shell 对照仍在同一偏移退出。再次复现时已收集本地 QQ 转储，调用栈见 `QQNT.dll!ExportedContentMain+0xe7`，定位在客户端早期启动，尚缺私有符号以确认具体失败条件；临时转储配置与任务均已撤销。**NapCat WebUI 与 QQ 登录未恢复**；日常启动见[登录指南](mvp2-qq-napcat-guide.md#3-登录-qq)。
   - B 站：凭证有效（`bili_whoami`：爱学习のTony / uid 1728219607），今天跑 2 轮、选中 15 条，日报 `out/2026-12-05.md` 19.8KB；面板代理的 `3080 /api/bili-duty/status` 实测一致，非误报。

9. **2026-12-05 QQ 通道故障与迁移调研**：NapCat 注入启动后 QQ 必崩（0x80000003 / __fastfail，QQNT.dll+0x26b6e3a，函数引用 `'no-sandbox'`），NapCat 4.18.42 与源码重建的 4.18.33 均复现；QQ 本体单独启动正常。已重启机器排除僵尸进程，仍崩。结论：NapCat 路线的最后稳定线是 **QQ 9.9.35-52892**，**9.9.37-54395 起为五道防线封堵版**（main 弃用 / RSA 完整性 / DLL 白名单 / 运行期注入拦截 / 环境变量过滤），上游 NapCat 于 2026-11-10 停更。备选路线与工具应对见 [QQ 反第三方防护时间线与备选路线](qq-defense-timeline-and-alternatives.md)，现场取证见 [交接文档](handover-2026-12-05-qq-injection-failure.md)。**已解决（22:31）**：根因是 `D:\DaFeiYu` 被打了 Low Mandatory Level（低完整性）标签，NapCat 注入 DLL 从低完整性路径加载被 QQ 自检 `__fastfail` 拒绝；`icacls /setintegritylevel (OI)(CI)M /T` 修复目录完整性、QQ 换成 9.9.35-52892（官方包 + Tencent 签名校验）后，NapCat 4.18.42 恢复，适配器 `online=true`，实测向主人 QQ 发送成功。复盘见 [交接文档](handover-2026-12-05-qq-injection-failure.md) §8。
   - **第三方程序备份**：QQ 9.9.35 安装包、7zr、NapCat 4.18.42 Shell/源码 zip、LLBot、QQPortable、zhuziddl 插件快照统一归档在 .dsh/downloads/qq-rescue-2026-12-05/（含 SHA256SUMS.txt）。**以后动 QQ / NapCat / 这些程序前，先读该目录的 README**（版本锁 9.9.35、禁止 9.9.37+ 热更新、目录必须 Medium 完整性、重装前验 Tencent 签名）。
10. **2026-12-07 15:27 QQ 再次离线（适配器启动挂起）**：机器 13:02 开机，NapCat/QQ 正常在线并持续收消息，但 dafeiyu-qq 适配器进程在、**8080/8081 均未监听**，NapCat 每 3 秒重连被拒。根因：tsx 启动时偶发卡住（12-05 重启后也出现过一次），与 QQ/NapCat/完整性无关。处置：补齐启动阶段日志（cli.ts 四行「启动：…」），手工重启适配器恢复 online=true；dafeiyu.ps1 已加自愈（起适配器后等 60 秒，8081 未监听则自动重启一次）。排障步骤见 [NapCat 指南](mvp2-qq-napcat-guide.md)。
11. **2026-12-07 通道运维搬进面板（主人要求：不想再亲手点程序）**：面板总览页新增「通道运维」卡 + 5 条 /api/ops/* 路由（状态、重启 QQ 适配器、重启 NapCat、清除待应用热更新、修复目录完整性），写操作走 sudo 第五道闸并记审计。后端 src/routes/ops.ts（8 端口探测 / QQ 版本 / 完整性标签 / 热更新标记 / 固定命令动作，注释可注入便于测试）+ 前端 OverviewView 运维卡；`test/ops.test.ts` 12 个用例单文件跑通。面板已重启生效（网页需重新登录）。文档：docs/panel-guide.md §5.1.1。**2026-12-08 复核更正**：当时「全量 vitest 会 worker 超时假死」的说法已过时；本机全量跑完 19 文件 230 项（修复 static 缓存断言后全绿）。

12. **2026-12-08 迁移到 `C:\DaFeiYu` 后的回退修复（本轮）**：
    - **B 站日报/评论 QQ 推送静默失效**：`dafeiyu-qq/src/cli.ts` 默认路径仍写 `d:/DaFeiYu/...`，迁盘后读不到报告、不报错。改为由 `repoRoot` 派生 `out/` 与 `seen.md`；重启适配器后补推 2026-12-08 日报 **12 条 × 3 收件人**、评论 **2 条 × 3 收件人**，deliveries 均为 `accepted`。
    - **B 站 MCP 工具链断**：21:45 重建的 `.dsh/bili-duty/.venv` 装了 `mcp 2.3.0`，而 `mcp_server.py` 用 1.x 的 `mcp.server.fastmcp.FastMCP` ⇒ 每轮报 `ModuleNotFoundError`（午间值班曾用 `tmp/bili_cli.py` 兼容层绕过）。钉回 **`mcp==1.30.0`** 并补 `httpx`；`tools/list` 实测恢复 **27 个工具**，`bilibili_api` 搜索实测返回 1000 条。**收藏 0/12 失败**（缺第三方请求库）同因修复。
    - **微信通道会话隔离**：微信客户端在 session 2（RDP 桌面），sidecar 由 SYSTEM 开机任务起在 **session 0**，UIA 永远看不到窗口。`dafeiyu.ps1` 新增 `-Action wechat`、session 0 自动跳过微信；新增计划任务 **`DaFeiYu-WeChat`**（Administrator / Interactive，登录时执行 `-Action wechat`）；`deploy/windows/wechat-run.cmd` 负责写日志。实测 `/health`：`dbReady/guiReady/clientAlive/listenerRunning` 全 true，`self=骆谨旸`；适配器 `online=true`。
    - **面板运维 QQ 目录**：`routes/ops.ts` 默认 `D:\Tencent\QQNT` 改为优先 `C:\Tencent\QQNT`（保留 D: 兜底 + `DAFEIYU_QQ_INSTALL_DIR` 覆盖）。
    - **面板单测**：`static.test.ts` 的 `max-age` 断言与 `static.ts` 的 `no-store` 对齐；全量 **19 文件 230 项全绿**。QQ **190**、微信 **76**、路由 **36** 全绿。
    - **脚本**：`package-for-server.ps1` 根目录/暂存/产物改为随脚本位置与系统盘；`backup.ps1`、`install-deps.ps1` 的 `D:\Backups` 改为 `$env:SystemDrive\Backups`；4 份含中文的 `.ps1` 补 UTF-8 BOM（Windows PowerShell 5.1 否则按 ANSI 解析报错）。
    - **文档**：修复 3 份文档的 NUL / 转义吃字（`0x80000003`、`versions`、`a1515333102`、`napcat-shell`）；README / panel-guide / NapCat 指南的 `d:\`、`D:\Tencent`、9.9.33 对齐为 `C:\` / `C:\Tencent` / 9.9.35；README 路由表 L2 改为 yuyu `deepseek-v4.1-flash`。
    - **ASR 已恢复**：本地转写依赖（`.venv-asr` + faster-whisper + yt-dlp）已装；`small` 模型经 **ModelScope 镜像**补齐进 `.hf-cache`（HF 官方镜像握手超时），`WhisperModel('small')` 实测 `MODEL OK`。插件状态 `asrReady/asrModelReady=true`（`asrInstalling` 可能仍显示 true，是插件自身重试循环没退出，不影响 `asr.py` 直接读缓存）。
    - **前提**：微信通道要求「客户端已登录 + 桌面会话未锁屏」；RDP 断开请运行 `deploy/windows/keep-session.ps1`。

13. **2026-12-08 13:40 RDP 断开窗口：微信消息"收到了但没回"**：用户在断开 RDP 期间发了两条私聊，适配器日志有 `<-` 但没有任何回复/失败记录；事后查出是 sidecar 的 UIA 发送在会话切换窗口卡住，**`_gui_lock` 被永久占住**，后续发送全部排队（适配器到 8082 两条连接一直 Established）。
    - 修法：sidecar 的 6 处 GUI 临界区改为 **120s 限时抢锁**（`GuiBusy` 直接回 500，不再无限排队）+ **单次 GUI 操作超 300s 自退**（`os._exit(9)`，交给看护重启）；新增计划任务 **`DaFeiYu-WeChat-Watchdog`**（Administrator / Interactive，每 2 分钟检查 `/health`，`ok+dbReady+guiReady` 任一不满足就重启 8082/8083）。
    - 适配器补日志：`Agent 未产出回复`、`发送失败（场景）：原因`、`-> 场景: 回复前 60 字`，下次卡在哪一步可直接从 `logs/wechat.out.log` 看出来。
    - 验证：改完后重启通道，`send-private` 实测 `ok:true/delivered:true`（13.9s）；`/health` 全绿、`pending=0`。
    - **结论边界**：RDP 断开依赖 `DaFeiYu-KeepConsole` 把会话 tscon 回 console；若目标机 console 会话没有可用桌面（无显示/锁屏），UIA 仍可能失败——此时现在会**快速失败并自愈**，不会再静默卡住整条通道。

14. **2026-12-08 会话导出 + 微信表情字面标记修复**：
    - **导出**：面板「对话」页新增 `GET /api/export/conversation`（单会话）与 `GET /api/export/all`（全部，`channel=qq|wechat|both`），格式 `json|md`，内容 = 逐字 + L2 摘要 + L1 分段 + 小本本，按面板同口径 `redact`；文件名 ASCII 带通道/时间戳。前端在会话卡加格式选择 +「导出全部」，详情头加「导出此会话」。`source: routes/export.ts`；单测 `test/export.test.ts` 8 项（含脱敏、404、both、文件名）。真实数据实测：14 个会话 / 243 KB JSON，单会话 MD 46 KB。
    - **微信 `[sticker:xx]` 字面泄漏**：用户发图后回复里出现 `[sticker:羡慕]`。根因是微信侧 `src/nekowhale/kit.ts` 的 `parseReply` 仍是**旧拷贝**——未命中的 ref 直接 `continue`、不推进 `last`，标记被当正文带出（QQ 侧 2026-11-29 已修，微信漏了）。修为丢弃未命中标记 + 告警；适配器再加两道兜底：`toText` 统一剥 `[sticker:xx]`/`[表情包:xx]`（半/全角冒号），表情发送失败**不再**发 `[表情包:x]` 字面而是跳过该段。`dafeiyu-wechat` **77 项**全绿（新增 1 条残留剥除用例，改了 1 条失败降级用例）。
    - **图库不是缺文件**：`data/nekowhale/packs` 322/322 个文件、406 MB，无 0 字节；`byhash` 72 个是「用过的版本归档」。缺的是代码路径，不是素材。
    - 生效：面板与微信适配器已重启；`/api/export/*` 已注册，适配器 online/listener=true。

15. **2026-12-08 格物班不回 / 群文件归档 / 表情丢弃**：
    - **格物班不回**：根因两层。① sidecar 的 Listener 水位落在 Windows 临时目录，每次重启丢失 → 从 0 回放历史；格物班群有上千条历史，重放/补点评把实时消息永远排在后面。改为水位落 `data/wechat/listener_watermark.json`，首次启动按每个会话最新 `sort_seq` 初始化（不回放），之后持久化。**更关键的是**：`add_all` 首批 `get_sessions` 实测只拿到 9 个会话，格物班群**没挂上回调**；`_poll_once` 对没回调的会话会「直接推进水位」→ 消息永久跳过（群里一条都不进适配器）。已改为显式给**全部会话 + 格物班群 id** 挂 `_on_new_message` 回调，日志会打「已显式挂上格物班群回调」。② 面板「查漏」只 `gewu.ingest`（归档+生成点评），**从不真正发送**，所以 archive 里 178 条全有评论、群里一条看不到。`checkGewu` 现在对新增心得真正 `send`，受群限流（2 条/60s）约束，剩余留到下次查漏。
    - **群内触发**：格物班分支除 @/引用外，新增触发词（大肥鱼/肥鱼/鱼鱼//）与「格物班收到」日志；群白名单补 `45465567350@chatroom`。
    - **决定性根因（14:57/15:12 实测）**：`quote` 在 UIA 里卡死 >120s、`@`（at_member）也卡死 >90s；在「群聊测试」群里单独测同样卡死——不是群名 emoji，是当前 console/小屏会话下 UIA 菜单交互不可用。最低降级 = **纯文本点评**（不带 quote/@；点评正文本身以「某某老师，…」开头，读起来是正常评论），并在测试群用「注入心得 → 点评发进群」的完整链路验证成功。归档条目加 `sentAt`；`/internal/gewu/backfill` 保留但不自动跑（用户明确：错过的先别发）。
    - 现状：今天 12 条待补点评已发 2 条、剩 10 条；新心得会走实时发送。
    - **群文件分类归档**：sidecar `_save_group_media` 把群文件（appmsg type 6/74）与格物班图片按 `<根>/<YYYY-MM>/<类型>/<发送人>/<原名>` 存好，根目录：格物班 `data/wechat/gewu/files/`，其它群 `data/wechat/files/<群号>/`；`index.jsonl` 记 at/chat/sender/kind/title/localId/path。新增 `POST /archive-files {chat,limit}` 回扫补存（按 localId 去重、只补文件不拉图片）。已回扫格物班 152 条，存下 3 个文件（2 份家书 docx + 1 个点评 mp3）。
    - **表情丢弃**：`pick` 增加情绪近义词表（羡慕→喜欢、好奇→疑惑、期待→兴奋…）与标签/描述模糊搜索兜底；未命中才丢弃。库本身完整：`packs` 322/322、406MB、无 0 字节。
    - 测试：QQ 190、微信 77 全绿；`pick("羡慕")→喜欢/6N01_画爱心` 等实测命中。
