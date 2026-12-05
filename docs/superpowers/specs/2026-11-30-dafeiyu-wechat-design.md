# 大肥鱼微信个人号通道设计与风险评估

- 日期：2026-11-30
- 状态：设计草案，与 [实施计划](../plans/2026-11-30-dafeiyu-wechat-channel.md) 配套。
- 参考开源项：`https://github.com/Banan1cee/whale_girl`（AGPL-3.0-only，**只借鉴架构思路与交互设计，不复制其代码**）。
- 责任：项目用户确认范围与风险接受；实施方执行本地测试、实机验证并留痕。不自动提交、不发布。

## 1. 决策摘要

**决策问题：如何把大肥鱼接入微信个人号，同时必须覆盖私聊与群聊、区分主人与非主人的工具权限、并为后续「特定群聊特殊功能」和「控制面板」留出扩展点？**

采用 **UIA 自动化 + 本地库解密读取** 的双引擎方案：

- **读消息**：解密微信 4.x 本地 SQLCipher 数据库（`WeChatDB`），不注入、不 Hook。
- **发消息**：UIA 优先（写 Qt accessibility 标志位后走控件树），失败降级到「坐标准确点击 + OCR 校验」（`WeChatGUI`）。
- **决策**：全部放在 Node 侧（`packages/dafeiyu-wechat`），Python 只做「读库 + 点窗口」的执行器。

| 约束与驱动力 | 理由 |
| --- | --- |
| 必须覆盖群聊 | 官方 Bot 通道不支持群，是硬性排除项（见 §3） |
| 必须能区分主人/非主人 | 沿用 QQ 侧 `QqAgent` 双实例 + 两套 overlay 的既定模式 |
| 后续要按群二次开发 | 必须有「群级插件注册表」，不能把逻辑写死在 adapter 里 |
| 要为控制面板留接口 | 控制口沿用 `/internal/*` + `X-Control-Token` 惯例；面板侧新增 `routes/wechat.ts` 同构代理（见 §14） |
| 不能引入封号级别的技术手段 | 不 Hook、不注入 DLL、不模拟协议，只做 UI 自动化 |
| 可逆 | `DAFEIYU_WECHAT=0` 一行关停；sidecar 独立进程 |

### 1.1 方案比较

| 方案 | 群聊 | 稳定性 | 封号风险 | 结论 |
| --- | --- | --- | --- | --- |
| 腾讯 iLink（ClawBot Bot API） | **不支持**（Bot 号无法入群） | 高（官方） | 无 | **排除**：与「必须覆盖群聊」冲突 |
| 协议逆向（模拟客户端协议） | 支持 | 低（随版本失效） | **高** | 排除：风控明确打击 |
| Hook / DLL 注入 | 支持 | 中 | 高 | 排除：用户已选「UIA 自动化，Hook 留接口」 |
| 经典 `wxauto`（3.x 控件方案） | 支持 | 已停更，4.x 无控件 | 中 | 排除：不可用 |
| **UIA 自动化 + 本地库解密** | **支持** | 中（窗口依赖，可自愈） | 低（等同人工操作） | **采用** |
| 仅读库 + 手动发 | 支持 | 中 | 低 | 排除：无法自动回复 |

### 1.2 正面/负面后果与可逆性

- **正面**：不触碰协议与内存 Hook，行为特征接近真人操作；读写分工清晰，读路径完全不打扰 UI；决策全在 Node，易于测试与替换。
- **负面**：发送依赖微信窗口处于可交互状态（前台/宽布局）；微信版本升级可能导致 gate 偏移或控件树变化；DB 解密依赖本机密钥，仅本机可用。
- **可逆性**：`DAFEIYU_WECHAT=0` 关闭通道；停 sidecar 即回到「纯手动微信」；已保存的水位与配置保留，不回滚删除。
- **重审触发**：微信升级后 UIA 连续 3 次发不出去且 OCR 降级失败；或腾讯官方开放群聊 Bot 能力。

## 2. 已核实的实机事实

| 项 | 实测结果 | 采集方式 |
| --- | --- | --- |
| 机器人登录号 | `wxid_bot0001`（昵称 谨旸） | `WeChatDB().get_self_info()` |
| 主人微信号 | `abcd10001` → 解析为 `wxid_owner0001`（备注「主」） | `WeChatDB().search_contact()` |
| 数据目录 | `E:\xwechat_files\wxid_bot0001_e8c9` | `db.list_accounts()` |
| 群 ID 形态 | `12345678901@chatroom` | `get_sessions()` |
| 群消息正文 | 带 `wxid_xxx:\n` 前缀（发送者 wxid 也在 `sender_username` 单列） | `get_messages()` |
| 发送可用性 | filehelper 收到测试消息，DB 复核一致 | 实跑 |
| 主窗口 | 标题「微信」，`Qt51514QWindowIcon` 空壳，需热激活 | `wechatauto.accessibility` + 实跑 |
| 发送耗时 | 固定宽布局后约 16s（含 OCR 校验） | 实跑 `quick_send` |
| 库内消息类型 | 中文标签（`文本`/`图片`/…） | `db._msg_type_name` |

> 结论：读路径已确认稳定可用；写路径可用但**有时延**（10–20s 级），因此适配器必须做「发送中」状态与超时兜底，不能把发送当同步瞬时操作。

## 3. iLink（腾讯官方 ClawBot）排除依据

iLink 是腾讯 2026-03 起提供的官方 Bot 接入（`ilinkai.weixin.qq.com`，npm `@tencent-weixin/openclaw-weixin`，扫码换 `bot_token` + 长轮询 `getupdates`）。逐条对照需求：

| 需求 | iLink 能力 | 是否满足 |
| --- | --- | --- |
| 私聊 | 支持 | 是 |
| **群聊** | **官方明确不支持**：Bot 账号不能加入微信群，出站无群分支 | **否** |
| 抢红包 | 无 | 否（本期也不做） |
| 主人/非主人区分 | 可自建 | 是 |
| 一号多实例 | 一号仅能绑一个 Bot 实例 | 受限 |

**决定性依据：群聊不支持。** 因此本通道不走 iLink。保留的启发：扫码授权 + token 的生命周期管理思路，可用于未来「官方通道」分支（对应清单 MVP5），但不属本期。

## 4. 系统与责任边界

```text
微信客户端 (4.x)
  ├─ 本地 SQLCipher 库  ──(解密读)──> Python sidecar ──(HTTP POST /internal/ingest)──> Node 适配器
  └─ Qt 窗口 (UIA/OCR) <──(点击键入)── Python sidecar <──(HTTP POST /send)──────────┘
                                                              │
                                                              ├─> 群级插件注册表 (W4)
                                                              └─> 控制口 /internal/* (W3) -> 未来面板

Node 适配器 ──(DSH ask)──> 主人实例 (完整工具) / 访客实例 (禁用危险工具)
```

| 上下文 | 责任与检查路径 | 数据模型 | 相邻关系 |
| --- | --- | --- | --- |
| Python sidecar | `packages/dafeiyu-wechat/sidecar/wechat_sidecar.py` | 会话、消息、发送结果 | 只做 IO；不含业务判断 |
| Node 适配器 | `packages/dafeiyu-wechat/src/adapter.ts` | 统一入站消息、发送目标 | 上游防腐层；下游 Agent / 插件 / 控制口 |
| 统一通道契约 | `src/channel.ts` | `InboundMessage`/`OutboundTarget`/`Channel` | R2 欠账补齐；QQ 与微信共用语义 |
| Agent | `src/agent.ts` | 轮次、权限级别 | 复用 DSH overlay 机制 |
| 群级插件 | `src/plugins.ts` | 插件 id / 群列表 / 开关 | 只在适配器内被调用，不新增进程 |
| 控制口 | `src/control.ts` | health/state/config | 只读为主，写面仅白名单 patch |

**不新增独立网络服务**：sidecar 仅作为「执行器」存在于本机回环，无外网暴露。

## 5. 读写分工细则

### 5.1 读（DB）

- 使用 `wechatauto.db.Listener` 轮询 `get_new_messages`，水位落 `data/wechat/listener_watermark.json`。
- 每会话一条串行工作线程（库内已实现），天然满足「同会话保序、跨会话并行」。
- 回调成功才推进水位（库内已实现），sidecar 侧的回调 = POST 到 Node 并等 2xx。
- 消息归一化：优先 `sender_username`；`content` 剥 `^\S+:\n`；保留 `type`（中文标签）与 `sort_seq`。

### 5.2 写（UIA/OCR）

- 发送前 `/window/prepare`：`ensure_visible` + 固定宽布局（1180x980）+ gate 自愈。
- 私聊：`WeChatGUI.send_msg(text, who=<备注或昵称>)`。
- 群聊：先 `open_chat(<群名>)`，再 `at_member(<昵称>, text)` 或 `send_msg(text)`。
- **发送是慢操作**：适配器侧设 60s 硬超时；超时后不重投（避免重复消息），只记录失败并把「未确认」状态回给 Agent。
- `verify` 语义：库内确认「已写入库」即视为已提交；DB 回读超时（默认 8s）放大到 25s，避免误报。

## 6. 权限模型

| 场景 | Agent 实例 | 工具面 |
| --- | --- | --- |
| 主人私聊（`sender === ownerWxid`） | `restricted: false` | 完整（含 shell、文件、子代理、工作流…） |
| 非主人私聊 | `restricted: true` | 禁用 `tool-pwsh`/`tool-bash`/`tool-fs`/`tool-subagent`/`tool-subagent-fork`/`tool-agent-team`/`tool-workflow`/`tool-plugin-manager`/`tool-skill` |
| 任意群聊（含主人 @） | `restricted: true` | 同访客：**群是公共面，不给完整权限** |

群聊闸门顺序：`白名单命中` → `@我 || 前缀触发` → `剥前缀` → `限流` → `处理`。

限流：60s 窗口内最多 2 条；按群独立计数；被限流时静默丢弃并留日志（不回复「别刷了」，避免自激）。

## 7. 风险清单与对策

### 7.1 账号与合规风险

| 风险 | 等级 | 说明 | 对策 |
| --- | --- | --- | --- |
| 微信判定异常自动化 | 中 | 高频、机械间隔、异常点击轨迹易被识别 | 读写解耦、限流、随机化发送间隔、不在夜间高频响应；只做「人能做到」的操作 |
| 版本升级导致 UIA 失效 | 高 | gate 偏移、控件树变化 | gate 写入前回读校验，失败即还原并降级 OCR；OCR 也失败则停发并上报 `state` |
| 本地库解密失效 | 中 | 密钥轮换 / 加密格式变更 | 读路径失败时通道降级为「只能发不能读」，明确上报，不静默假死 |
| 隐私面扩大 | 中 | 本地库含全量聊天记录 | sidecar 只按需读指定会话；不落盘全量；水位文件只存 `sort_seq` |

### 7.2 工程风险

| 风险 | 等级 | 说明 | 对策 |
| --- | --- | --- | --- |
| 发送慢导致消息积压 | 高 | 单条 10–20s，群聊多人同时 @ | 每会话串行队列 + 全局并发上限 1（发送串行，避免抢窗口）；队列上限 5 |
| 窗口被遮挡/最小化 | 中 | 库内会「最小化遮挡者」但仍受布局影响 | `/window/prepare` + 发前 `ensure_visible` |
| 误发给错误对象 | 高 | 昵称重名、搜索误开历史窗 | 发送目标强制用 wxid 解析出的备注/昵称；`exact` 模式；发前 `open_chat` 校验当前会话名 |
| 重复消息 | 中 | 超时重试导致重复 | 超时不重投，只标记失败 |
| 群消息前缀污染 | 低 | `content` 带 `wxid:\n` | 正则剥离 + 优先用 `sender_username` |
| 控制口越权 | 高 | 本地其他进程调用 | 只绑回环 + `X-Control-Token`（`timingSafeEqual`）+ 缺 token 不启 |
| sidecar 被恶意调用 | 中 | 任何本地进程可访问 8082 | 独立 `X-Sidecar-Token`，与 Node 共享密钥 |
| 面板耦合 | 低 | 面板需要新增微信读写路由 | 面板只做代理 + 字段白名单 + 审计，不持有配置真源；缺控制口令牌时如实回 `configured:false` |

### 7.3 产品风险

| 风险 | 说明 | 对策 |
| --- | --- | --- |
| 群内被当成机器人踢出 | 群友反感自动回复 | 必须白名单；@ 或前缀触发；限流；不主动开启任何群 |
| 人设串味（QQ/微信不一致） | 两个通道人设漂移 | 复用同一 `persona` 文件与 `AGENT_INSTRUCTIONS` |
| 红包预期落差 | 用户「如果能抢更好」 | 本期只留 `registerRedPacketHook`；文档明确写明未实现 |
| 群级二次开发耦合 | 后续定制写进 adapter | 强制走 `GroupPlugin` 接口；adapter 不新增分支 |

## 8. 扩展点设计（后续二次开发）

### 8.1 群级插件（W4）

```ts
export interface GroupPlugin {
  id: string;
  groups: string[];                 // 只对这些群生效
  handle(ctx: GroupPluginContext): Promise<GroupPluginReply | null>;
}
```

- `handle` 返回 `null` → 交回默认 Agent；返回 `{text, at?}` → 直接发送。
- 插件注册表从 `data/wechat/plugins/*.json` 读开关，重启即生效，不需要改代码。
- 插件异常被捕获，回落默认 Agent，不中断监听。
- **边界**：插件拿不到 Agent 实例，也拿不到 sidecar token；只能通过 `ctx.send()` 发消息。

### 8.2 红包钩子（本期空实现）

```ts
export interface RedPacketHook {
  id: string;
  onRedPacket(ctx: { groupId: string; senderWxid: string; rawType: string }): Promise<void>;
}
```

- adapter 收到 `type` 命中「红包/转账」的消息时调用；默认无注册者 → 什么都不做。
- 明确注释：本期不实现「抢」，只保证「能感知到」。
- 若未来实现，必须单独评审风控（抢红包属于高频资金操作，风险等级远高于聊天）。

### 8.3 控制面板接口（已接入，见 §14）

已有/新增路由全部遵循 QQ 侧惯例：

| 路由 | 方法 | 说明 |
| --- | --- | --- |
| `/internal/health` | GET | 自检 |
| `/internal/state` | GET | online/selfWxid/ownerWxid/listenerRunning/agentEnabled |
| `/internal/probe` | POST | 主动探活 sidecar |
| `/internal/send-private` | POST | 仅主人 |
| `/internal/ingest` | POST | 仅 sidecar |
| `/internal/config` | GET/POST | 白名单 patch |
| `/internal/reload` | POST | 重载配置 |

面板侧新增 `packages/dafeiyu-panel/src/routes/wechat.ts`，代理到 `127.0.0.1:8083`，与 `routes/qq.ts` / `routes/account.ts` 同构；具体路由、校验与审计见 §14。

## 9. 本期不包含

- 抢红包、自动收款
- 朋友圈、视频号、公众号消息
- 语音消息转写、视频消息处理
- 多账号 / 多开微信
- 面板上的微信群聊管理页 / 插件开关页（本期只做总览卡与账号页配置卡，见 §14）
- Hook / DLL 注入 / 协议模拟
- 官方 iLink Bot 通道（不支持群聊，已排除）

## 10. 验收与完成判据

| 编号 | 验收项 | 判据 |
| --- | --- | --- |
| A1 | 私聊主人可用 | 主人私聊收到回复，DB 可回读 |
| A2 | 私聊权限分离 | 非主人问 shell → 受限；主人问 shell → 可用 |
| A3 | 群聊可用 | 测试群 @机器人 → 收到回复并 @ 回发起人 |
| A4 | 群白名单生效 | 非白名单群 @ → 不回复 |
| A5 | 群限流生效 | 60s 内第 3 次触发被丢弃并留日志 |
| A6 | 控制口安全 | 无 token/错 token → 401；`send-private` 他人 → 403 |
| A7 | 撤销开关 | `DAFEIYU_WECHAT=0` 后 sidecar 与 Node 均不再收发 |
| A8 | 面板接入 | 面板无 `DAFEIYU_WECHAT_CONTROL_TOKEN` 时 `GET /api/wechat/state` 回 `configured:false`；`POST /api/wechat/config` / `send-owner` 无 sudo 票 403，写入落 `wechat.config.update` 审计 |
| A9 | 红包钩子 | 构造红包消息 → 钩子被调用（默认为空实现） |
| A10 | 群插件 | 启用 `echo` 后仅目标群响应 |

## 11. 已知限制（需向用户明示）

1. 发送有 10–20s 级时延，不适合秒回场景。
2. 微信窗口必须保持可交互（最小化/锁屏会导致发送失败）。
3. 微信升级可能导致通道短暂不可用，需要人工介入更新 gate 偏移。
4. 只支持本机登录的单个微信号。
5. 抢红包未实现。
6. 群消息经 UIA 发出后出现过被撤回（见 §12.3），原因未定位；群内行为在定位前按「实验特性」对待。

## 12. 实机验收记录（2026-11-30）

环境：微信 4.x；机器人 `wxid_bot0001`（谨旸），主人 `wxid_owner0001`（abcd10001）。

### 12.1 私聊全链路（已通过）

| 步骤 | 结果 |
| --- | --- |
| Node 控制口 `GET /internal/health` / `GET /internal/state` | 200；`online=true`、`listenerRunning=true`、两个 Agent 均可用 |
| Node 控制口缺 token | 401 |
| `POST /internal/send-private` → sidecar `/send` → 微信 | `{ok:true, delivered:true}`，耗时 8.5s（`verify=false`） |
| 数据库回读 | local_id 5 = 自检消息，`sender_username=wxid_bot0001` |
| 主人真实提问「你是大肥鱼吗？」→ Agent 回复 | 13s 后落库：local_id 3（主人）/4（回复「是我，大肥鱼本鱼…」） |
| sidecar `Listener` → `POST /internal/ingest` | 新消息到达 Node 并进入适配器；自身消息判定 `ignored-self`，不自回 |
| sidecar 鉴权 | 缺 token → 401；非回环 Host → 403 |

`verify=true` 路径实测耗时 91s：DB 回读等满 25s 仍未确认后降级为「已操作发送」，消息本身已发出。因此 Node 侧默认走 `verify=false`。

### 12.2 重启/进程事实

- sidecar 每个碰 UIA 的线程必须先 `comtypes.CoInitializeEx()`，否则 `[WinError -2147221008]`。
- 控制口 8083 被占用时 Node 只记错误并退出，不会静默降级；上线前需确认端口空闲。

### 12.3 群聊实测与封停

- 群 `12345678901@chatroom` 一次 `POST /send-group`（`at:[]`、`verify:false`）返回 `{ok:true}`、耗时 6.2s，但随后数据库出现 `revokemsg`（「你撤回了一条消息」），即消息发出后被撤回。
- 用户随后要求**停止一切群聊实测**，只允许对主人 `abcd10001` 私聊验证。因此验收项 A3/A4/A5 的真实群验证**未执行**，当前仅有适配器单测覆盖（群白名单、前缀/@ 触发、60s/2 条限流、红包只识别不抢、插件接管）。
- 后续动作：由用户指定测试群后再验收 A3–A5；同时排查发送延迟、`@` 行为与群发频率对撤回的影响。

## 13. 表情包与一键启动器（2026-11-30 增补）

### 13.1 表情包（仅私聊）

复用 QQ 侧已验证的 nekowhale 方案，不新增依赖：

- 内核：`packages/dafeiyu-wechat/src/nekowhale/`（从 QQ 包整目录复制，`StickerKit` 零第三方依赖）。
- 数据：与 QQ 共用 `data/nekowhale`（已同步 `manifest.json` / `packs/` / `byhash/`），默认懒下载。
- 入口：`src/sticker.ts` 的 `StickerService`，实现 `StickerPort`（`searchTheme` / `pick` / `ensureFile` / `parseReply` / `random` / `emotions`）。
- 入站方向：`detectEmojiRequest(text)` 命中「发个/来个/…表情包」时**直接发图**，不惊动 Agent。

发送路线（`src/adapter.ts`）：

1. Agent 回复里出现 `[sticker:情绪词或表情名]` → `parseReply` 拆成 `text` / `sticker` 段；
2. `sticker` 段 → `ensureFile` 取本地 GIF → sidecar `POST /send-image` → `WeChatGUI.send_image`（剪贴板粘贴路线，微信自动作为图片消息插入）；
3. 任一步失败 → 降级为文字占位 `[表情包:xxx]`，不阻断整条回复。

sidecar 侧安全约束（`wechat_sidecar.py`）：

- `/send-image` 仅接受仓库 `data/` 目录下的文件：后缀白名单 `gif/png/jpg/jpeg/webp/bmp`、`os.path.commonpath` 校验、大小 0 < size ≤ 8MB，任一不过直接 `ValueError`。
- 路径不合法 → 400，不会落到微信窗口层。

群聊隔离（三重）：

- `segmentReply` 仅在 `scene === "private"` 时解析表情标记，群聊一律剥标记走纯文字；
- `sendSticker` 对 `scene === "group"` 直接返回 `群聊暂未开放表情包`；
- Agent 提示词里的 `STICKER_INSTRUCTIONS` 只在私聊任务中追加。

### 13.2 一键启动器

`dafeiyu.ps1` 从 5 步扩为 7 步，微信纳入生命周期管理：

| 变更 | 内容 |
| --- | --- |
| 端口表 | `$Ports` 增加 `8082`（sidecar）、`8083`（Node 控制口），停止时按端口回收进程 |
| 令牌 | `Get-WeChatToken` 生成/读取 `data/wechat/control-token.txt`，注入 `DAFEIYU_WECHAT_SIDECAR_TOKEN` 与 `DAFEIYU_WECHAT_CONTROL_TOKEN`（两进程共用同一个值） |
| 启动 | `[5/7]` sidecar（`$Py wechat_sidecar.py`）、`[6/7]` 适配器（`npm start`）；Python 找不到时只跳过微信，不影响 QQ / 面板 |
| Python | 默认 `D:\Python\Python313\python.exe`，缺失时回退 PATH 上的 `python.exe` |
| 自检 | `Invoke-Check` 增加 `微信sidecar 8082` 与 `微信适配器 8083`（带 `X-Control-Token` 请求 `/internal/health`），结论按 8 个端口统计 |
| 快捷方式 | 桌面仍为 5 个图标；「启动」与开机自启会连带拉起微信通道 |

冒烟结果：`Parser::ParseFile` 无语法错误；`-Action check` 在本机正确识别 6 个已运行服务与 2 个未启动的微信端口。

### 13.3 质量门

- `npx tsc --noEmit`：exit 0
- `npx vitest run`：47 passed（新增 4 条表情用例：拆段发送、失败降级、直发不惊动 Agent、群聊剥标记）
- `py_compile wechat_sidecar.py`：exit 0

### 13.4 本期仍未做

- 入站表情包识别（用户发来的表情不解析，只当普通消息）；
- 表情包模板合成（`@napi-rs/canvas` 未安装，`templates()` 为 stub）；
- 群聊一切表情包能力（保持关闭）。

## 14. 控制面板接入（2026-11-30 增补 W7）

面板只做「代理 + 字段白名单 + 审计 + 展示」，不持有微信配置真源（真源仍是微信进程的 `data/wechat/config.json`）。

### 14.1 回环目标

`packages/dafeiyu-panel/src/loopback.ts` 的 `LoopbackTarget` 增加 `wechat` → `http://127.0.0.1:8083`。仍是硬编码白名单：调用方只能传目标名，不能传 URL。

### 14.2 路由与闸位

| 面板路由 | 方法 | 上游 | 闸位 |
| --- | --- | --- | --- |
| `/api/wechat/state` | GET | `GET /internal/state` | 令牌或会话 |
| `/api/wechat/config` | GET | `GET /internal/config` | 令牌或会话 |
| `/api/wechat/config` | POST | `POST /internal/config` | 令牌或会话 + sudo 票 |
| `/api/wechat/send-owner` | POST | `POST /internal/send-private` | 令牌或会话 + sudo 票 |

上游一律带 `X-Control-Token`（值取面板环境的 `DAFEIYU_WECHAT_CONTROL_TOKEN`）。

### 14.3 写面校验（`src/routes/wechat.ts`）

- 字段白名单 `WECHAT_CONFIG_FIELDS` 八项：`enabled` / `ownerWxid` / `ownerAlias` / `groups` / `groupTriggers` / `groupReplyWindowMs` / `groupReplyMax` / `historyMaxMessages`；端口与其它键一律 400。
- `groups` **允许空数组**（= 不响应任何群，本期默认）；`groupTriggers` **不允许空数组**（微信侧会回落内置默认值，面板这层直接拒，免得「改了没生效」）。
- 群 id 形态 `^[A-Za-z0-9_-]+(@chatroom)?$`，最多 50 个，去重后透传。
- 数值上限与微信侧一致：窗口 1 000–600 000 ms、窗口内回复 1–20、历史 1–50、触发词 ≤10（每条 ≤20 字）。
- 写入顺序：先 `GET /internal/config` 取 before → 再 `POST` 合并 patch；patch 为空 400。

### 14.4 受控动作：给主人发私聊

- 请求体只接受 `text`（≤2 000 字），出现其它字段（含收件人）一律 400。
- 收件人由面板从 `/internal/state` 的 `ownerWxid` 推导；等于占位值 `wxid_owner0001` 或状态读不到 → **不发送**，只回 `ok:false` 与中文原因。
- 与 QQ 的 C7 同构：请求体永远无法指定收件人。

### 14.5 审计

| action | target | before / after | result |
| --- | --- | --- | --- |
| `wechat.config.update` | `wechat:/internal/config` | before = 改前完整 config；after = `{patch, config}` | `ok` / `reachable=… upstream=…` |
| `wechat.send-owner` | `wechat:/internal/send-private` | 无 | `ok` / `owner-unknown` / `reachable=…` |

### 14.6 前端

- **总览页**：第 4 张卡「微信」——连接状态、自己（昵称 + wxid）、主人、监听线程、自动回复、受限回复、群白名单数、插件列表、人设来源。参与顶部 verdict：未配置 → 警告；配了但连不上 → 问题；可达但离线 → 警告。「更新于」取面板 / QQ / 微信 / B 站里最新的一次。
- **账号页**：「微信通道配置」卡——总开关、主人 wxid、主人别名、群白名单、群触发前缀、限流窗口 / 条数、历史回放条数；底部展示「当前（before）」；保存走 `ConfirmButton` 二次确认 + 二次密码，只提交 diff。群白名单一栏明确提示「当前群聊按你的要求保持关闭，请留空」。

### 14.7 缺配置语义

面板环境没有 `DAFEIYU_WECHAT_CONTROL_TOKEN` 时，四个路由都回 200 + `{ok:false, configured:false, error:"…"}`，**不发任何请求**；前端按「未配置」渲染为警告，不当成故障，也不伪造在线。

### 14.8 质量门

- `npx tsc --noEmit`（面板根目录与 `web/`）：exit 0
- `npx vitest run`：184 passed（新增 `test/wechat.test.ts` 10 条；`test/loopback.test.ts` 改为五个目标）

### 14.9 本轮未做

- 面板不提供群聊管理页、插件开关、抢红包配置；
- 面板不代理 sidecar（8082），表情包路径不经面板。