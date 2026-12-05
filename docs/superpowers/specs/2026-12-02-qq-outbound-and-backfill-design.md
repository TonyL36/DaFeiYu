# QQ 漏回补发与出站渲染设计（含 `[sticker:]` 字面外发修复）

- 日期：2026-12-02
- 状态：**P0 / P1 / P2 已落地，QQ 适配器与控制面板均已重启生效**；P3 的「启动后一次性漏回补答」已落地，outbox 离线队列、入站缓冲重放与 P4 启动门控待做。
- 关联：[QQ 原生 Agent / 搜索 / 归档设计](2026-11-28-qq-agent-search-archive-design.md)、[控制口 `control.ts`](../../../packages/dafeiyu-qq/src/control.ts)、[格式层 `format.ts`](../../../packages/dafeiyu-qq/src/format.ts)、[补发 `backfill.ts`](../../../packages/dafeiyu-qq/src/backfill.ts)、[漏回 `missed.ts`](../../../packages/dafeiyu-qq/src/missed.ts)、[面板路由 `qq-messages.ts`](../../../packages/dafeiyu-panel/src/routes/qq-messages.ts)。

## 1. 两起实测问题

### 1.1 事实

| # | 现象 | 证据 | 结论 |
| --- | --- | --- | --- |
| P1 | QQ 用户 `<QQ号>` 14:51 的提问一直没回 | NapCat 控制台 `15:08:59 接收 <- 私聊 (<QQ号>)`（同一句出现两次，带/不带「高新南区」）；`dafeiyu-qq` 于 `15:08:44` 重启、`15:08:58` 打出 `<- NapCat connected`；此后归档 `data/archive/chats/qq/2026-12-02.md` 与逐字记忆 `data/memory/qq/…<QQ号>.jsonl` 都没有这两条，`qq.out.log` 里也没有任何 `<- private from <QQ号>` 收包日志，更没有 `发送 ->` 记录 | **消息没有到达 adapter**。它落在「反向 WS 尚未连上 / 刚连上、adapter 尚未就绪」的窗口里，NapCat 侧丢弃（NapCat 只在客户端记了「接收」），adapter 无机会处理；不是「收到没回」 |
| P2 | 回复/推送里出现字面的 `[sticker:思考]` 文本 | 用户确认「不是一次出现」；代码层面有三条独立泄漏路径（见 §1.2） | 只要模型写出的标记没被解析成图片，就一定会以纯文本发出去；属于「必然漏」而非偶发 |

### 1.2 P2 的三条泄漏路径

| 路径 | 何时泄漏 | 现状 |
| --- | --- | --- |
| `StickerKit.parseReply` 未知参考名 | `pick()` 返回 `undefined` 时旧代码 `continue` 且**不推进游标**，标记被后面的文本段原样带走（`kit.ts` 旧 `parseReply`） | **P0 已修**：未命中标记直接丢弃并 warn，游标推进 |
| 表情服务关闭（`DAFEIYU_STICKER=0`）或初始化失败 | `adapter.ts` 只有 `this.sticker && /\[sticker:/.test(reply)` 才走表情路径，否则纯文本直发 | **P0 已修**：`sendReply` 出口统一 `stripStickerMarks` |
| 主动推送 / 控制口 | 日报推送、早安问候、定时提醒、`POST /internal/send-private` 都走 `sendPrivate()`，它只做 `toPlainText`，从不解析 `[sticker:]` | **P0 已修**：`sendPrivate` 出口统一 `stripStickerMarks` |

> 附带确认：`sendPrivate` 也是「主动推送计入会话历史」的入口（`adapter.ts` 注释里写明的不变量），所以补发/推送天然会往 `history` 追加 assistant 行——这次手工补发的回复正因此进了记忆。

## 2. 目标与非目标

**目标**

1. 任何出站文本都不可能把 `[sticker:…]` 当正文发出去（宁可少一个表情）。
2. 主人能在「漏回」时**一步补发**到指定 QQ 用户，且与正常回复享受同一套渲染、记账、审计。
3. 尽量缩小「重启窗口丢消息」的暴露面，并对已丢消息提供可查证据。

**非目标**

- 不做「任意 QQ 号群发」；不给模型（Agent 工具）开放任意收件人。
- 不做自动重放已丢消息（会变成机器人替主人擅自连发，需单独决策，见 §5.3）。
- 不改微信通道；表情库/表情站点本身不改。

## 3. 设计 A：统一出站渲染

### 3.1 出站点清点（改前）

| 出站点 | 代码 | 是否解析 `[sticker:]` | 是否记账 |
| --- | --- | --- | --- |
| 纯文本回复 | `adapter.sendReply` | 否（P0 后兜底剥离） | 由调用方记 |
| 表情混合回复 | `adapter.sendStickerReply` | 是（`parseReply`） | 由调用方记 |
| 主动推送 | `adapter.sendPrivate` | 否（P0 后兜底剥离） | assistant 行进 history |
| 图片 | `adapter.sendImage` | 不适用 | 由调用方记 |
| 控制口 | `control.ts` → `sendPrivate` | 否 | 无 |
| 面板动作 | `routes/actions.ts` → 控制口 | 否 | 面板审计 |

### 3.2 目标形态：`src/outbound.ts`

一个出口，所有发送方都走它：

```ts
export type OutboundSegment =
  | { kind: "text"; text: string }
  | { kind: "sticker"; ref: string; sticker: Sticker }
  | { kind: "image"; url: string };

export interface RenderOptions {
  sticker?: StickerService;     // 没配就只发文字
  allowSticker?: boolean;       // 日报/提醒这类长文本默认关
  maxLen?: number;              // 默认 800，splitForQQ
}

export interface RenderResult {
  segments: OutboundSegment[];
  dropped: string[];            // 解析不出来、被丢弃的 ref（用于观测）
}

export async function renderOutbound(text: string, opts?: RenderOptions): Promise<RenderResult>;
```

规则（按顺序）：

1. `toPlainText`（去 markdown）；
2. `allowSticker` 时按 `[sticker:REF]` 拆段；`parseReply` 未命中的 ref 进 `dropped`，**不留文本**；
3. 文本段 `splitForQQ`；每段再过一次 `stripStickerMarks`（防御解析器之外的畸形标记，如 `[sticker:a][sticker:b]`、超长 ref）；
4. 返回段序列，由 `deliver()` 统一发送 + 记账。

### 3.3 `deliver()`：唯一的发送 + 记账入口

```ts
export interface DeliveryRequest {
  channel: "qq";
  to: number;                    // 私聊收件人
  groupId?: number;              // 群聊（与 to 互斥）
  text: string;
  kind: "回复" | "补发" | "推送" | "问候" | "提醒" | "表情";
  allowSticker?: boolean;
  idempotencyKey?: string;
  recordQuestion?: { text: string; at: number };  // 仅补发用，见 §4.5
}

export interface DeliveryResult {
  ok: boolean;                   // 是否已交给连接
  queued?: boolean;              // 离线时进 outbox
  deduped?: boolean;
  deliveryId: string;
  rendered: RenderResult;
}
```

`deliver()` 内固定顺序：渲染 → 发送（`send_msg`/`send_private_msg`）→ `archive.appendChat` → `history.append`（+ 可选 `recordQuestion` 先插 user 行）→ `archive.recordDelivery` → 面板审计（由面板/控制口调用方补，或统一在此写 `data/panel/audit.jsonl`）→ outbox 状态更新。

### 3.4 P0 已落地的改动（本轮，已通过测试）

| 文件 | 改动 |
| --- | --- |
| `src/format.ts` | 新增 `stripStickerMarks()`：删除 `[sticker:REF]`（1–80 字、不跨行），并收敛残留空格；无标记时原样返回 |
| `src/nekowhale/kit.ts` | `parseReply` 未命中 ref 不再留在文本段：丢弃 + `log(warn)` + 推进游标 |
| `src/adapter.ts` | `sendReply` / `sendPrivate` / `sendStickerReply` 的文本段统一过 `stripStickerMarks`（三道出口兜底） |
| `test/format.test.ts` | +4 例：句中/首尾/多标记/普通方括号不受影响 |
| `test/sticker.test.ts`（新） | +4 例：未知 ref 不留标记、多个未知只删标记、可解析情绪词仍是表情段 |
| `test/adapter.test.ts` | +1 例：`sendReply` 收到未解析标记时文本已剥离 |

验证：`packages/dafeiyu-qq` 12 个测试文件 **158 项全绿**、`tsc --noEmit` 通过。

> ⚠️ 常驻的 `dafeiyu-qq` 进程仍在跑旧代码（未重启）。**下次重启后生效**；重启本身会再制造一次 §1.1 的窗口，因此建议按 §5.2 的顺序做，不要裸重启。

### 3.5 可观测性

- `renderOutbound` 返回 `dropped`，`deliver()` 打一条汇总日志：`[outbound] 丢弃表情标记 N 个：ref1, ref2`（同一分钟去重）；
- 面板健康区加一行「本周被丢弃的表情标记：N 次（最近：ref）」，为改人设/补词表提供依据；
- 判据：连续一周为 0 → 说明模型写出的 ref 都可解析；>10 次/天 → 应扩充 `meta/nekowhale.json` 的情绪词或收紧人设里的示例。

## 4. 设计 B：补发操作

### 4.1 为什么需要

本次补发是**临时把 `ownerQQ` 切成对方、发完再切回**做到的。它暴露了两个问题：

1. 危险：切换窗口内对方若发消息，会拿到「主人」身份（完整工具集）；
2. 不可复现：没有接口、没有审计、没有归档，下次还得手工抄一遍。

### 4.2 三个入口，同一条实现

| 入口 | 形态 | 适用 |
| --- | --- | --- |
| 控制口 | `POST /internal/backfill`（`X-Control-Token`） | 自动化、脚本、其他进程 |
| 面板 | 会话页选中一段私聊 → 「补发一条」按钮（sudo 票 + 审计） | 主人可视化操作 |
| CLI | `npm run qq:send -- --to <uid> --text "…" --key <可选>` | **DSH 里主人说「回一下」时直接调用**；也供 duty/脚本复用 |

CLI 只读 `data/qq/control-token.txt` 调控制口，不直接连 NapCat——这样「谁能补发」只有控制口一个判定点。

### 4.3 权限模型（新边界）

```jsonc
// data/qq/config.json 新增字段（QQ_CONFIG_KEYS 追加）
{
  "backfillAllowlist": []   // 允许补发的 QQ 号；空数组 = 只允许主人本人
}
```

- 主人（`ownerQQ`）永远可以补发（含发给自己）；
- 其他收件人**必须**在 `backfillAllowlist` 里，否则 `403`；
- 白名单只能由面板（sudo）或控制口（主人 token）改，Agent 工具改不了；
- 拒绝时统一返回 `403 {"error":"收件人不在补发白名单"}`，不泄露对方是否存在。
- **不提供**「按 QQ 号随便发」的接口；不做群发、不做列表发送。

### 4.4 请求 / 响应

`POST /internal/backfill`

```jsonc
{
  "to": <QQ号>,
  "text": "……",                       // ≤2000 字，必填
  "idempotencyKey": "optional",        // 不填则自动 = sha1(to + "\n" + text)
  "recordQuestion": {                  // 可选：把漏掉的问题补进上下文
    "text": "鱼儿，女性50岁，……",
    "at": "2026-12-02T14:51:00+08:00"
  },
  "note": "14:51 漏回，主人要求补发"    // 审计备注，不进聊天记录
}
```

成功：

```jsonc
{
  "ok": true,
  "delivered": true,
  "queued": false,
  "deduped": false,
  "to": <QQ号>,
  "deliveryId": "bf-20261202-185413-1",
  "rendered": { "segments": 3, "droppedStickers": [] }
}
```

错误码：

| 码 | 场景 |
| --- | --- |
| 400 | `text` 空/超长、`to` 非法、`recordQuestion` 格式错 |
| 401 | 缺/错 `X-Control-Token` |
| 403 | `to` 不在白名单（含 owner 以外的任何号） |
| 409 | 同 `idempotencyKey` 24h 内已发过 → 返回上一次结果（`deduped: true`，不重复发） |
| 503 | 无在线连接且 outbox 关闭 → 明确失败，不假装成功 |

### 4.5 记账（与正常回复一致，一处都不能少）

| 记录 | 内容 |
| --- | --- |
| `data/archive/deliveries/YYYY-MM-DD.jsonl` | `{kind:"补发", status, detail}` |
| `data/archive/chats/qq/YYYY-MM-DD.md` | `[HH:MM] 大肥鱼：<正文>`（真实发送时间） |
| `history`（逐字记忆） | `assistant` 行必写；给了 `recordQuestion` 时，先插一条 `user` 行（`backfilled: true`，`at` 用给定时间），保证「问 → 答」顺序正确，避免孤儿回复 |
| `data/qq/backfill.jsonl`（新台账） | `{id, at, to, key, chars, status, dropped, note}`，供幂等与审计 |
| 面板审计 | `{action:"qq.backfill", target:"qq:<uid>", detail:{chars, key}}`，**不存正文** |

`history.append` 需加可选时间戳参数（现状内部取 `now()`），供 `recordQuestion` 回填真实时间。

### 4.6 幂等

- key 默认 `sha1(to + "\n" + text)`，也可由调用方给；
- 24h 内同 key → 直接返回上次结果（`deduped: true`），不重复发送；
- 台账 `backfill.jsonl` 是唯一判定源（进程重启也不丢）；
- 手工改写文本（哪怕一个标点）就是新 key，允许重发——这是有意为之。

### 4.7 离线排队（outbox）

```text
pending ──连接恢复──> sending ──成功──> delivered
   │                       └──失败──> failed（重试 ≤5 次，TTL 24h）
   └──TTL 到期──> expired
```

- 文件：`data/qq/outbox.jsonl`（纯追加 + 状态行，或 sqlite 不引入，保持文件即库）；
- 触发：`sendPrivate` 无连接时 `deliver()` 写 pending；WS `connected` 事件后按时间顺序 flush；
- 控制口返回 `queued: true` 时，面板显示「已排队，上线后自动补发」；
- 上限：全局 ≤50 条、单收件人 ≤5 条，超出拒绝（防失控刷屏）。

### 4.8 与正常回复的边界

- 补发**不经过模型**：正文就是调用方给的；
- 不进群聊限流（补发只能是私聊）；
- 不触发摘要（`memory.maybeSummarize` 由正常回复路径触发；补发只追加逐字，摘要按周期自然覆盖）；
- 不影响 `bili-pushed.json`、`greetings-state.json` 等业务水位。

## 5. 设计 C：漏回的根因治理

### 5.1 事实边界

- NapCat 是**反向 WS 客户端**：adapter 不在监听（或刚连上还没就绪）时它自己重连（当前 3s 间隔），这段时间收到的消息**不会缓存**（15:08:59 两条只在 NapCat 日志里出现，adapter 无收包日志）；
- 所以「消息丢失」无法由 adapter 事后补收，只能**缩小窗口**或**另找证据源**。

### 5.2 三层措施

| 措施 | 做什么 | 能接住什么 | 成本 | 建议 |
| --- | --- | --- | --- | --- |
| a. 启动门控 | launcher 顺序固定：起 adapter → 轮询 `/internal/health` 直到 `ok:true` → 再拉起 NapCat；NapCat `reconnectInterval` 3000 → 1000ms | 自己重启时不再制造窗口 | 低 | **做** |
| b. inbound 缓冲 | 收到消息先落 `data/qq/inbound/<message_id>.json`（received），处理完删除；启动时扫到 pending（≤30 分钟）重放（按 `message_id` 去重） | 「收到了但进程崩/处理失败」 | 中 | **做** |
| c. 对账提示 | 启动 60s 后用 NapCat 本地消息库/日志反查最近 30 分钟私聊，与 `memory/qq/*.jsonl` 比对，生成「疑似漏回」清单 | 已彻底丢失的消息（只能提示，不能自动回） | 中高 | 作为面板诊断项，P4 再做 |

> 明确不做：自动重放已丢消息并调用模型自动回复。理由：延迟回复 + 机器人替主人擅自开腔，两个风险都不小；漏回应由主人一键补发（§4），面板只负责把「哪几条漏了」摆出来。

### 5.3 本次重启的处置

- P0 修复已进代码，但**没有重启常驻进程**（避免立刻再造一个 15:08 窗口）；
- 下次因其他原因重启时，按 a 的顺序执行：先 adapter 后 NapCat；
- 若主人要求立刻生效：先停 NapCat → 停 adapter → 起 adapter（等 health）→ 起 NapCat，窗口从「不可控数秒」压到「零」（NapCat 不在线期间消息由 QQ 客户端侧暂存，登录后会补推）。

## 6. 数据与兼容

| 项 | 变更 |
| --- | --- |
| `data/qq/config.json` | 新增 `backfillAllowlist: number[]`（`QQ_CONFIG_KEYS` 追加，面板「账号 → QQ 通道」表单 +1 项） |
| `data/qq/backfill.jsonl` | 新文件（台账） |
| `data/qq/outbox.jsonl` | 新文件（离线队列） |
| `data/qq/inbound/` | 新目录（inbound 缓冲，P3） |
| `/internal/send-private` | **保留**（面板「给主人留言」在用），内部改为复用 `deliver()`：带记账、带标记剥离 |
| 旧行为 | 不变；`sendPrivate` 仍然「离线返回 false」语义不变，只是多一个 outbox 分支（默认关闭，`DAFEIYU_QQ_OUTBOX=1` 打开） |

## 7. 测试计划

| 用例 | 断言 | 层次 |
| --- | --- | --- |
| `parseReply` 未知 ref | 文本段不含 `[sticker:`，正文顺序不变 | 单测（已加） |
| `stripStickerMarks` | 句中/首尾/多标记/普通方括号 | 单测（已加） |
| `sendReply` 收到标记 | 出站 payload 是剥离后的文本 | 单测（已加） |
| `renderOutbound` 六组 | 有/无表情服务 × 可解析/不可解析 × 长文本 | 单测 |
| 补发成功 | delivery/archive/history/audit 四类记录都写 | 单测（fake ws + temp dir） |
| 补发白名单 | 非白名单 403 且没有任何发送/记账 | 单测 |
| 幂等 | 同 key 第二次 `deduped:true`，发送次数不变 | 单测 |
| 离线排队 | `ok:false, queued:true`；连接恢复后按序 flush | 单测 |
| 真机补发 | 主人对一个白名单用户补发 → QQ 实收、归档可查 | 实机 |

回归：`packages/dafeiyu-qq` 现有 158 项 + `tsc --noEmit`。

## 8. 落地顺序

| 阶段 | 内容 | 状态 |
| --- | --- | --- |
| P0 | 标记剥离（三出口）+ `parseReply` 修复 + 单测 | **已完成**（2026-12-02，含单测） |
| P1 | `backfill.ts` + `/internal/send`（多收件人、白名单判定、幂等台账、四类记账、补记问题）；`send-cli.ts` + `npm run send`；漏回 `missed.ts` + `/internal/missed`、`/internal/answer-missed`（限量 2/5 条、同一人 1 小时 1 条、间隔 20s） | **已完成**（代码 + 10 个新单测；重启后生效） |
| P2 | 面板「发消息」（收件人多选/组合、默认主人）与「漏回补答」按钮 | **已完成**（2026-12-02，面板已重启） |
| P3 | **启动后一次性补答**：每次启动只扫一次，窗口 = 上次进程停止 → 本次启动（靠每分钟心跳定位；没有心跳记录时回看 30 分钟，最长 6 小时），最多 2 条；同一人 1 小时 ≤1、间隔 20s；不做定时扫描、不做全量扫描；`DAFEIYU_QQ_AUTO_MISSED=0` 关闭 | **已完成** |
| P3b | outbox 离线队列 + 入站缓冲重放 | 待实施 |
| P4 | launcher 启动门控 + 面板「疑似漏回」对账 | 待实施（漏回清单已可查，见 P1） |

### 8.1 P1 实现清单（2026-12-02）

| 文件 | 内容 |
| --- | --- |
| `src/config.ts` | 新增 `sendAllowlist: number[]`（`QQ_CONFIG_KEYS`、env `DAFEIYU_QQ_SEND_ALLOWLIST`、上限 50） |
| `src/history.ts` | `append()` 支持 `{ at, backfilled }`；补记行读回仍带 `backfilled` 标记 |
| `src/backfill.ts` | `sendMessage()`：收件人判定（主人 / 白名单 / 已有私聊往来）、正文渲染（纯文本 + 剥标记）、幂等台账 `data/qq/backfill.jsonl`、deliveries + chats + 逐字记忆、可选 `recordQuestion` 补记 |
| `src/missed.ts` | 从 NapCat 日志与逐字记忆做差集得「疑似漏回」；`MissedService.answer()` 走正常回复链路 + 限量（单次 ≤5、同人 1 小时 ≤1、间隔 20s） |
| `src/control.ts` | 新增 `POST /internal/send`、`GET /internal/missed`、`POST /internal/answer-missed`；未配置处理器时如实 501 |
| `src/send-cli.ts` + `package.json` | `npm run send -- --to … --text … [--question …] [--at …]`；`--missed` / `--answer-missed N` 只读与补答 |
| `test/backfill.test.ts`、`test/missed.test.ts`、`test/control-send.test.ts` | 收件人/幂等/补记/离线、日志差集/限量、控制口路由与 501，共 10+ 用例 |

### 8.2 P2 实现清单（2026-12-02，面板）

| 文件 | 内容 |
| --- | --- |
| `packages/dafeiyu-panel/src/routes/qq-messages.ts` | 四个面板路由：`GET /api/qq/contacts`（记忆目录私聊号 + 主人号）、`POST /api/qq/send`（sudo，代理 `/internal/send`，状态码/JSON 原样透传）、`GET /api/qq/missed`、`POST /api/qq/answer-missed`（sudo） |
| `packages/dafeiyu-panel/src/server.ts` | 注册上述路由；`send` / `answer-missed` 进 `SUDO_ROUTES` |
| `packages/dafeiyu-panel/web/src/views/AccountView.tsx` | 「发消息」卡：**主人默认勾选**、联系人多选（可组合）、手动输入合并去重、2000 字计数、逐收件人结果 |
| `packages/dafeiyu-panel/web/src/views/ConversationsView.tsx` | 「漏回消息」卡：列出疑似漏回 + 「补答（最多 2 条）」按钮（sudo） |
| `packages/dafeiyu-panel/test/qq-messages.test.ts` | 8 个用例（联系人扫描、收件人/正文校验、上游透传、缺令牌降级、审计） |
| 验证 | 面板 `16 文件 195 项单测全绿`、`typecheck`、`typecheck:web`、`build:web` 均通过；重启后面板 `8790` 的 `/api/qq/*` 已注册（未登录 401 而非 404） |

## 9. 风险与取舍

| 风险 | 说明 | 缓解 |
| --- | --- | --- |
| 补发被滥用 | 一旦有接口，就可能被拿去发不该发的话 | owner-only + 白名单 + 幂等 + 审计；不给 Agent 工具 |
| 补发污染上下文 | 补记的 user 行可能被摘要当成新事实 | 只写逐字历史，打 `backfilled: true`；不进摘要触发 |
| outbox 重试重复发 | 连接抖动时容易双发 | 每条带 `deliveryId`，NapCat 侧无回执时以「发送动作已写入 WS」为准，最多重试 5 次并记录 |
| 启动门控拖慢启动 | 多一次 health 轮询 | 超时 30s 兜底，失败照常启 NapCat 并记日志 |
| 标记剥离误伤 | 正文里真有 `[sticker:xxx]` 字样 | 概率极低；只在出站层剥离，归档/记忆仍保留原文 |

## 10. 待主人决定

1. **`backfillAllowlist` 默认值**：留空（只有主人，最保守）还是自动把「有过私聊往来」的人都加进去？
2. **补发时是否自动补记问题行**（`recordQuestion`）：补了上下文更完整，但会往记忆里插一条非实时消息；默认开还是默认关？
3. **是否要 P3 的自动重放 / P4 的对账提示**：前者会带来「延迟回复」，后者只读不自动回；要不要都做？
