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
| 要为控制面板留接口 | 只按 `/internal/*` + `X-Control-Token` 惯例预留，面板包零改动 |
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
| 机器人登录号 | `wxid_xlefails20ou22`（昵称 骆谨旸） | `WeChatDB().get_self_info()` |
| 主人微信号 | `abcd2281612947` → 解析为 `wxid_ixm06vhtdt0a22`（备注「主」） | `WeChatDB().search_contact()` |
| 数据目录 | `E:\xwechat_files\wxid_xlefails20ou22_e8c9` | `db.list_accounts()` |
| 群 ID 形态 | `10891199287@chatroom` | `get_sessions()` |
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
| 面板耦合 | 低 | 面板需要新接口 | 只按既有惯例预留 `/internal/*`，面板包零改动 |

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

### 8.3 控制面板接口（预留，不改面板）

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

面板侧未来只需新增 `routes/wechat.ts` 代理到 `127.0.0.1:8083`，与现有 `routes/qq.ts` 同构。

## 9. 本期不包含

- 抢红包、自动收款
- 朋友圈、视频号、公众号消息
- 语音消息转写、视频消息处理
- 多账号 / 多开微信
- 面板前端页面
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
| A8 | 不碰面板 | `packages/dafeiyu-panel` `git status` 无改动 |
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

环境：微信 4.x；机器人 `wxid_xlefails20ou22`（骆谨旸），主人 `wxid_ixm06vhtdt0a22`（abcd2281612947）。

### 12.1 私聊全链路（已通过）

| 步骤 | 结果 |
| --- | --- |
| Node 控制口 `GET /internal/health` / `GET /internal/state` | 200；`online=true`、`listenerRunning=true`、两个 Agent 均可用 |
| Node 控制口缺 token | 401 |
| `POST /internal/send-private` → sidecar `/send` → 微信 | `{ok:true, delivered:true}`，耗时 8.5s（`verify=false`） |
| 数据库回读 | local_id 5 = 自检消息，`sender_username=wxid_xlefails20ou22` |
| 主人真实提问「你是大肥鱼吗？」→ Agent 回复 | 13s 后落库：local_id 3（主人）/4（回复「是我，大肥鱼本鱼…」） |
| sidecar `Listener` → `POST /internal/ingest` | 新消息到达 Node 并进入适配器；自身消息判定 `ignored-self`，不自回 |
| sidecar 鉴权 | 缺 token → 401；非回环 Host → 403 |

`verify=true` 路径实测耗时 91s：DB 回读等满 25s 仍未确认后降级为「已操作发送」，消息本身已发出。因此 Node 侧默认走 `verify=false`。

### 12.2 重启/进程事实

- sidecar 每个碰 UIA 的线程必须先 `comtypes.CoInitializeEx()`，否则 `[WinError -2147221008]`。
- 控制口 8083 被占用时 Node 只记错误并退出，不会静默降级；上线前需确认端口空闲。

### 12.3 群聊实测与封停

- 群 `10891199287@chatroom` 一次 `POST /send-group`（`at:[]`、`verify:false`）返回 `{ok:true}`、耗时 6.2s，但随后数据库出现 `revokemsg`（「你撤回了一条消息」），即消息发出后被撤回。
- 用户随后要求**停止一切群聊实测**，只允许对主人 `abcd2281612947` 私聊验证。因此验收项 A3/A4/A5 的真实群验证**未执行**，当前仅有适配器单测覆盖（群白名单、前缀/@ 触发、60s/2 条限流、红包只识别不抢、插件接管）。
- 后续动作：由用户指定测试群后再验收 A3–A5；同时排查发送延迟、`@` 行为与群发频率对撤回的影响。