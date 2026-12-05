# 大肥鱼微信个人号通道实施计划 W0 → W5

- 日期：2026-11-30
- 对应设计：[2026-11-30-dafeiyu-wechat-design.md](../specs/2026-11-30-dafeiyu-wechat-design.md)
- 状态：**W0–W7 已实施，W1 私聊项实机验收通过（2026-11-30）；群聊实测按用户指令暂停；W5 文档已对齐；W6 启动器与私聊表情包已完成；W7 面板接入已完成。** 遗留：A3–A5 群聊真实群验收待用户指定测试群；表情包真机发图未复测。下方验收门槛保持原样，逐条结果见设计报告 §12、§13、§14。
- 交付状态以 [项目主清单](../../project-checklist.md) 为准。本文件描述执行顺序、产出物与验收门槛。
- 参考实现：`https://github.com/Banan1cee/whale_girl`（AGPL-3.0-only，仅借鉴思路，不复制代码）。

## 0. 执行原则

1. **不碰面板**：`packages/dafeiyu-panel` 本次零改动。只按既有 `/internal/*` + `X-Control-Token` 惯例预留接口，供后续面板接入。
2. **模块优先，不拆新网络服务之外的东西**：微信通道 = 1 个 Node 包 + 1 个本地 Python sidecar（sidecar 只做「读库 + 点窗口」，不做任何决策）。
3. **权限必须在迁移前定死**：主人 / 非主人两套 DSH overlay，非主人必须禁用终端、文件、子代理、工作流、插件管理、技能工具。
4. **群聊必须先白名单再响应**：默认不响应任何群；既有限流（60s/2 条）沿用 QQ 侧参数。
5. **可逆**：`DAFEIYU_WECHAT=0` 一行关停通道；sidecar 与 Node 进程独立，任一挂掉不影响 QQ 与面板。
5. **不自动提交**：所有代码改动留在工作区，由用户决定是否 commit。

## 1. 端口与命名（锁定）

| 用途 | 端口 | 绑定 | 环境变量 | 备注 |
| --- | --- | --- | --- | --- |
| 面板 | 8790 | `127.0.0.1` | `DAFEIYU_PANEL_PORT` | 既有，**不改** |
| 面板自检/旧口 | 8787 | `127.0.0.1` | — | 既有，**不改** |
| QQ 反向 WS | 8080 | `127.0.0.1` | — | 既有，**不改** |
| QQ 内部控制口 | 8081 | `127.0.0.1` | `DAFEIYU_QQ_CONTROL_PORT` | 既有，**不改** |
| DSH Web / B 站 API | 3080 | `127.0.0.1` | — | 既有，**不改** |
| NapCat WebUI | 6099 | `127.0.0.1` | — | 既有，**不改** |
| **微信 sidecar（Python）** | **8082** | `127.0.0.1` | `DAFEIYU_WECHAT_SIDECAR_PORT` | 新增 |
| **微信控制口（Node）** | **8083** | `127.0.0.1` | `DAFEIYU_WECHAT_CONTROL_PORT` | 新增，缺 token 不启 |

新增包：`packages/dafeiyu-wechat`。新增目录：`data/wechat/`（水位、日志、插件配置）。
新增 Python 脚本：`packages/dafeiyu-wechat/sidecar/`。

## 2. 已核实的实机事实（作为本计划的前提）

| 事实 | 证据来源 |
| --- | --- |
| 机器人登录号 `wxid_bot0001`（昵称 谨旸） | `WeChatDB().get_self_info()` 实跑 |
| 主人微信号 `abcd10001` → `wxid_owner0001`（备注「主」） | `WeChatDB().search_contact()` 实跑 |
| 微信数据目录 `E:\xwechat_files\wxid_*` | `db.list_accounts()` 实跑 |
| 群 ID 形如 `12345678901@chatroom`，群消息 `content` 带 `wxid_xxx:\n` 前缀 | `get_messages()` 实跑 |
| 发送链路已通：filehelper 收到「大肥鱼微信通道连通性测试 18:25」 | 实跑复核 |
| 微信 4.x 主窗口 UIA 需热激活（写 1 字节 accessibility flag） | `wechatauto.accessibility` 源码 + 实跑 |
| 发送需窗口宽布局，`verify=True` 时 DB 回读窗口默认 8s 过短 | `guia.py` + `param.py` + 实跑 |

## 3. 阶段划分

### W0 基线：包骨架 + 统一通道契约（R2 欠账）

**产出**

- `packages/dafeiyu-wechat/package.json`、`tsconfig.json`、`vitest.config.ts`（与 `dafeiyu-qq` 一致）
- `src/channel.ts`：统一通道契约（`ChannelKind`、`InboundMessage`、`OutboundTarget`、`SendResult`、`Channel` 接口），供 QQ / 微信 / 未来官方通道共同遵守
- `src/types.ts`：sidecar 线协议类型（`SidecarMessage`、`SidecarStatus`、`SidecarSession`）
- `test/channel.test.ts`：契约类型守卫与目标校验单测

**验收**

- `npm run typecheck` 通过；`npm test` 全绿
- 契约不引入运行时依赖，`channel.ts` 只导出类型与纯函数

### W1 Python sidecar：读库 + 点窗口

**产出**

- `sidecar/wechat_sidecar.py`（stdlib `ThreadingHTTPServer`，零额外 Web 框架依赖）
- `sidecar/requirements.txt`（只列 `wechatauto` 与它自身的依赖来源说明）
- 路由：
  - `GET /health` → `{ok, self:{wxid,nick}, dbReady, guiReady, listenerRunning}`
  - `GET /self`
  - `GET /sessions?limit=` → 会话列表（含 `chatroom` 标记）
  - `GET /contacts?q=` → `search_contact`
  - `GET /messages?chat=&limit=` → 历史消息（供上下文）
  - `POST /send` `{to, text, exact?}` → 私聊发送（UIA→OCR 降级由库内完成）
  - `POST /send-group` `{group, text, at?: string[]}` → 群发送，`at` 走 `at_member`
  - `POST /listener/start` / `POST /listener/stop`
  - `POST /window/prepare` → 置前台 + 固定宽布局 + 热激活 gate
- 消息推送：sidecar 内起 `wechatauto.db.Listener`，回调把消息 **POST 到 Node** `http://127.0.0.1:8083/internal/ingest`（Node 是决策者，sidecar 不做判断）
- 统一鉴权：所有路由要求 `X-Sidecar-Token`（与 Node 共享 `DAFEIYU_WECHAT_SIDECAR_TOKEN`）；缺 token sidecar 拒绝启动
- `WxParam.DB_VERIFY_TIMEOUT` 启动时放大到 25s；`WxParam.LISTEN_INTERVAL` 保持 1s
- 红包：**只识别不抢**。消息 `type` 命中「红包/转账」时，走同一条 ingest 通道并带 `rawType`，Node 侧落到 `redpacket` 事件钩子（默认空实现）

**验收**

- `curl :8082/health` 返回真实 wxid
- 向主人 `wxid_owner0001` 发一条测试消息，数据库可回读
- 在测试群被 @ 后，`/messages` 能看到带 `sender_username` 的群消息
- 缺 token → 401；非回环 Host → 403

### W2 Node 适配器：私聊 / 群聊 / 权限分离 / 限流

**产出**

- `src/config.ts`（照抄 QQ `config.ts` 模式：字段白名单、原子写、不抛异常）
  - `ownerWxid`（默认 `wxid_owner0001`）
  - `groups: string[]`（群白名单，`@chatroom` 形式）
  - `groupTriggers: string[]`（默认 `["大肥鱼","肥鱼","鱼鱼","/"]`）
  - `enabled`、`autostartListener`
- `src/session.ts`：会话键 `wx:${selfId}:u${wxid}` / `wx:${selfId}:g${chatroomId}`；同会话串行、跨会话并行
- `src/agent.ts`：`WeChatAgent`，双实例（`restricted: true/false`），overlay 复用 QQ 侧禁用清单（`tool-pwsh`/`tool-bash`/`tool-fs`/`tool-subagent`/`tool-subagent-fork`/`tool-agent-team`/`tool-workflow`/`tool-plugin-manager`/`tool-skill`）
- `src/format.ts`：确定性剥 markdown + 按 800 字切分（微信单条上限更紧，切分阈值设 500，按 `\n`/`。`切）
- `src/history.ts`：环形上下文，私聊 12 条、群 24 条（对齐 QQ）
- `src/adapter.ts` 主流程：
  1. `/internal/ingest` 收 sidecar 推送
  2. 剥 `wxid_xxx:\n` 前缀，取 `sender_username` 作为真实发送者
  3. 自身消息丢弃（`sender_username === selfId`）
  4. 私聊：`sender === ownerWxid` → 完整权限 Agent；其他 → 受限 Agent
  5. 群聊：白名单 → `@我` 或前缀触发 → 剥前缀 → 限流 → 受限 Agent（**群内永不给完整权限**，即使主人 @）
  6. 结果经 `/send` 或 `/send-group` 回到 sidecar
  7. 群内回复带 `at: [senderNick]`
- `src/cli.ts`：启动 sidecar 探活 → 起控制口 → 起 listener

**验收**

- 主人私聊问「你能执行 shell 吗」→ 回复能做（完整权限），且实际调用被允许
- 非主人私聊同一问题 → 受限，无 shell 权限
- 群里主人 @ 也走受限（设计选择：群是公共面）
- 非白名单群 @ → 不响应
- 60s 内第 3 次触发 → 被限流，日志留痕

### W3 控制口 + 面板接口预留

**产出**

- `src/control.ts`（照抄 QQ `control.ts` 七路由模式）
  - `GET /internal/health`
  - `GET /internal/state`（online/selfWxid/ownerWxid/personaSource/agentEnabled/listenerRunning）
  - `POST /internal/probe`
  - `POST /internal/send-private`（`to !== ownerWxid` → 403）
  - `POST /internal/ingest`（**仅 sidecar**，同样要求 `X-Control-Token`）
  - `GET /internal/config` / `POST /internal/config`（白名单 patch，未知字段 400）
  - `POST /internal/reload`
- `MAX_BODY_BYTES=8*1024`、`MAX_TEXT_CHARS=2000`、`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`
- `DAFEIYU_WECHAT_CONTROL=0` 可整体关闭；token 空 → 不启动、不裸奔监听

**验收**

- 无 token / 错 token / 跨站 Origin → 401/403
- `send-private` to=他人 → 403
- 白名单外字段 → 400
- 面板未改一行；上述路由均可用 curl 独立验证

### W4 群级二次开发扩展点

**产出**

- `src/plugins.ts`：群级插件注册表
  ```ts
  export interface GroupPlugin {
    id: string;
    /** 仅对该群生效 */
    groups: string[];
    /** 返回 null 表示不接管，交回默认 Agent */
    handle(ctx: GroupPluginContext): Promise<GroupPluginReply | null>;
  }
  export interface GroupPluginContext {
    groupId: string;
    senderWxid: string;
    isOwner: boolean;
    text: string;
    rawType: string;
    send(text: string, opts?: { at?: string[] }): Promise<boolean>;
    history: () => readonly AgentTurn[];
  }
  ```
- 注册表 `registerGroupPlugin()`，从 `data/wechat/plugins/*.json` 读配置开关（`{id, groups, enabled}`）
- **红包钩子**：`registerRedPacketHook()`，`adapter` 收到 `rawType` 命中的消息时调用；默认空实现，注释写明「本期不实现抢红包」
- 内置示例插件（仅演示骨架，不启用）：`echo`（群内 `/echo xxx` 原样回）

**验收**

- 未启用插件时行为与 W2 完全一致（纯增量）
- 启用 `echo` 后，仅配置的群响应 `/echo`，其他群不受影响
- 插件抛错被捕获，回落默认 Agent，不中断监听

### W5 文档与清单对齐

**产出**

- `README.md`：R2 状态从「不接个人微信」改为「个人微信已验证接入（UIA+DB 双引擎）；官方 iLink 因不支持群聊排除」
- `docs/project-checklist.md`：R2 标记完成，新增微信通道条目与已知限制
- `docs/handover` 增补：微信 sidecar 启停、窗口布局要求、gate 失效自愈说明

**验收**

- 文档描述与实跑一致，不含未验证完成声明

### W6 启动器对齐 + 私聊表情包（2026-11-30 增补，已完成）

**产出**

- `dafeiyu.ps1`：端口表加 8082/8083，`Get-WeChatToken` 统一令牌，start 扩到 7 步，check 扩到 8 个端口，install 文案说明微信随启动拉起
- `packages/dafeiyu-wechat/src/nekowhale/` + `src/sticker.ts`：复用 QQ 的 nekowhale 表情库（共用 `data/nekowhale`）
- sidecar `/send-image`（`data/` 目录白名单 + 后缀 + 8MB 上限）
- `src/adapter.ts` 段式发送、`src/agent.ts` 私聊专属 `[sticker:…]` 提示、`src/cli.ts` 装配 `StickerService`

**验收**

- `tsc --noEmit` exit 0；`vitest run` 47 passed（含 4 条表情用例）；`py_compile` exit 0
- 群聊表情包三重隔离，群聊验收 A3–A5 仍挂起

### W7 控制面板接入（2026-11-30 增补，已完成）

**产出**

- `packages/dafeiyu-panel/src/loopback.ts`：`LoopbackTarget` 增加 `wechat` → `127.0.0.1:8083`
- 新建 `src/routes/wechat.ts`：`GET /api/wechat/state`、`GET|POST /api/wechat/config`、`POST /api/wechat/send-owner`；八字段白名单 + before/after 审计 + 收件人由 `/internal/state` 推导
- `src/server.ts`：注册四条路由，两条写路由进 `SUDO_ROUTES`
- 前端：`web/src/types.ts` 三个微信类型；`OverviewView` 微信卡 + verdict + 两条 Notice；`AccountView` 「微信通道配置」卡（before 展示 + 二次确认 + 二次密码）
- 测试：`test/loopback.test.ts` 改五个目标；新增 `test/wechat.test.ts`（10 条：未配置不发请求、白名单/范围、groups 空数组、triggers 非空、占位主人不发送、五道闸）

**验收**

- 面板根目录与 `web/` 的 `tsc --noEmit` 均 exit 0；`vitest run` 184 passed
- 缺 `DAFEIYU_WECHAT_CONTROL_TOKEN` 时如实回 `configured:false`，不伪造在线、不发上游
- 群聊相关能力在面板上仍保持关闭（白名单一栏提示留空），A3–A5 继续挂起

## 4. 风险最小化动作（与设计报告对应）

| 动作 | 落地位置 |
| --- | --- |
| 微信重启后 gate 归零 → sidecar 每次发送前 `ensure_visible` + gate 自愈 | `sidecar/wechat_sidecar.py` |
| 窗口被最小化遮挡 → `/window/prepare` 固定 1180x980 宽布局 | 同上 |
| DB 回读超时误判 → `DB_VERIFY_TIMEOUT=25` | 同上 |
| 群消息前缀污染 → 剥 `^\S+:\n` 前缀 | `src/adapter.ts` |
| 群内刷屏 → 60s/2 条限流 + 白名单 | `src/adapter.ts` |
| token 泄露 → sidecar 与控制口都只绑 `127.0.0.1`，且缺 token 拒启 | `src/control.ts`、sidecar |
| 账号封禁风险 → 只读库 + 模拟点击（不 Hook、不注入、不协议模拟） | 设计报告 §7 |

## 5. 不做清单（本期）

- 抢红包（仅留 `registerRedPacketHook` 空钩子）
- 朋友圈、视频号、公众号消息处理
- 语音/视频通话消息转写
- 多开微信 / 多账号并行
- 面板上的群聊管理页 / 插件开关页（总览卡与账号页配置卡已在 W7 接入）
- 自动拉群、自动加好友
- 任何形式的 Hook / DLL 注入 / 协议模拟