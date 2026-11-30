# 大肥鱼控制面板重写实施计划

- 日期：2026-11-29
- 对应设计：[2026-11-29-dafeiyu-panel-rewrite-design.md](../specs/2026-11-29-dafeiyu-panel-rewrite-design.md)
- 状态：**执行中** —— R-1 ✔ / R0 ✔（收口为「保留安全内核、增量演进」）/ R1 ✔ / R2 ✔（代码+单测落地，实机待验）/ R3 ✔ / R4 ✔ / R5 ✔ / R6 ✔ / **R7 进行中**。2026-11-29 复跑：面板 14 文件 **174 项**单测全绿（另 QQ 包 10 文件 124 项）、`typecheck` 与 `typecheck:web` 通过、`build:web` 43 modules 产出 `index-DZbSU0ud.js`、后端 `dependencies` 为空。晚些追加的三块**代码 + 单测已落地**：「面板显示 B 站内容 / 面板配关键词」「QQ 会话粒度改每群一份 + 记忆沉淀（设计 §6.5）」。面板后端与 QQ 侧**均已带同值令牌重启生效**（旧 19:26 非 watch PID 31764 已停）：新路由 `/api/bili/report`、`/api/bili/watched` 与 `keywords` list 写面在 8790 实测 200 / 新 400 文案，`parseKey` 群级分支与 QQ 群聊改造亦生效（见留痕 §4.16）。
- 交付状态以 [项目主清单](../../project-checklist.md) 为准。本文件描述执行顺序、产出物与验收门槛；下方各阶段「完成判据」是否达成以主清单证据为准。

## 0. 执行原则

1. **先地基后功能**：R0 的十二条安全不变量（设计 §2）不通过，不写任何功能代码。
2. **等价覆盖前置**：R0 结束时新测试套件必须覆盖旧 119 项测试守住的全部不变量；做不到就保留后端、不硬推。**R0 结论（2026-11-29）：不改后端，收口为「保留安全内核、增量演进」——见设计 §0.7。**
3. **每阶段可独立验收**：每阶段结束跑 typecheck + 单测 + 该阶段门槛，不通过不进下一阶段。
4. **只读先行**：写面（R3）在只读链路稳定后才开。
5. **零运行时依赖**：后端 `dependencies` 保持为空。
6. **不自动提交**：所有改动留在工作区，由用户决定是否 commit。
7. **不伪报**：上游不可达、动作未落地，一律如实展示，不写「已完成」。

## 1. 端口与出站白名单（锁定）

| 用途 | 端口 | 绑定 | 备注 |
| --- | --- | --- | --- |
| 面板 | 8790 | `127.0.0.1` | `DAFEIYU_PANEL_HOST` 只接受回环字面量 |
| QQ 内部控制口 | 8081 | `127.0.0.1` | 缺 `DAFEIYU_QQ_CONTROL_TOKEN` 不启；**面板与 QQ 两边必须配同一值** |
| QQ 反向 WS | 8080 | `127.0.0.1` | 既有，不改 |
| DSH Web / B 站 API | 3080 | `127.0.0.1` | 只读调用 |
| router（模型） | 8787 | `127.0.0.1` | **新增白名单**，仅供人设提案调模型 |
| NapCat WebUI | 6099 | `127.0.0.1` | 仅 R5 核对后决定是否代理 |

---

## R-1 独立快修：B 站日报跑通（不依赖重写，先做）

**为什么先做**：这是真实故障，且与面板重写完全解耦，早做早有价值。

**根因（已查明）**

1. 值班那一轮 `NO_ADAPTER: no adapter registered for provider "qwen-token-plan-individual-cn"`——
   [headless-overlay.yml](../../../.dsh/bili-duty/headless-overlay.yml) 把 `agent-default-model` 钉在了一个**只在 web profile 注册过**的 provider 上，而 headless profile 没注册它。
2. 推送桥没起：`DAFEIYU_BILI_PUSH_UID` 为空 → [cli.ts](../../../packages/dafeiyu-qq/src/cli.ts#L86-L111) 的 `if (pushUid > 0)` 整段跳过。（**已过时**：2026-11-29 契约改造后为 `biliPushEnabled` + `biliPushTargets`，空数组 = 跟随 `ownerQQ`，旧 env 变量移除）

**产出**

- 在 [headless/cordis.patch.yml](../../../.dsh/profiles/headless/cordis.patch.yml) 补注册 `qwen-token-plan-individual-cn`（镜像 web 的三个模型；凭证 `QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY` 已在 `.dsh/.credentials.yaml`）。
- 说明为何不改 overlay：overlay 由插件每次按「DSH Web 当前选中模型」现生成，改文件会被下次覆盖——**必须让 headless 把 web 可能选中的 provider 都注册上**。

**验收**

- 手工跑一轮，`out/<date>.md` 不再出现 `NO_ADAPTER`，退出码 0。
- 若仍 `picked:0`，单独排查关键词/时段（**不得**把「跑不起来」和「没捞到条目」混为一谈）。

**完成判据**：一轮真实产出正常报告。

---

## R0 地基：新后端骨架 + 安全不变量 + 等价测试套件

**产出**

- 新 `packages/dafeiyu-panel`（后端）：回环绑定校验、四道闸中间件、会话 Cookie、scrypt 凭据、链式哈希审计、`loopbackFetch` 白名单（3080/8081/8787）、静态服务、统一错误形状。
- 新测试套件：设计 §2 的 S1–S12 **逐条**有单测。
- 前端暂用现有 dist 或最小占位页，保证 `/api/*` 可验收。

**验收阈值**

| 检查 | 门槛 |
| --- | --- |
| 单测 | 全绿，且 S1–S12 各有至少 1 条用例 |
| typecheck | 通过 |
| 依赖 | 后端 `dependencies` 为空 |
| 行为等价 | 与旧实现同样输入下，四道闸判定结果一致（可用旧套件用例作对照集） |

**完成判据**：不变量全覆盖 + 全绿。

**R0 结论（2026-11-29，收口）**：回退触发条件成立——现有后端已零运行时依赖，S1–S12 中 **11 条**被 **10 文件 / 119 项测试**锁住（唯一缺口 S7 是 R3 待新增），因此**不改后端**，本计划自 R1 起收口为「保留安全内核、增量演进」：只重构路由 / IA 层，把工时投到 R1–R6 的真功能。S1–S12 覆盖矩阵见设计 §0.7。

---

## R1 只读可观测 + 总览聚合

**产出**

- `GET /api/overview`、`GET /api/bili/status`、`GET /api/qq/state`、`GET /api/diagnostics/qq`、`GET /api/archive/*`、`GET /api/logs/*`。
- 上游不可达统一返回 `{ok:false, reachable, configured, error, at}`，永不抛给用户。

**QQ 侧**

- 确认控制口已起（`DAFEIYU_QQ_CONTROL_TOKEN` 两边同值），否则面板如实显示「未配置」。

**验收**

- 面板读到的 B站/QQ 状态与直接 curl 3080 / 8081 一致。
- 停 NapCat → 面板显示离线与证据，**不生成结论**。
- QQ 控制口无 token → 401；`send-private` 收件人非主人 → 403。

**完成判据**：只读链路端到端可看；无写面代码。

---

## R2 QQ 侧：会话落盘 / 记忆 / 上下文 / 图片带上下文

**产出（`packages/dafeiyu-qq`）**

- `history.ts`：落盘 `data/memory/qq/<key>.jsonl` + TTL 清理（默认 10 天）。
- 新增 `memory.ts`：L1 段摘要 → L2 会话摘要的分级压缩，摘要永久保留。
- `adapter.ts`：上下文前缀改为「人设 + 语气片段 → 长期摘要 → 最近逐字」。
- `adapter.ts`：`handleVision` 复用同一套前缀构造（**带 past**）——这是「图片结合上下文」的落地。
- 控制口 `control.ts` + `cli.ts`：运行时配置落 `data/qq/config.json`（主人 QQ、群白名单、推送 UID），env 作兜底；新增 reload。

**验收**

- 发图且前文有语境 → 回复体现上下文（对照：改动前只描述图）。
- 摘要文件生成且被注入；超过 TTL 的行被清理。
- 改 `data/qq/config.json` → reload 后生效，不重启进程。

**完成判据**：上下文与记忆端到端可验证；单测覆盖 TTL、分级压缩、图片带上下文。

---

## R3 写面 + 二次密码（sudo）

**产出**

- `POST /api/auth/sudo`：用面板密码换短时票（TTL ≤ 5 分钟）。
- 全部敏感写路由加 sudo 闸（设计 §4 的 `sudo` 列）。
- `POST /api/account/qq`（主人 QQ / 群白名单 / 推送 UID）、`POST /api/account/bili`、`POST /api/bili/config`、`POST /api/bili/run`、`POST /api/qq/send-owner`、风格写面。
- 每次写入落审计（before/after）；`DAFEIYU_QQ_OWNER_ID` 的写入单独高亮显示。
- 保持 S12：`pythonPath` / `dshBin` / `headlessProfile` / `workspace` 永久只读。

**验收**

- 无 sudo → 403；错密码 → 401；票过期 → 403。
- 改主人 QQ 号 → `data/qq/config.json` 变化 + 审计含 before/after + 生效。
- 注入未知字段 → 400 且无副作用。

**完成判据**：写面全绿；审计链可校验。

---

## R4 人设提案流

**产出**

- `GET /api/persona`（含段落结构与 immutable 标记）、`POST /api/persona/propose`、`POST /api/persona/apply`、`POST /api/persona/rollback`、`GET /api/persona/history`。
- 段落元数据：标记 immutable 段（如「不索要 token/钱」「只在记录证明后才说已完成」）。
- `config/persona/history/` 版本目录。
- 人设真源定为 [dafeiyu.persona.md](../../../config/persona/dafeiyu.persona.md)；B站值班副本由同步步骤生成，面板提示是否落后。

**验收（对应设计 §5.3 P1–P6）**

- propose 不落盘（文件 mtime 不变）。
- diff 触碰 immutable → 拒绝且给出理由。
- 篡改后 apply → 409。
- apply → rollback → 内容回到上一版。
- 无 sudo apply → 403。

**完成判据**：六条硬约束逐条有单测。

---

## R5 QQ 一键重登

**前置**：先完成设计 §9 R-3 的 **NEEDS CHECK**——读 `napcat-shell/static/assets/qq_login-*.js` / `web_login-*.js` 确认 WebUI 的 HTTP 接口与鉴权，确认能否不代理整个管理面就完成重登。

**产出（视核对结论二选一）**

- 若 NapCat 有可编程接口：面板代理该接口，模式与 B站扫码重登一致（`start` 起一轮 + `poll` 轮询），限流 + 审计。
- 若只能代理 WebUI：面板退化为「展示掉线与二维码位置 + 打开本机 6099」，**不代理管理面**（安全优先），并如实说明这是降级。

**验收**

- 断线 → 面板可见证据 → 一键重登 → 恢复在线（或如实显示降级路径）。
- 未授权调用 → 403。

**完成判据**：用户能在纯面板内完成重登，或明确知道为何只能降级。

---

## R6 前端重做（新 IA）

**产出**

- 按设计 §3 的六个导航重做前端（React 18 + Vite 5 不变）。
- 登录页 → 首次设密码 / 之后登录；敏感操作前弹 sudo 密码框。
- 人设页：全文分段展示 + immutable 标记 + 提案 diff 对照（采纳/放弃/再改一版）+ 版本历史。
- 对话页：会话列表 → 单会话（最近对话 / 记忆摘要 / 态度滑杆）。
- 值守页 + 账号页 + 设置页。

**验收**

- 浏览器实测全流程：设密码 → 登录 → 六页可用 → sudo 生效 → 锁定后需重输密码。
- 每个页面首屏只回答一个问题（设计 §3 约束）。
- `build:web` 通过；`typecheck:web` 通过。

**完成判据**：六页全部落地，无「功能在旧版有、新版没有」的落差（对照旧 4 个 view 逐项核对）。

---

## R7 端到端验收与文档同步

**验收（对应设计 §10）**

1. 单测全绿 + S1–S12 逐条有覆盖（含 R3 新增的 S7 sudo）。
2. `typecheck` / `typecheck:web` / `build:web` 通过。
3. 后端 `dependencies` 为空。
4. 浏览器全流程通过。
5. 端到端：QQ 发图体现上下文；B站日报本轮成功；记忆摘要可见。
6. 文档同步：设计、计划、[panel-guide.md](../../panel-guide.md)、[project-checklist.md](../../project-checklist.md)。

**完成判据**：六条全部成立。

---

## 附：阶段依赖

```
R-1 (独立)
R0 ──▶ R1 ──▶ R2 ──▶ R3 ──▶ R4 ──▶ R6 ──▶ R7
                              R5 ──┘（依赖 R3 的 sudo 与 R-3 核对结论）
```
