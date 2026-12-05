# 项目修改进化方案（2026-12-01）

- 状态：提案（Proposed）— 待裁决 AD-2 的派活归属、AD-4 的归并范围
- 依据：`data/archive/chats/qq/2026-12-01.md`（与 <主人QQ> 的整夜排障）+ 本仓代码/配置/日志实读
- 对齐：[project-checklist.md](./project-checklist.md)（R1–R7、G2–G6）、[handover-2026-11-29.md](./handover-2026-11-29.md)、[ADR-0001](./decisions/ADR-0001-reuse-dsh-bili-scroll.md)
- 责任：用户（裁决与真机验收）+ 本地检查路径（下文的 fitness function 检查命令）

> 本文所有结论都标注了证据位置。凡未读到代码的，一律写 `NEEDS CHECK`，不写推断当事实。

---

## 0. 结论先行

1. **微信「发不出去」是代码级缺陷，位置已确定**：发送链路只有「发完收尾」，没有「发前置前还原」。窗口被最小化后坐标变成负三万，UIA 找不到输入框，重试到 Node 的 60s 超时掐线。跟图像识别、跟网络都无关。
2. **B 站不是坏了，是「派活」这一段断了**：值班链（日报/评论/私信/QQ 推送）12-01 正常产出；断的是私信监听到任务执行这一段，**而这段代码不在本仓库**（在上游 `dsh-bili-scroll` 插件内），所以靠改本仓永远修不好，必须先做归属决策（见 AD-2）。
3. **真正的技术债不是某一个 bug**，而是三件事叠加：业务逻辑与桌面 UI 耦合、两个通道各自为政、没有自治执行层。这三条决定了后面所有排期，不是加班能绕过的。
4. **三条入口现在是三段互不可见的对话**：QQ 按 `selfId:userId` 存、微信按 `wechat:selfWxid:u<wxid>` 存、B 站连私信正文都没有读取工具。同一个你，在大肥鱼眼里是三个陌生人。要不要合并、合并到哪一层，见 AD-4。
5. **「缺的不是智商，是壳」这句自述基本属实，且能逐条对上代码**：读代码/写文件/跑命令的能力齐备（主人 overlay 一个工具都没 disable）；没有常驻循环（`--profile headless` 一次性子进程，120s 强杀）；没有触发入口（全仓 `setInterval` 仅 4 处且无调度器）；出口还不稳（微信通道断着）。补壳对应 AD-3 / AD-2 / P0-1，见台账 #13。但权限分级当前是 **fail-open**（overlay 生成失败即退回全工具），必须先改成失败即拒绝。（补记：该条已于 12-01 落地为 fail-closed，见 P0-5。）

---

## 1. 调研台账（证据级）

| # | 问题 | 证据 | 代码/配置位置 | 判定 |
|---|---|---|---|---|
| 1 | 微信发送失败 | 归档 02:20「窗口坐标是负三万多，重试一分多钟，Node 60 秒掐线」 | `dafeiyu-wechat/src/adapter.ts` L289–309 `doSend` 只在循环结束后调 `releaseForeground()`；`sidecar/wechat_sidecar.py` L283–320 `send_private`/`send_group` 全程无窗口还原；`prepare_window()`（L369）只有两个调用点：`src/cli.ts` L177（改窗口几何时）、`src/control.ts` L260（面板手动） | **已落地（12-01）**：`_ensure_send_visible` 在 `send_private`/`send_group`/`send_image_private` 三处统一前置 `ensure_visible()`（还原最小化 + 置前 + 最小化遮挡窗口）；`get_gui` 在「窗口隐藏导致初始化失败」时自己按类名/进程名定位隐藏窗口 → `SW_RESTORE` 还原 → 用 hwnd 重挂。真机：窗口最小化（iconic）状态下发送 `ok:true` 且窗口被自动还原；窗口完全隐藏时 `_find_wechat_main_hwnd_any` 仍能定位并还原 |
| 2 | 发送重试的副作用 | `_map_response` L265–280：`SEND_RETRY_HINT` 分支返回 `ok:true, verified:false` | 同上 | **已记录的权衡**：宁可漏确认也不重发（重发=重复消息），需在文档里固化，别被后来人「优化」掉 |
| 3 | 微信图片等于没发 | `channel.ts` L47 注释：「图片等非文本消息为空串」；`handlePrivate` 开头 `if (!text) return ignored-empty` 把纯图片消息直接丢弃 | 原缺口在 `dafeiyu-wechat/src/adapter.ts::handlePrivate`；router 侧已有 `vision` 分类（`dafeiyu-router/test/classify.test.ts` L34） | **已落地（12-01）**：sidecar 解密落盘 → `imagePath` 透传 → `handleVision` 打 router `/chat/completions`（与 QQ 同链路）。**群聊刻意不放开**（群是公共面）；取不到图 / 视觉关闭 / 请求失败一律回 `IMAGE_UNSUPPORTED_REPLY`，不假装看见 |
| 4 | 微信群完全不回 | `data/wechat/config.json` 只有 `ownerWxid`/`ownerAlias` 两个键 | `config.ts` L21–28：`groups` 默认空数组 = 不响应任何群；群策略只有 `groupTriggers` + 窗口限流 | **配置缺失，非代码缺陷**；且缺少分层判定所需字段（唤醒模式/阈值/冷却/配额/静默时段） |
| 5 | B 站私信「-509」且读不到话 | **已更正（2026-12-01 复核）**：`duty.log` 实测 **32 处** `-509`；12-01 当天 03:48:34 / 04:32:35 / 04:47:35 各一条；05:05:12 仍写「私信监听：已开（每 1 分钟查一次）」。`config.json`：`dmWatchMinutes: 1`、`dmReplyPerDay: 0`、`dmMode: "both"` | `.dsh/bili-duty/duty.log`；`mcp_server.py` 仅有 Tool 21「发私信」、Tool 22「未读数」，无读取正文 | **确认限流存在且可测**；但只能证明「本仓没有派发实现」，**不能证明上游插件有**，故「监听/回复循环在上游插件」降级为待查 |
| 6 | B 站值班链是否活着 | `state.json` `lastRunAt: 2026-12-01T04:00:21Z`；`reports/` 有 5 份 12-01 报告；`out/2026-12-01.md` 存在；`dm-quota.json` 记账 `{day: 2026-11-30, n: 4}` | `.dsh/bili-duty/` | **确认：链路健康**。「B 站坏了」是误判 |
| 7 | 通道解耦是否已做 | `channel.ts` 定义了 `InboundMessage`/`OutboundTarget`/`Channel` | 该文件只被 `dafeiyu-wechat/src/adapter.ts` 引用；`dafeiyu-qq` 零引用；`Channel` 接口只有 `send()` | **结论：解耦目前是单包内的类型桩，不是统一适配层**。checklist 里 R2 的「通道契约」只能记为「部分」 |
| 8 | 路由健壮性 | `proxy.ts` 有 429/5xx fallback 链 | `dafeiyu-router/src/proxy.ts` L85–117 无 `AbortSignal`/超时 | **确认：上游卡死会挂住整条链**（checklist R6 欠账，与 agent 的 120s 超时是两回事） |
| 9 | 有没有自治能力 | 全仓 `setInterval` 仅 4 处：健康检查、日志清理、B站报告文件轮询 | `dafeiyu-qq/src/adapter.ts` L313、`bili.ts` L240 | **确认：没有调度器/任务队列/事件触发**。定时问好、主动巡检都无处落地 |
| 10 | 记忆沉淀 | `data/memory/qq/<QQ号3>%3A<主人QQ>.summary.md` 只有「五条推荐、表情包网页、问候未定」 | — | **确认：整夜排障没进摘要**，导致「昨天说过的事今天不记得」 |
| 11 | QQ 日报重复投递（原清单遗漏，复核时新发现） | `data/archive/pushes/qq/2026-12-01.md`：00:02 那份 L1–15 与 L16–30 逐字相同；12:02 那份 L31–50 与 L51–70 逐字相同 | 写入方待查（推送任务与 `sendPrivate` 是否各写一次） | **确认重复落盘**；根因未定位 |
| 12 | QQ / 微信 / B 站私信能否进同一个对话 | 见 AD-4 | QQ key `selfId:userId`（`dafeiyu-qq/src/history.ts` L81–83）；微信 key `wechat:selfWxid:u<wxid>`（`dafeiyu-wechat/src/channel.ts` L87–91）；B 站私信正文能读（`dsh-bili-scroll/lib/dm.mjs` `fetchMsgs`，host 端纯代码读，不是 MCP 工具）；router 请求体无 session 字段（`proxy.ts` L6–11） | **现状：三通道仍完全隔离**，同一真人是三个互不可见的对话；无身份映射实现（AD-4 / P2.5 未开始） |
| 13 | QQ 上大肥鱼的电脑端权限与执行模型（用户追问「权限有多大」） | `data/qq/config.json` `ownerQQ: <主人QQ>`；`agent.ts` 起一次性子进程、120s 强杀；全仓 `setInterval` 4 处无调度器 | `data/qq/config.json` L2；`dafeiyu-qq/src/adapter.ts` L531–532（`isOwner` 分流）、L300（guest agent）；`src/agent.ts` L136–163（主人 overlay：不 disable 任何工具）、L189–206（非主人 disable 9 项）、L219–259 / L244–247（`spawn` + 超时 `kill`）；`src/cli.ts` L24–25（`DSH_HOME=d:\DaFeiYu\.dsh`）；`src/config.ts` 无 `sandbox|allow|deny|cwd` 字段（Grep 零命中） | **确认三点**：① 读/写/执行能力齐全，与「读代码、写文件、跑命令我都有」一致；②「锁在工作目录」= 锁在 DSH 沙箱（`workspace-write`，`cwd=DSH_HOME`），不是项目自设的边界；③「会话外没有心跳」= 每轮一个 headless 子进程，退出即结束。**另发现 fail-open**：overlay 生成失败 `catch → return null`，调用方就不带 `--patch` 起进程（退回 DSH 默认全工具）；`agentGuest ?? agent` 同向回落（12-01 已改为 fail-closed，见 P0-5） |
| 14 | 微信消息为什么会「静默消失」（复核待发链路时发现） | `wechatauto` `Listener._poll_once` 每轮重新发现会话，回调抛错 → `max_retries=2`（共 3 次）→ 仍失败即 `listener message dropped` 并**推进水位**，该条永久丢失；历史 `dropped` 12 条全为 `@chatroom`；日志可见 `ConnectionRefused`（Node 8083 未起就开了 listener） | `packages/dafeiyu-wechat/sidecar/wechat_sidecar.py`：`_on_new_message` 原只吞 `IngestRejected`、其余异常冒泡；`listener_start()` 原无前置探活；`_health()` 无积压指标 | **确认：丢弃根因是「推送失败 + 水位推进」的组合**。12-01 已改：失败入待发队列（落盘 `data/wechat/pending_ingest.json`）+ 后台退避重放 + 起 listener 前先探活控制口 + `/health` 暴露 `pendingCount/droppedCount/lastIngestError` |
| 15 | B 站私聊「能收能回但无记忆」（用户追问「B 站私聊也应该和 QQ 一样有记忆」） | 私信双向监听能收到主人私信并回一句（`dmTick`），但 `dmPromptFor` 只把「刚发来的一句话」塞进 prompt，每轮 spawn 一次性 dsh 子进程、跑完即结束，不带上文 | `dsh-bili-scroll/index.js`：`dmTick`/`dmPromptFor`/`runDmReply`；`lib/dm.mjs` `fetchMsgs` 能读最近 N 条历史（host 端纯代码读，非 MCP 工具） | **已落地（12-01，浅记忆）**：`dmFetch` 从 8 条扩到 30 条，`runDmReply` 把历史传给 `dmPromptFor`，新增 `buildDmHistory` 把最近对话（标注「我/主人」）拼进 prompt，回复带上下文。未做持久化摘要（对齐 QQ 的逐字+摘要留待后续）；改动在 `.dsh/profiles/web/node_modules/dsh-bili-scroll/index.js`（上游插件，`dsh plugin add` 升级会被覆盖，需重新应用或 fork） |

---

## 2. 决策框架

**目标**
- G1 微信私聊「随时能发」：窗口最小化、被遮挡、被切走后仍可发送，失败必须可见。
- G2 能力对齐：QQ 与微信共享同一套会话/触发/人设/工具语义，不再各写一遍。
- G3 派活闭环：从任意通道收到指令 → 执行 → 结果回到发起通道。
- G4 可运维：一条命令启停、一条命令自检、故障有日志可对账。
- G5 跨通道连得上：同一个你在 QQ 说过的事，在微信问得回来；但群聊不参与归并（见 AD-4）。

**非目标（本期明确不做）**
- 公网访问 / 内网穿透（须先重审设计 §11 R-1…R-8）。
- 微信群全量放开（先关或小范围试点，避免封号与噪声）。
- 多机部署、K8s、消息中间件。

**约束**
- 主力机是 Windows 桌面，微信只能用桌面自动化；用户本人不在那台电脑前，且不能要求「别锁屏」长期成立。
- 所有服务只绑 `127.0.0.1`；密钥只在 `.env` / DSH Settings。
- 上游 B 站插件是第三方 MIT 代码，锁 `2.0.2`，本仓不 fork。

---

## 3. AD-1：微信主通道与适配层

**决策问题**：微信通道继续以「桌面自动化」为主通道，还是换成协议 hook / 官方 Bot，并把通道层抽成共享契约？

**Force（≥2）**

| Force | 说明 | 依据 |
|---|---|---|
| F1 可达性 | 桌面自动化依赖「窗口可见 + 可交互」，RDP 断开/锁屏即失效；这是结构性上限 | 台账 #1 |
| F2 封号风险 | 个人号协议类方案（hook/pad）风险最高，官方通道不支持群聊 | `2026-11-30-dafeiyu-wechat-design.md` §通道选型 |
| F3 改造成本与可逆性 | 桌面方案已跑通收 + 私聊发；协议方案要重写收发与登录态 | 台账 #7 |

**备选**

| 方案 | 优点 | 缺点 | 结论 |
|---|---|---|---|
| A. 保留桌面自动化，补「发送前置前还原 + 失败可见」 | 改动最小（1 个函数级补丁），立即恢复可用 | 天花板不变：锁屏/RDP 断开仍失效 | **采纳（P0）** |
| B. 换协议 hook（wechatferry/ntchat/padlocal） | 无窗口依赖，可上服务器 | 封号风险、版本跟随、群聊能力不稳 | 拒绝（本期），列为「若封号风险可接受」的例外 |
| C. 官方 iLink / 企业微信 + 微信客服 | 合规、稳定 | 个人号私聊与群聊覆盖不足，用户要的是「小号像 QQ 一样」 | 拒绝（本期） |
| D. 什么都不做，只写文档 | 零成本 | 用户第一优先级就是「私聊先修好」 | 拒绝 |

**决策**：**A 为主，B 作为隔离备选**。同时把 `channel.ts` 从 `dafeiyu-wechat` 包内提升为共享契约（`packages/dafeiyu-core` 或等价位置），`Channel` 接口补 `connect / onMessage / health() / send()` 四件事，QQ 侧接入同一契约。

**后果**
- 正面：P0 当天可恢复私聊；以后换通道只改适配器，不动业务。
- 负面：桌面方案的天花板被显式承认；共享契约会让 QQ 侧产生一次小重构（`adapter.ts` 事件结构映射）。

**可逆性**
- 成本：回退 AD-1 的 P0 补丁 = 删一个函数调用，分钟级；回退「共享契约」= 恢复包内私有类型，半天级。
- 重议触发：出现一次真实封号/风控，或连续 7 天发送成功率 < 95%，或用户要求「关机也能回消息」→ 立即重议 B/C。

**责任**：用户裁决通道方向；本地检查路径 = `npm -w dafeiyu-wechat run test` + 最小化窗口手测。

---

## 4. AD-2：B 站私信派活的归属

**决策问题**：私信「收指令 → 执行 → 回传」这一段，由本仓接管，还是继续依赖上游插件并推动其改造？

**Force**

| Force | 说明 | 依据 |
|---|---|---|
| F1 可控性 | 上游插件在本仓之外，出问题只能等版本；而这是用户高频入口 | 台账 #5 |
| F2 限流现实 | 1 分钟轮询必然撞 `-509`；拉长间隔 + 退避是唯一低风险解 | 台账 #5 |
| F3 现有资产 | 上游已提供登录态、发送、评论、日报；重写等于丢掉这些 | ADR-0001 |

**备选**

| 方案 | 优点 | 缺点 | 结论 |
|---|---|---|---|
| A. 本仓新建 `dafeiyu-bili` 桥：只接管「未读私信轮询 + 意图识别 + 任务派发 + 回传」，发信仍调上游 | 可控、可测、可限流 | 多一个进程；需处理登录态复用 | **采纳** |
| B. 推动上游加「任务回调」 | 改动集中 | 上游节奏不可控，本期不可依赖 | 备选 |
| C. 维持现状，只把间隔从 1min 拉到 10min | 一行配置 | 仍然只聊天不干活，用户问题没解决 | 仅作过渡 |

**决策**：**A**。轮询改为「5–10 分钟 + 指数退避 + 命中 `-509` 立即退避 15 分钟」；新增任务表（文件即库，原子写），状态 `received → planned → running → done/failed`；结果按 `originChannel` 回传给发起者（B 站私信 / QQ / 微信）。

**后果**
- 正面：私信变成真正的入口；限流与去重有地方记账（现有 `dm-seen/dm-quota/dm-lock` 可复用为证据源）。
- 负面：多一个常驻进程与一份状态文件；需要处理「上游登录态过期」的告警路径。

**可逆性**
- 成本：停掉桥进程即回到现状（上游继续按自己的节奏跑），1 小时级。
- 重议触发：上游发布带任务回调的版本，或 B 站对私信接口进一步收紧。

**责任**：用户裁决是否值得多一个进程；本地检查路径 = 私信发一句指令，10 分钟内收到结果回传并留归档。

---

## 5. AD-3：自治执行层

**决策问题**：现在是否引入调度器/任务队列？

**决策**：**不引入通用调度器**，只引入一张「任务表 + 一个 30 秒 tick 的调度循环」，跑在已有的 Node 进程里；任务类型先只支持三类（定时问候、B 站巡检、用户指令）。

**理由（Force）**：当前需求只有「定时」和「收到指令就干」两种；引 Celery/Redis/消息中间件是为不存在的规模付费（微服务溢价）。等出现「多机、多租户、长任务」再拆。

**后果**：正面是零新依赖；负面是单进程内调度，进程挂=任务停（可接受，因为已经有开机自启与健康检查可依赖）。

**可逆性**：成本低（任务表格式稳定，换执行器不用改数据）。重议触发：任务数 > 200/天或需要跨机执行。

---

## 6. AD-4：跨通道「同一个对话」

**决策问题**：QQ、微信、B 站私信这三条入口，要不要合并成一段对话？合并到哪一层？

**Force**

| Force | 说明 | 依据 |
|---|---|---|
| F1 用户预期 | 你把三条通道当成「同一个人在不同窗口说话」，期望上下文接得上（记忆、偏好、正在办的事） | 台账 #12 |
| F2 语义不同 | 私聊是 1:1，群聊是 1:N。合并后群里的噪声会污染私聊上下文，且回复可能发错通道 | 台账 #4 |
| F3 成本 | 合并原文会让每轮 token 线性上升；只共享摘要则几乎不增 | 台账 #9 |
| F4 B 站缺读取 | B 站当前只有「发私信 / 数未读」，没有读正文的入口，进不了对话 | 台账 #5 |

**备选**

| 方案 | 优点 | 缺点 | 结论 |
|---|---|---|---|
| A. 单一大对话（三通道原文进同一 thread） | 字面意义上的「一段对话」 | 群聊污染、token 爆炸、回错通道 | 拒绝 |
| B. 身份归并 + 每通道独立 thread + 共享长期记忆 | 短期上下文按通道隔离，人设/事实/任务按 `personId` 共享 | 需新增身份映射，记忆读取路径改造 | **采纳（收敛形态按 C 落地）** |
| C. 仅 owner 私聊三通道归并成一条，群聊独立 | 最贴近「和大肥鱼聊天」的体感，风险面最小 | 仍需 B 站桥；单 thread 仍会涨 token | 采纳为 B 的落地边界 |
| D. 维持隔离，只在 prompt 里加一句「用户也可能在别的通道说过」 | 零改动 | 解决不了「接不上」 | 仅作过渡 |

**决策**：**B 为架构方向，按 C 收敛落地**——owner 的 QQ 私聊、微信私聊、B 站私信归并到同一 `personId` 的长期记忆层；短期逐字上下文仍按通道各自独立；群聊永不参与归并。

**落地要点**
1. 新增身份映射 `data/memory/identity.json`：`{ "owner": { "qq": [...], "wechat": [...], "bili": [...] } }`。只登记你显式确认的账号，默认不自动猜绑。
2. 读上下文时：短期取 `history(channelKey)`，长期取 `memory(personId)`；写回时原文进通道 key、摘要进 `personId`。
3. 注入顺序不变（人设 → 长期记忆 → 通道历史 → 本轮），只把长期记忆的来源从通道 key 换成 `personId`。
4. B 站必须先有 AD-2 的桥（能读私信正文），否则它只是出口、不是入口。
5. 群聊键（`g<groupId>`）不进映射表，天然隔离。

**后果**
- 正面：微信问「昨天 B 站推了啥」能答；QQ 里说过的偏好微信也生效；换通道不丢人设记忆。
- 负面：多一层身份解析；`personId` 摘要写坏会同时影响三条通道（需备份）；串台（把他人当 owner）会放大。

**可逆性**
- 成本：映射表是纯数据，删文件即回到隔离，分钟级。
- 重议触发：出现一次真实串台（把别人的话当你的），立即关闭归并。

**责任**：你必须显式确认哪些账号属于自己；本地检查 = QQ 说一条偏好 → 微信问「我刚说过啥」能复述。

---

## 7. System map（现状）

```
QQ 客户端 ⇄ NapCat(注入 QQ.exe) :6099
                 │ 反向 WS
                 ▼
        dafeiyu-qq :8080 ────控制口 :8081────► 面板 dafeiyu-panel :8790
             │                                        │ 只读代理
             ▼                                        ▼
        dafeiyu-router :8787 ──► 上游模型          DSH Web :3080 ──► bili-duty 插件
             ▲                                        │
             │                                        └─► .dsh/bili-duty/{out,reports,digest}
        微信 :8083 适配器 ──► sidecar :8082（Python，UIA+DB）
                                  │ 读：解密本地库
                                  └ 写：控件树点击 / 坐标+OCR
```

- 信任边界：所有端口仅 `127.0.0.1`；面板五道闸（Host / Sec-Fetch-Site / Origin / 身份 / sudo 票）；密钥不入库。
- 失败域：
  - 桌面域（微信 sidecar）——锁屏/RDP 断开/窗口被最小化 → 只影响「发」。
  - 上游插件域（bili-duty）——登录态过期、限流 → 影响「派活」，不影响「日报」。
  - 路由域——上游 429/5xx 有 fallback，但**无超时** → 单点挂起可拖死整条链。
- 责任：QQ/微信/router 由本仓维护；bili-duty 由上游维护、本仓只做桥接与配置。

---

## 8. Bounded-context map

| 上下文 | 责任/检查路径 | 模型/语言 | 上游 | 下游 | 关系 |
|---|---|---|---|---|---|
| 通道接入（QQ / 微信） | 本仓 `dafeiyu-qq`、`dafeiyu-wechat` | OneBot 事件 / 微信中文类型标签 | 平台原始协议 | 会话编排 | 对平台是 **conformist**（跟着平台字段走） |
| 会话契约 | `channel.ts`（待提升为共享包） | `InboundMessage` / `OutboundTarget` | 通道接入 | 会话编排、面板 | **shared kernel**，正在成为 anti-corruption layer |
| 会话编排与人格 | `dafeiyu-qq/src/agent.ts`、`dafeiyu-wechat/src/agent.ts` | 纯文本 + 工具调用 | 会话契约、记忆 | 路由、归档 | **customer/supplier**（编排消费记忆与路由） |
| 记忆与归档 | `data/memory`、`data/archive` | 文件即库、摘要 + 原文 | 编排 | 面板只读 | **separate ways**（写入方唯一）；AD-4 后摘要层按 `personId` 归并，原文层仍按通道隔离 |
| 模型路由 | `dafeiyu-router` | OpenAI 兼容 chat-completions | 编排 | 上游模型 | **anti-corruption layer**（把多供应商差异吃掉） |
| B 站能力 | 上游插件 + `.dsh/bili-duty` | 插件自有 | B 站 API | 编排、面板 | 目前 **conformist**（跟着插件文件与 HTTP API 走）；AD-2 后转为 **customer/supplier** |
| 运维观测 | `dafeiyu-panel` | 只读 HTTP | 各上下文 | 用户 | 只读消费者，无写权（除审批类动作） |

翻译面（必须显式）：`channel.ts` 把微信中文类型标签译成 `rawType`；`router` 把不同供应商的响应译成统一 chat-completions；B 站插件把「报告文件」译成 QQ/微信可发的文本。

---

## 9. Fitness functions

| # | 属性 | 指标 | 阈值 | 测量来源 | 节奏 | 失败响应 | 本地检查 |
|---|---|---|---|---|---|---|---|
| FF1 | 发送不依赖窗口状态 | 「窗口最小化时发送成功率」 | 100%（连续 20 条） | sidecar 返回 `ok` + 发送日志 | 每次改发送路径 | 阻断发版 | 手动最小化微信，连发 20 条 |
| FF2 | 通道契约统一 | 引用共享契约的通道包数量 | 2/2（QQ + 微信） | `tsc --noEmit` | 每次合并 | 阻断合并 | `npm -w dafeiyu-qq exec tsc --noEmit` |
| FF3 | 不静默丢消息 | 「收到条数 − 已归档条数」 | 0 条无记录丢弃 | `data/archive/chats/*` 与运行日志对账 | 每日 | 告警并补写 | 按日对账脚本/面板 |
| FF4 | 群插话可解释 | 每条群回复都有「触发层 + 分数」trace | 100% | 群回复日志 | 每次改判定 | 关闭该群策略 | 单测 + 群日志抽查 |
| FF5 | 派活闭环 | 「收到指令 → 回传结果」完成率 | ≥95%，且 ≤10 分钟 | 任务表状态机 | 每日 | 降级人工 + 告警 | 私信/QQ 各发一条指令实测 |
| FF6 | 通道可替换 | 换通道需改的业务文件数 | ≤1 | 代码审查 / `grep import` | 每次新增通道 | 拒绝合并 | 审查依赖方向 |
| FF7 | 路由不挂起 | 上游无响应时的请求返回耗时 | <30s | router 日志 | 每次改路由 | 阻断 | 用一个黑洞端点打测试 |
| FF8 | 配置即事实 | 群白名单/触发词与面板显示一致 | 100% | `data/wechat/config.json` vs 面板 | 每次改配置 | 回滚配置 | 面板改一次，重启后复查 |
| FF9 | 跨通道记忆可命中 | 「通道 A 说过的事实，通道 B 能复述」 | 100%（owner 私聊三通道各测一次） | 手工对账 + 摘要文件 | 每次改记忆键 | 关闭归并（删 `identity.json`） | QQ 说偏好 → 微信问「我刚说过啥」 |
| FF10 | 权限不越界 | 「非主人身份下 pwsh/bash/fs 可调用次数」 | 0（且 fail-open 计为未通过） | 生成出的 overlay 实际内容 + headless 侧工具清单 | 每次改 overlay 或身份判定 | 阻断合并；fail-open 按 P0 处理 | 用非 owner 号探测工具；或直接核对 `$DSH_HOME/qq-agent/headless-overlay-restricted.yml` 含 9 条 `disabled: true` |

---

## 10. Risk register

| 风险 | 可能性 | 影响 | 缓解 | 记录 |
|---|---|---|---|---|
| 微信个人号自动化被风控/封号 | 中 | 高（通道全断） | 控频、只回白名单、避免群发；备选方案 B 保持隔离设计 | 需用户书面确认接受 |
| 桌面自动化在锁屏/RDP 断开时失效 | 高 | 高 | 承认天花板；关键动作失败要告警而不是静默重试 | FF1 |
| 聊天内容明文入库/归档泄露 | 中 | 高 | 归档脱敏、账号隔离、只在 `data/` 下、不入库 | handover 已列 |
| 上游 B 站插件版本漂移 / 供应链 | 中 | 中 | 锁 `2.0.2`；桥接只依赖 HTTP API + 报告文件 | ADR-0001 |
| 双通道重复回复（同一人被 QQ 和微信各回一次） | 中 | 中 | 会话键含 channel；派活结果只回 `originChannel` | AD-2 |
| 发送重试造成重复消息 | 中 | 中 | 保留「已操作未确认算成功」的语义，禁止改成重试 | 台账 #2 |
| 路由无超时导致整链挂起 | 高 | 中 | P1 补 `AbortSignal` + 分级超时 | FF7 |
| 记忆摘要缺失导致重复劳动 | 高 | 低 | 每次排障后强制写摘要条目 | 台账 #10 |
| 跨通道归并导致串台（把他人当 owner） | 中 | 高 | `identity.json` 只登记显式确认的账号；群聊键不进映射 | AD-4 |
| 归并后每轮 token 上升 | 高 | 低 | 只共享长期摘要，不共享各通道原文 | AD-4 |
| QQ 日报重复投递 | 中 | 中 | 定位写入方；推送去重键按 `date + window` | 台账 #11 |
| 权限分级 fail-open（overlay 生成失败 → 退回全工具） | 中 | ~~高~~ → 已缓解 | 已改 fail-closed：overlay 写失败即抛错、受限身份不认 env overlay、`agentGuest` 为 null 不回落 `agent`（QQ/微信两侧同日落地） | 台账 #13 / FF10 |

---

## 11. Decision table

| 决策点 | 默认 | 已拒绝的备选 | 例外条件 |
|---|---|---|---|
| 微信主通道 | 桌面自动化 + 发送前置前还原 | 协议 hook、官方 iLink | 真实封号，或用户要求「关机也能回」 |
| 群聊策略 | 白名单为空 = 全关 | 全量放开 | 用户指定 1–2 个试点群，且接受噪声 |
| B 站私信派活 | 本仓新建桥接管轮询与派发 | 等上游改造 | 上游发布任务回调版本 |
| 自治执行 | 进程内 tick + 文件任务表 | 引入外部队列/调度器 | 任务量 >200/天或跨机 |
| 部署 | 先修通道再上服务器 | 先买服务器 | 通道切到非桌面方案之后 |
| 公网访问 | 不做 | 内网穿透 | 先重审设计 §11 R-1…R-8 |
| 跨通道对话 | 身份归并 + 通道内隔离 + 共享长期摘要（群聊不归并） | 单一大对话、维持隔离 | 出现串台实例即删 `identity.json` 回退 |
| agent 权限边界 | 双 overlay（主人全工具 / 非主人 disable 9 项）+ **失败即拒绝** | 所有人同一套全工具、失败静默回落全权 | 需要给第三方开写权限时另立 AD，不在此处放宽 |

---

## 12. 执行顺序

### P0 止血（只做减法，先把私聊修好）

| 项 | 动作 | 验收 | 状态 |
|---|---|---|---|
| P0-1 | 在 sidecar 发送入口统一补「还原最小化窗口 + 置前」（`send_private`/`send_group`/`send_image_private` 三处共用同一前置），Node 侧不改业务语义 | 最小化状态下连发 20 条私聊全成功（FF1） | 已落地（12-01）：三处发送入口统一 `_ensure_send_visible`（`ensure_visible()` 还原最小化 + 置前 + 最小化遮挡）；`get_gui` 增加「窗口隐藏时按类名/进程名定位 → `SW_RESTORE` → 用 hwnd 重挂」兜底。真机：窗口最小化（iconic）状态发送 `ok:true` 且窗口自动还原；窗口完全隐藏时 `_find_wechat_main_hwnd_any` 仍能定位并还原。`npm test` 58 通过、`typecheck` 通过、`py_compile` 通过 |
| P0-2 | 群白名单：要么写入试点群 id，要么在面板显式标注「群聊未启用」，避免被当成故障 | 面板显示与实际一致（FF8） | 未开始 |
| P0-3 | 消息丢弃可观测：ingest 失败/超时写一条带 messageId 的日志，不再静默 | 对账差额 = 0（FF3） | 已落地（12-01）：失败消息进待发队列并落盘 `data/wechat/pending_ingest.json`，后台退避重放（绝不推进水位丢弃）；`listener_start()` 起之前先探活控制口；`/health` 暴露 `pendingCount/droppedCount/lastIngestError`，面板 `WeChatConnection` 加「待发消息 / 已丢弃」两张卡。队列语义用假 `_post_ingest`（2 次拒连 + 第 3 次成功）验证：调用 3 次、内存队列清空、落盘文件为 `[]`；真机 `/health` 实测 `pendingCount:0, droppedCount:0` |
| P0-4 | 记忆摘要补写 12-01 整夜排障结论 | 摘要含微信/B站各一条可检索结论 | 未开始 |
| P0-5 | 权限分级改「失败即拒绝」：overlay 生成失败不得无 `--patch` 起进程；`agentGuest` 为 null 时不得回落 `agent` | 非 owner 身份拿不到 pwsh/fs（FF10） | 已落地（QQ 132 测试、微信 51 测试 + 两侧 typecheck 全绿）：两个 overlay 函数改抛错、构造 fail-closed 且受限身份不认 env overlay、`adapter` 去掉 `?? agent`（QQ 单轮转发兜底 / 微信直接 failed）、微信补 `test/agent.test.ts` 锁边界 |

> 说明：P0-1 属于 checklist 里 R2 的「实测通过」之后的回归项，**不能记为已验收**，必须真机最小化复测。
>
> 主人权限两侧一致性（12-01 复核）：`D:\DaFeiYu\.dsh\wechat-agent\headless-overlay.yml` 与 `.dsh\qq-agent\headless-overlay.yml` 逐字相同；两份受限 overlay 用 `Compare-Object` 比对零差异。即「微信主人 = QQ 主人」在工具权限层已等价。原先唯一的能力差异——QQ 有 `handleVision` 看图分支、微信没有图片入口（台账 #3）——已于 12-01 补齐（见 P1），两侧在「私聊发图 → 看图 → 回话」这一条上也等价了。

### P1 解耦落地

- 把 `channel.ts` 提升为共享契约包；`Channel` 增 `connect/onMessage/health`；QQ 侧接入（FF2）。
- 微信图片入口：把 `image` 类型带进 `InboundMessage`，走 router 的 `vision` 分类（台账 #3）。**已落地（12-01）**：
  - sidecar `_attach_image_path()`：`type == 图片` 时用 `wechatauto.media.MediaDownloader.download_image(tier="best")` 把原图（`_h.dat` > 压缩版 > 缩略图）解密落盘到 `data/wechat/images/`，绝对路径挂到 payload `imagePath`；初始化失败永久降级、解密失败只记日志，绝不连累消息送达。**群聊（`@chatroom`）直接跳过**，私聊与群聊的消息语义都不变。
  - Node 侧 `types.ts` / `control.ts` 白名单放行 `imagePath`；`parse.ts::isImageType`（`图片` 命中，`动画表情` 不命中）；`adapter.ts::handlePrivate` 不再把纯图片当空消息丢弃，改走 `handleVision()`（system = 人设 + 语气片段 + 长期记忆 + `VISION_GUIDANCE`，user content = 文本 + 最多 3 张 `image_url`，`model: "dafeiyu"`、`stream: false`）。
  - 开关 `DAFEIYU_WECHAT_VISION`（默认开，`0/false/no/off` 关，与 `DAFEIYU_QQ_VISION` 同语义）。
  - 验收证据：微信包 `npm test` 58 passed（adapter 28 含看图 4 例、parse 19 含 `isImageType` 3 例）、`npm run typecheck` 通过、sidecar `py_compile` 通过；**真机**：`download_image` 把库内既有图片解出 `data/wechat/images/wxid_…_12_h.png`（50786 B），再以真实入站形状 POST `/internal/ingest` → 回复 `action: replied`（模型确实读到了图，不是兜底），日志留 `<- 私聊 …（主人）: [图片]`，`pendingIngest/droppedIngest` 保持 0。
- router 补超时与分级降级（FF7，checklist「路由超时和网络故障转移」）。
- 面板：把「微信通道状态 / 群策略 / 发送失败原因」并入只读视图。

### P2 B 站派活归属（需先裁决 AD-2）

- 新建桥进程：轮询 5–10 分钟 + 命中 `-509` 退避 15 分钟；复用 `dm-seen/dm-quota/dm-lock`。
- 任务表 + 状态机 + 结果按 `originChannel` 回传（FF5）。
- 私信回复改走「任务确认 → 执行 → 结果」三段，不再自由聊天。

### P2.5 跨通道统一对话（AD-4，依赖 P2 的私信读取）

- 建 `data/memory/identity.json`，登记 owner 的 QQ / 微信 / B 站账号；群聊键不进表。
- 记忆写入拆两层：原文进通道 key，摘要进 `personId`；读取时长期记忆改按 `personId` 取。
- 验收 FF9：QQ 说一条偏好 → 微信问「我刚说过啥」能复述；群聊上下文不受影响。
- 前置：B 站若不先有 AD-2 的桥，只能做「QQ ↔ 微信」两通道，B 站暂不参与。

### P3 常驻与自治

- 进程内 tick（30s）+ 任务表；定时问候、B 站巡检落地（AD-3）。
- G2 开机自启真机重启实测；G6 维护者 runbook 补产（当前 ❌）。
- 服务器选型：通道切到非桌面方案后，2C4G Linux 起步；在此之前上服务器不解决任何问题。

---

## 13. Follow-up（≤2）

1. **`dependency-resilience`**：router 的超时/退避/熔断策略需要单独定阈值，本文只定了「必须有超时」。
2. **`production-readiness-review`**：G2/G3/G4/G5/G6 的验收口径与 runbook 缺失，属于上线闸门问题，不在本文范围。

---

## 附：与 checklist 的状态对齐（避免把「写了代码」当「验收过」）

| checklist 项 | 本文对应 | 真实状态 |
|---|---|---|
| R2 微信私聊 | P0-1 | **代码已落地；12-01 14:54 真机闭环实测通过**（主人私聊 → Agent 回复 → 记忆 jsonl 落库），但最小化窗口场景仍未覆盖（P0-1 未做） |
| R2 微信群聊 A3–A5 | P0-2、P1 | 按用户指令暂停；白名单为空 |
| R2 通道契约 | P1 | 类型桩已有，未跨包复用 |
| R3 双端投递回执 | P2 | 未开始 |
| R5 服务器常驻 | P3 | 未开始 |
| R6 路由故障转移 | P1 | 有状态码 fallback，无超时 |
| G2 开机自启 | P3 | 未做整机重启实测 |
| G6 维护者 runbook | P3 | ❌ 未产出 |