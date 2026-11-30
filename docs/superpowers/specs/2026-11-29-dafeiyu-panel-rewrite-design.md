# 大肥鱼控制面板重写设计（后端 + 前端）

- 日期：2026-11-29
- 状态：**已决策，执行中**（R0 收口为「保留安全内核、增量演进」，见 §0.7；R1–R6 已落地、R7 进行中，见对应计划）。前端技术栈保留 React 18 + Vite 5。
- 取代：[2026-11-29-dafeiyu-panel-design.md](./2026-11-29-dafeiyu-panel-design.md)（该文件的安全不变量由本文件 §2 继承，其余章节作废）
- 对应计划：[2026-11-29-dafeiyu-panel-rewrite-plan.md](../plans/2026-11-29-dafeiyu-panel-rewrite-plan.md)
- 交付状态以 [项目主清单](../../project-checklist.md) 为准。本文件是设计与决策记录，不代表任何任务已完成。

---

## 0. 决策记录（ADR）

### 0.1 决策问题

推倒 `packages/dafeiyu-panel`（后端 + 前端）重写，还是保留后端、只重做前端？

### 0.2 力（Forces）

| 编号 | 力 | 依据 |
| --- | --- | --- |
| F1 | 用户判定现有面板「臃肿难用」 | 用户原话；现前端 4 个 tab（健康/聊天/B站/风格）各自平铺全部开关，无主次 |
| F2 | 本轮要在面板上新增 4 类能力（QQ 重登、账号可改、人设提案编辑、记忆查看） | 用户 2026-11-29 请求；现有 IA 无处安放 |
| F3 | 体量不是瓶颈，安全面才是 | 整包 6071 行 / 50 文件；后端 2535 行且**零运行时依赖**；前端 1744 行仅 react/react-dom |
| F4 | 安全不变量被 1792 行 / 119 项测试锁住 | 密码/scrypt、会话 Cookie、四道闸、链式哈希审计、loopback 白名单、写面字段白名单 |
| F5 | 用户认为「用不着 TS 风格」 | 经核实该体感来自「手写 `node:http` + 手写路由查表」的样板代码，而非 TypeScript 本身（后端 dev 才用 tsx，前端 Vite 编译） |

### 0.3 备选与拒绝理由

| 备选 | 内容 | 结论 |
| --- | --- | --- |
| A | 后端 + 前端全量重写，前端保留 React + Vite | **采纳**（用户选定） |
| B | 后端保留，只重做前端 12 文件 | 拒绝：用户认为后端样板代码也该清掉 |
| C | 现有前端上做 IA 微调 | 拒绝：治不了 F1 |
| D | 不动 | 拒绝：F2 无处落地 |

### 0.4 决策

按路线 A 执行。重写后必须**逐条重新建立 §2 的安全不变量**，并把现有 119 项测试的等价覆盖在新测试套件里重建——这是路线 A 的前置条件，不是收尾工作。

### 0.5 后果

| 正面 | 负面 |
| --- | --- |
| IA 可一次性按任务重排，体感立刻改善 | 119 项既有测试覆盖清零，需在新套件里重建 |
| 6 项能力在后端一次做全，UI 不再写两遍 | 重写期间面板处于「半可用」状态，需分批验收 |
| 去掉历史包袱（`X-Panel-Token` 兼容通路、旧查表路由） | 已落盘文档（panel-guide / design / checklist）需同步改写 |

### 0.6 可逆性与重考虑触发

- **可逆性**：整体属**单向门**——旧实现可保留在 git 历史，但测试覆盖损失不可逆。缓解：新套件必须在 P0 阶段就达到与旧套件同等的不变量覆盖，否则不进入 P1。
- **重考虑触发**：若 P0 阶段发现新后端无法在不引入运行时依赖的前提下复刻四道闸 + 审计链，则回退到路线 B（保留后端）。**R0 事实核查后该触发条件成立，路线已收口为「保留安全内核、增量演进」——见 §0.7。**
- **责任**：用户（决策与验收）+ 本机检查路径（`npm test` / `npm run typecheck` / `npm run build:web`）。

### 0.7 R0 收口结论（2026-11-29）

**决策：保留安全内核，增量演进（用户 2026-11-29 拍板）。**

R0 事实核查的结论推翻了路线 A 的前提：

- 现有后端**已是零运行时依赖**（`packages/dafeiyu-panel` 的 `dependencies` 为空），四道闸 + scrypt 凭据 + 会话 Cookie + 链式哈希审计 + `loopbackFetch` 白名单**均已实装**，且被 **10 个文件 / 119 项测试**锁住（2026-11-29 复跑全绿）。
- 因此「新后端无法在零依赖下复刻安全内核」的**回退触发条件成立**：全量重写只会把已被测住的安全代码推倒重来，收益仅是清掉手写路由样板，风险却是 119 项覆盖清零。

**新执行面**：只重构路由 / IA 层（前端 12 文件 + 导航），把工时投到 R2–R6 的真功能；7 个安全内核文件（`config` / `http` / `loopback` / `middleware/session` / `store/credentials` / `store/audit` / `routes/auth`）冻结，改动须先补测。

**S1–S12 覆盖矩阵（改动前基线，证据为现有测试）**

| # | 不变量 | 锁定证据 | 状态 |
| --- | --- | --- | --- |
| S1 | 只绑回环 | [guard.test.ts](file:///d:/DaFeiYu/packages/dafeiyu-panel/test/guard.test.ts) `config 拒启条件`（`0.0.0.0` / 网卡 IP / 域名 / 空串拒启） | 已覆盖 |
| S2 | 数据面四道闸 | [guard.test.ts](file:///d:/DaFeiYu/packages/dafeiyu-panel/test/guard.test.ts) `鉴权四道闸`（无/错 token、异 Host、DNS rebinding、跨站 Origin、cross-site） | 已覆盖 |
| S3 | `/api/auth/*` 仅免第四道 | [auth.test.ts](file:///d:/DaFeiYu/packages/dafeiyu-panel/test/auth.test.ts) `/api/auth/* 仍挡异 Host 与跨站 Origin` | 已覆盖 |
| S4 | 写面字段白名单 | [settings.test.ts](file:///d:/DaFeiYu/packages/dafeiyu-panel/test/settings.test.ts) `风格字段白名单`、[p3.test.ts](file:///d:/DaFeiYu/packages/dafeiyu-panel/test/p3.test.ts) `白名单外字段一律 400` | 已覆盖 |
| S5 | 写面全落审计 | [p3.test.ts](file:///d:/DaFeiYu/packages/dafeiyu-panel/test/p3.test.ts) `写预设…审计 before/after`、[p2.test.ts](file:///d:/DaFeiYu/packages/dafeiyu-panel/test/p2.test.ts) `重复发起 → 429 并记审计` | 已覆盖 |
| S6 | 审计链不可篡改检测 | [audit.test.ts](file:///d:/DaFeiYu/packages/dafeiyu-panel/test/audit.test.ts)（`verifyChain` 多处含手改一行后断裂） | 已覆盖 |
| S7 | 二次密码（sudo） | [sudo.test.ts](file:///d:/DaFeiYu/packages/dafeiyu-panel/test/sudo.test.ts)（签发 / 单次使用 / TTL 过期 / 绑会话 / 登出吊销，17 项） | 已覆盖（R3 落地后补上） |
| S8 | 凭据不落明文 | [auth.test.ts](file:///d:/DaFeiYu/packages/dafeiyu-panel/test/auth.test.ts) `落盘不含明文`（`algo === "scrypt"`） | 已覆盖 |
| S9 | 路径穿越拒绝 | [guard.test.ts](file:///d:/DaFeiYu/packages/dafeiyu-panel/test/guard.test.ts) `路径穿越 / 反斜杠 / 编码穿越 / 超长`、[static.test.ts](file:///d:/DaFeiYu/packages/dafeiyu-panel/test/static.test.ts) `路径穿越仍被前置检查拦掉` | 已覆盖 |
| S10 | 出站仅白名单回环 | [loopback.test.ts](file:///d:/DaFeiYu/packages/dafeiyu-panel/test/loopback.test.ts) `回环出站白名单` | 已覆盖 |
| S11 | 上游不可达不伪报 | [p2.test.ts](file:///d:/DaFeiYu/packages/dafeiyu-panel/test/p2.test.ts) / [p3.test.ts](file:///d:/DaFeiYu/packages/dafeiyu-panel/test/p3.test.ts)（`UpstreamResult` 形状 + 失败形状断言） | 已覆盖 |
| S12 | 敏感字段不可通过面板写入 | [p3.test.ts](file:///d:/DaFeiYu/packages/dafeiyu-panel/test/p3.test.ts)（写 `pythonPath` → 400，且无审计副作用） | 已覆盖 |

> 结论（R0 基线视角）：12 条不变量中 **11 条已被现有 119 项测试锁住**，唯一缺口 S7（二次密码）是 R3 的待新增能力，而非重写理由。等 119 项测试在新套件里重建的前提条件因此不再需要。
>
> **R3 落地后更新（2026-11-29）**：S7 已由 `sudo.test.ts`（17 项）覆盖，**S1–S12 至此 12 条全部有测试锁定**（面板测试扩展到 13 文件 / 165 项）。
>
> **同日晚续更**：B 站内容可见 + 关键词可配两块并入后，面板测试达 **13 文件 / 170 项全绿**（新增 `routes` 归档 / 日报用例与 `p3` 关键词数组用例）；构建产物 `index-CZfUsUBI.js`。面板后端已重启生效（旧 19:26 PID 31764 已停，`/api/bili/report` / `/api/bili/watched` 实测 200，关键词 `list` 写面生效；见留痕 §4.16）。

---

## 1. 目标与非目标

### 1.1 目标

1. 面板成为 **QQ + B站 + 人设 + 记忆**的唯一操作面，纯面板即可完成掉线重登。
2. 会话上下文与长期记忆在面板可见：按会话（`sessionKey`）逐个查看，含该会话的记忆摘要与该用户的态度设定。
3. 主人 B 站 / QQ 账号设置可在面板改（含主人 QQ 号），一律需二次密码。
4. 人设全文可在面板查看；修改**只能提议**——AI 产出结构化 diff，用户选择后才落盘。
5. 图片消息结合上下文回复，不再是「描述一张图」。
6. B 站日报真正跑通并可观测。

### 1.2 非目标

- 不做公网暴露：仍只绑回环，`DAFEIYU_PANEL_HOST` 只接受回环字面量。
- 不做多用户/多租户：单主人模型不变。
- 不引入后端运行时依赖：后端 `dependencies` 保持为空。
- 不做人设的自动应用：AI 永不直接写入人设文件。

---

## 2. 安全不变量（fitness functions）

重写的验收即「这些不变量逐条成立」。字段：属性 / 指标 / 阈值 / 测量源 / 频次 / 失败响应 / 本机检查路径。

| # | 属性 | 指标与阈值 | 测量源 | 频次 | 失败响应 | 本机检查 |
| --- | --- | --- | --- | --- | --- | --- |
| S1 | 只绑回环 | `host` ∈ {127.0.0.1, localhost, ::1}，否则**拒启** | 启动参数 | 每次启动 | 进程退出码非 0 | 单测：`0.0.0.0` / 网卡 IP / 域名 → 抛错 |
| S2 | 数据面四道闸 | 异 Host / `Sec-Fetch-Site: cross-site` / 非白名单 Origin / 无有效凭据 → 4xx | 请求头 | 每请求 | 401/403 + 审计 `request.rejected` | 单测：四条各一例 |
| S3 | `/api/auth/*` 仅免第四道 | 该前缀仍校验 Host / Origin | 路由前缀 | 每请求 | 403 | 单测：异 Host 打 `/api/auth/state` → 403 |
| S4 | 写面字段白名单 | 未知字段 → 400，不写盘 | 请求体 | 每次写 | 400 + 无副作用 | 单测：注入未知字段 |
| S5 | 写面全落审计 | 每次写操作 ≥1 条审计，含 before/after | `audit.jsonl` | 每次写 | 写审计失败 → 记 stderr，不静默 | 单测：调用后校验链增长 |
| S6 | 审计链不可篡改检测 | 改任一行 → `verifyChain()` 报断裂位置 | `GET /api/audit/verify` | 按需 | 返回 500 + `brokenAtSeq` | 单测：手改一行后 verify |
| S7 | 二次密码（sudo） | 敏感写无 sudo 票 → 403；票 TTL ≤ 5 分钟且单次使用后可续 | 会话态 | 每次敏感写 | 403 + 审计 | 单测：无票/过期/错密码 |
| S8 | 凭据不落明文 | `credentials.json` 无明文密码；响应/日志脱敏 | 文件 + 响应体 | 每次写/读 | 测试失败即阻断 | 单测：落盘内容不含明文 |
| S9 | 路径穿越拒绝 | `..` / 绝对路径 / 未白名单段落 → 400/404 | URL pathname（用原始 `req.url`） | 每请求 | 4xx | 单测：`..%2f` 等 |
| S10 | 出站仅白名单回环 | 只允许 `127.0.0.1:3080`（DSH）、`127.0.0.1:8081`（QQ 控制口）、`127.0.0.1:8787`（router，新增，供人设提案调模型） | `loopbackFetch` | 每次出站 | 抛错 | 单测：非白名单 host → 抛错 |
| S11 | 上游不可达不伪报 | 上游失败返回 `{ok:false, reachable, error}`，永不抛给用户、永不伪造在线 | 上游响应 | 每次读 | 如实展示 | 单测：上游关闭时的返回形状 |
| S12 | 敏感字段不可通过面板写入 | `pythonPath` / `dshBin` / `headlessProfile` / `workspace` 永久只读 | 写面白名单 | 每次写 | 400 | 单测：尝试写 → 400 |

> 相对旧设计的变化：**S7 是新增**（二次密码）；**S12 保持**，但「主人 QQ 号」从「永久只读」改为「可写 + 必须 sudo」（见 §4 与 §9 R-1）。

---

## 3. 信息架构（新 IA）

一级导航按**任务**而非数据源划分，避免旧版「按接口分组」导致的平铺：

| 导航 | 回答的问题 | 主要内容 |
| --- | --- | --- |
| **总览** Overview | 现在一切正常吗？ | 面板/QQ/B站 三个在线指示、审计链状态、最近拒绝事件、最近动作、日报本轮结果 |
| **对话** Conversations | 我跟谁聊了什么、她记得什么？ | 会话列表（按 `sessionKey`）→ 单会话详情：最近对话、记忆摘要、该用户态度滑杆（复用现有 `profiles.json`）、清空记忆 |
| **人设** Persona | 她现在是谁？ | 人设全文按段落展示 + immutable 段标记、提案式编辑（§5）、版本历史与回滚 |
| **值守** Bilibili | 日报为什么没出？ | 登录状态与扫码重登、日报本轮结果与失败原因、关键词/时段/推送开关、主动看视频按钮、推送日志 |
| **账号** Account | 主人账号与边界在哪？ | 主人 QQ 号、群白名单、QQ 控制口与 NapCat 状态、QQ 一键重登、B 站主人账号与推送 UID（**全部需 sudo**） |
| **设置** Settings | 面板自身安全吗？ | 改密码、审计链校验、日志尾部、诊断导出 |

设计约束：每个页面**首屏只回答一个问题**，次级信息折叠。旧版四个 tab 的内容全部有归属，不丢功能。

---

## 4. HTTP API（全量）

`sudo` 列表示该路由在会话凭据之外还需有效 sudo 票（§2 S7）。

### 4.1 既有（重写后保留，路径不变以降低迁移成本）

| 方法 + 路径 | 类型 | sudo | 说明 |
| --- | --- | --- | --- |
| `GET /api/auth/state` | 读 | – | 是否已设密码、当前是否已登录 |
| `POST /api/auth/setup` | 写 | – | 首次设密码 |
| `POST /api/auth/login` | 写 | – | 登录，发会话 Cookie |
| `POST /api/auth/logout` | 写 | – | 清会话 |
| `GET /api/health` | 读 | – | 版本/运行时长/审计链状态 |
| `GET /api/audit/verify` | 读 | – | 链校验 |
| `GET /api/bili/status` | 读 | – | 代理 DSH `:3080/api/bili-duty/status` |
| `POST /api/bili/login/start` | 写 | – | B站扫码重登：起一轮 |
| `POST /api/bili/login/poll` | 写 | – | B站扫码重登：取二维码/结果 |
| `POST /api/bili/config` | 写 | ✔ | B站值班配置（字段白名单） |
| `POST /api/bili/run` | 写 | ✔ | 主动跑一轮（冷却 + 并发 1） |
| `GET /api/qq/state` | 读 | – | 代理 QQ 控制口 `/internal/state` |
| `POST /api/qq/send-owner` | 写 | ✔ | 给主人发消息（收件人服务端决定） |
| `GET /api/diagnostics/qq` | 读 | – | QQ 掉线证据 |
| `GET /api/archive/list` `GET /api/archive/tail` | 读 | – | 对话/推送归档 |
| `GET /api/logs/list` `GET /api/logs/tail` | 读 | – | 日志尾部 |
| `GET /api/style/global` `PUT /api/style/global` | 读/写 | ✔(PUT) | 全局语气 |
| `GET /api/style/target/:kind/:id` `PUT ...` | 读/写 | ✔(PUT) | 按用户/群的语气覆盖 |

### 4.2 新增

| 方法 + 路径 | 类型 | sudo | 说明 |
| --- | --- | --- | --- |
| `POST /api/auth/sudo` | 写 | – | 用面板密码换短时 sudo 票 |
| `GET /api/overview` | 读 | – | 总览页聚合（面板/QQ/B站/审计/最近事件） |
| `GET /api/conversations` | 读 | – | 会话列表（key、最后活动、消息数、有无摘要） |
| `GET /api/conversations/:key` | 读 | – | 单会话：最近消息 + 记忆摘要 + 生效态度 |
| `DELETE /api/conversations/:key/memory` | 写 | ✔ | 清空该会话记忆 |
| `GET /api/persona` | 读 | – | 人设全文 + 段落结构 + immutable 标记 + 当前版本号 |
| `POST /api/persona/propose` | 写 | – | 把「意图 + 当前人设」交给模型，返回结构化 diff（**不落盘**） |
| `POST /api/persona/apply` | 写 | ✔ | 应用 diff（校验 immutable + 段落哈希）→ 落盘 + 审计 + 版本 |
| `POST /api/persona/rollback` | 写 | ✔ | 回滚到指定版本 |
| `GET /api/persona/history` | 读 | – | 版本列表 |
| `GET /api/account` | 读 | – | 主人 QQ/B站、群白名单、推送 UID、（脱敏后的）控制口状态 |
| `POST /api/account/qq` | 写 | ✔ | 主人 QQ 号 / 群白名单 / 推送 UID |
| `POST /api/account/bili` | 写 | ✔ | B站主人账号相关可写字段（S12 之外的） |
| `GET /api/qq/login/state` | 读 | – | QQ 登录态与二维码可用性 |
| `POST /api/qq/login/start` | 写 | ✔ | QQ 一键重登：起一轮 |
| `POST /api/qq/login/poll` | 写 | ✔ | QQ 重登：取二维码/结果 |

`/api/conversations/:key` 的 `:key` 形如 `user:<qq>` / `group:<gid>` / `group:<gid>:user:<qq>`，与现有 `profiles.json` 键规范一致（`normalizeProfileKey`）。

---

## 5. 人设提案流（严谨性来自机制，不来自提示词）

### 5.1 现状事实（重写要处理的前提）

| 事实 | 位置 | 影响 |
| --- | --- | --- |
| 人设是单文件 | [dafeiyu.persona.md](../../../config/persona/dafeiyu.persona.md) | 编辑对象明确 |
| QQ 侧**启动时读一次** | [adapter.ts loadPersona](../../../packages/dafeiyu-qq/src/adapter.ts#L226-L228) | 改完必须重启 QQ 进程才生效 → 面板必须把这点产品化（明确提示 + 提供重启入口） |
| 存在第二份副本 | `.dsh/bili-duty/config.json` 的 `personaPrompt` | 两份会漂移 → 需定义「谁是真源」（**真源 = `config/persona/dafeiyu.persona.md`**，B站副本由同步步骤生成） |
| 逐用户态度已能生效 | [style.ts](../../../packages/dafeiyu-qq/src/style.ts#L216) | 缺的是「展示」，不是「能力」 |

### 5.2 状态机

```
[查看] --(写意图)--> [提案中] --(模型返回 diff)--> [待决]
                        |                              |
                        |--(模型失败)--> [查看]        |--(采纳 + sudo)--> [已应用] --> 落盘 + 审计 + 新版本
                                                       |--(放弃)--> [查看]
                                                       |--(让 AI 再改一版)--> [提案中]
```

### 5.3 硬约束（可测）

| # | 约束 | 实现 | 测试 |
| --- | --- | --- | --- |
| P1 | 模型只产出**结构化 diff**（`{op: add|replace|remove, section, before, after}`），不产出整篇自由文本 | 提案路由的响应契约 | 单测：非结构化响应 → 400 |
| P2 | 存在 **immutable 段**（如「不索要 token/钱」「只在记录证明后才说已完成」） | 段落元数据 | 单测：diff 触碰 immutable → 拒绝并带理由 |
| P3 | 应用前校验段落数与 immutable 段哈希 | apply 前置检查 | 单测：篡改后 apply → 409 |
| P4 | 每次应用留版本，可回滚 | `persona.history/` | 单测：apply → rollback → 内容等于上一版 |
| P5 | AI 永不自动应用 | 无自动调用路径 | 单测：propose 后文件 mtime 不变 |
| P6 | 应用必须 sudo | §2 S7 | 单测：无票 apply → 403 |

---

## 6. 记忆与总结

### 6.1 用户选定的保留策略

- **逐字对话**：落盘，保留 **7–10 天**（默认 10 天，可配），过期删除。
- **摘要**：**永久保留**；当摘要本身过长时，对摘要再做一次压缩（分级：L1 段摘要 → L2 会话总摘要）。
- 这一条**覆盖**了 [history.ts](../../../packages/dafeiyu-qq/src/history.ts) 头注释「不落盘，避免隐私与泄露面」的既有取向——取舍已由用户在 2026-11-29 显式拍板。

### 6.2 落盘布局

```
data/memory/qq/
  <key>.jsonl          # 逐字对话，逐行 JSON，含 ts；超过 TTL 的行在启动与每日清理时删除
  <key>.summary.md     # L2 会话摘要（永久）
  <key>.segments.jsonl # L1 分段摘要（永久，供再压缩）
  index.json           # 会话索引：key → 最后活动时间、消息数、摘要版本
```

**一个 key = 一整套记忆文件**（逐字 + L1 + L2 + 水位），所以「独立对话」与「独立记忆文件」在本仓库是同一件事。会话键：

- 私聊 `${selfId}:${userId}` —— 一个私聊一段记忆（每人一份）。
- 群聊 `${selfId}:g${groupId}` —— 一个群一段记忆（群里所有人共享）。**2026-11-29 由「群内每人一份」改为「每群一份」，见 §6.5。**

### 6.3 生成时机（避免额外开销）

| 触发 | 动作 | 模型 |
| --- | --- | --- |
| 会话消息数达到阈值 | 对新增部分生成 L1 段摘要 | 现有 `dafeiyu-router` 的 `chat` 类（L1/免费） |
| L1 段数达到阈值 | 把多个 L1 压成 1 个 L2 | 同上 |
| 每日清理任务 | 删除超过 TTL 的逐字行 | 无模型调用 |

### 6.4 注入顺序（改 `handleMessage` 与 `handleVision`）

```
[system: 人设 + 该会话语气片段]
[system: 该会话长期摘要（L2 + 最近 L1）]   ← 新增
[...最近 N 条逐字消息]
[user: 本轮文本（+ 图片，若为图片消息）]
```

`handleVision` 必须与 `handleMessage` 走同一套前缀构造（当前它只发 `[system, user]`，见 [adapter.ts handleVision](../../../packages/dafeiyu-qq/src/adapter.ts#L554-L586)），这是「图片结合上下文」的落地方式。

**不变量（2026-11-29 补记，见留痕 4.9）**：凡是「用户能看到的、由机器人发到该会话的文本」都必须计入 `ConversationStore` 历史——不只是被动回复（`remember()`），**主动推送也要算**（`sendPrivate()` 成功后按 `assistant` 记入 `ConversationStore.key(self_id, userId)`）。否则推送与追问不在同一段上下文里，模型会回「没接上上下文」。边界：离线（发送失败）不记账；反查不到 `self_id` 时只发不记。

**看图行为（2026-11-29 补记，见留痕 4.10）**：图片请求的 system 除人设/语气/长期记忆外，必须带一段**看图行为指引**——先读懂图/表情想表达什么，再结合对话给出回应，**不要只做视觉描述**；表情包（NapCat `image.sub_type=1`，见 `isStickerImage()`）当成一次情绪/态度表达来接。无配文时用中性占位（「（对方发来一张图片/一个表情包，没有配文字）」），**不得**再用「说说你看到了什么」这类只引导描述的提示。模型侧验收用例/评分/阈值见留痕 §9。

### 6.5 会话粒度决策：一个私聊一段、一个群一段（2026-11-29，见留痕 4.14）

**决策（status：已落地，待实机验收）**：私聊键 `${selfId}:${userId}` 不变；**群聊键由「群内每人一份」`${selfId}:g${groupId}:u${userId}` 改为「每群一份」`${selfId}:g${groupId}`**；群消息进模型/写逐字前注入「昵称(QQ号)：」前缀（私聊不加）；群聊回放窗口上调到 ≥ 24 条（`GROUP_HISTORY_MESSAGES`）。

力（Forces）：

| # | 力 | 理由 |
| --- | --- | --- |
| F1 | 使用者直觉 | 用户明确「一个私聊一个对话、一个群一个对话」；记忆单位该与人脑里的「跟谁聊 / 在哪个群聊」对齐 |
| F2 | 场景连贯 | 群内对话是多人接力；按人拆开会让「刚才谁说的」在上文里断裂 |
| F3 | 记忆质量 | 每群一份 + 发言人前缀，L1/L2 摘要才对「这个群的共同话题」有意义；按人各存会产生大量碎片会话 |
| F4 | 改动成本 | 键构造 1 处 + 面板解析 1 处 + 前端 2 个分支；双向门，可回退 |

备选与拒绝理由：

| 备选 | 拒绝理由 |
| --- | --- |
| A 维持现状（群内每人一份） | 与用户预期不符；同一群里各人上下文互不可见，N 人 N 份碎片 |
| B 全员共享（含私聊合并成一份） | 私聊会与他人混在一起，隐私隔离都坏 |
| C 每群一份但不标发言人 | 模型分不清谁在说，「我」的指代混乱 |

后果：**正** —— 群内共享上下文、摘要更有意义、面板会话数收敛。**负** —— 旧「群内单人」键成孤儿（面板仍列出、QQ 不再写）；同一群内不同人的记忆不再互相隔离（成员彼此可见对方与机器人的对话，与真实群聊一致）；群聊窗口变大，单次 prompt 变长。

可逆性：双向门。回退 = 改回 1 行键构造 + 撤面板分支 + 一次重启；**旧键未被删除**，回退后仍可续用。重审触发：群成员对「这个群里记忆可见」提出异议，或群聊 prompt 长度成为成本/延迟问题。

Fitness functions（本地检查路径：`packages/dafeiyu-qq/test/adapter.test.ts`、`packages/dafeiyu-panel/test/conversations.test.ts`）：① 群键恒匹配 `^\d+:g\d+$`（**永不含 `:u`**）；② 私聊键恒不含 `g`；③ 面板 `parseKey` 认群级键（有 `groupId` 无 `userId`）；④ 群消息进模型文本必含 `昵称(QQ号)：`。

责任：用户（拍板与实机验收）+ 助手（代码、单测、文档同步）；本地一键复跑 = 两包 `npm test` + `typecheck`。

---

## 7. 跨包改动（`packages/dafeiyu-qq`）

面板是操作面，但以下能力必须 QQ 侧配合：

| # | 改动 | 文件 | 原因 |
| --- | --- | --- | --- |
| Q1 | 会话历史落盘 + TTL 清理 | `history.ts` | §6 |
| Q2 | 记忆摘要读写 + 分级压缩 | 新增 `memory.ts` | §6 |
| Q3 | 上下文注入摘要 | `adapter.ts` | §6.4 |
| Q4 | `handleVision` 带 `past` | `adapter.ts` | 用户诉求 5 |
| Q5 | 控制口新增配置读写 + reload | `control.ts` | 面板要能改主人账号并让 QQ 生效 |
| Q6 | 运行时配置从文件读（env 作兜底） | `cli.ts` | env 改了不热生效，必须落 `data/qq/config.json` |
| Q7 | 日报推送 UID 从配置读 | `cli.ts` / `bili.ts` | 写此表时 `DAFEIYU_BILI_PUSH_UID` 为空即整个推送桥不启动；**2026-11-29 已改造**：改为 `biliPushEnabled` + `biliPushTargets`，旧 env 变量移除。**2026-11-30 修正语义**：主人 QQ 始终收；`biliPushTargets` 是「额外收件人」，空数组 = 只推主人 |

---

## 8. 数据文件

| 文件 | 属主 | 说明 |
| --- | --- | --- |
| `data/panel/credentials.json` | 面板 | scrypt 凭据（沿用格式，不迁移） |
| `data/panel/settings.json` / `profiles.json` | 面板 | 语气设置与逐目标覆盖（沿用格式，QQ 侧已在读） |
| `data/panel/audit.jsonl` | 面板 | 链式哈希审计（沿用格式） |
| `data/qq/config.json` | QQ（面板写） | 主人 QQ、群白名单、推送 UID 等运行时配置（**新增**） |
| `data/memory/qq/*` | QQ | §6.2（**新增**） |
| `config/persona/dafeiyu.persona.md` | 面板（sudo 后） | 人设真源（沿用路径） |
| `config/persona/history/` | 面板 | 人设版本（**新增**） |

---

## 9. 残余风险

| # | 风险 | 可能性 | 影响 | 缓解 |
| --- | --- | --- | --- | --- |
| R-1 | 主人 QQ 号改为可写 ⇒ 撤销「防提权」硬约束 | 中 | 高 | 必须 sudo；写主人 QQ 号单独落审计并高亮；UI 二次确认展示 before/after |
| R-2 | 逐字对话落盘 ⇒ 隐私面扩大 | 高 | 中 | TTL 10 天；仅本机回环可读；面板不提供导出接口 |
| R-3 | 「面板一键重登 QQ」需代理 NapCat 管理面 | 中 | 高 | **NEEDS CHECK**：需先确认 NapCat 是否提供可编程重登接口（见下）；若只能代理 WebUI，则复用当前 B站扫码同款「起一轮 + 轮询」模式并限流 |
| R-4 | 重写期间面板半可用 | 高 | 中 | 分批验收，每阶段 typecheck + 单测全绿才进下一阶段 |
| R-5 | 人设两份副本漂移 | 中 | 中 | 定义真源 + 同步步骤；面板展示时提示 B站副本是否落后 |
| R-6 | 新套件覆盖不如旧套件 | 中 | 高 | P0 必须让 §2 十二条不变量各有单测，否则回退路线 B |
| R-7 | 面板调模型（人设提案）新增出站目标 8787 | 低 | 中 | 白名单只加 `127.0.0.1:8787`，不改其他 |
| R-8 | 摘要用的模型对中文人设理解偏差，压缩后跑偏 | 中 | 低 | 摘要只写事实与偏好，不写语气模仿；面板可查看并手改 |

**R-3 NEEDS CHECK 的核对方式**（开工第一步做）：读 `napcat-shell/static/assets/qq_login-*.js` 与 `web_login-*.js`，确认 WebUI 调用的 HTTP 接口路径与鉴权方式；同时确认 OneBot v11 侧是否可直接下发重登。

---

## 10. 验收门槛（全局）

重写完成后，以下全部成立才算完成：

1. `npm test`（新增套件）全绿，且 §2 十二条不变量各有对应单测。
2. `npm run typecheck` 与 `typecheck:web` 通过，`build:web` 通过。
3. 面板 `dependencies` 仍为空。
4. 浏览器实测：设密码 → 登录 → 六个导航可用 → 敏感写需 sudo → 锁定后需重输密码。
5. 端到端：QQ 发图（带上下文）→ 回复体现上下文；B站日报本轮成功；记忆摘要可见。
6. 文档同步：本文件、计划文件、[panel-guide.md](../../panel-guide.md)、[project-checklist.md](../../project-checklist.md)。
