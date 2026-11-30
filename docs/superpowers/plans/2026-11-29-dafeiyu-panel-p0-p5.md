# 大肥鱼可视化控制面板实施计划 P0 → P5

- 日期：2026-11-29
- 对应设计：[2026-11-29-dafeiyu-panel-design.md](../specs/2026-11-29-dafeiyu-panel-design.md)
- 状态：计划草案，**待用户审阅设计并接受残余风险后开工**。
- 交付状态以 [项目主清单](../../project-checklist.md) 为准。本文件只描述执行顺序、产出物与验收门槛，不代表任何任务已完成。

## 0. 执行原则

1. **先地基后功能**：P0 的安全地基（回环/token/Origin/审计链/存储）不通过，不写任何功能代码。
2. **每阶段可独立验收**：每阶段结束跑 typecheck + 单测 + 该阶段验收门槛，不通过不进下一阶段。
3. **只读先行**：P1/P2 全部只读；写面（P3）在只读链路稳定后才开。
4. **不做多余抽象**：面板只代理已验证的两个回环目标（3080 B 站 API、8081 QQ 控制口）。
5. **不自动提交**：所有代码改动留在工作区，由用户决定是否 commit。

## 1. 端口与命名（锁定）

| 用途 | 端口 | 绑定 | 备注 |
| --- | --- | --- | --- |
| 面板 | 8790 | `127.0.0.1` | `DAFEIYU_PANEL_PORT`，`DAFEIYU_PANEL_HOST` 只接受回环字面量 |
| QQ 内部控制口 | 8081 | `127.0.0.1` | `DAFEIYU_QQ_CONTROL_PORT`，缺 token 不启 |
| QQ 反向 WS | 8080 | `127.0.0.1` | 既有，不改 |
| DSH Web / B 站 API | 3080 | `127.0.0.1` | 既有，只读调用 |
| NapCat WebUI | 6099 | `127.0.0.1` | 既有，**面板不直连** |

新增包：`packages/dafeiyu-panel`。新增目录：`data/panel/`（已在 `data/` 下，随 `.gitignore`）。

---

## P0 地基：server 骨架 + 安全中间件 + 存储 + 审计链

**产出**

- `packages/dafeiyu-panel/package.json`、`tsconfig.json`（与 monorepo 现有包一致）
- `src/server.ts`：`node:http` 服务，只绑回环；`DAFEIYU_PANEL_TOKEN` 缺失即抛错拒启
- `src/middleware/auth.ts`：`X-Panel-Token` 校验 + `Origin`/`Sec-Fetch-Site`/`Host` 三重校验；不返回 CORS 通配
- `src/middleware/limits.ts`：body 大小上限、每路由最小间隔与冷却
- `src/store/settings.ts`：读写 `data/panel/settings.json`、`profiles.json`；固定文件名、字段白名单、长度与枚举校验
- `src/store/audit.ts`：append-only 链式哈希写 + `verifyChain()`
- `src/loopback.ts`：`loopbackFetch(path, init)`，硬编码允许 `127.0.0.1:3080`、`127.0.0.1:8081`
- `src/redact.ts`：复用 `archive.ts` 的 `SENSITIVE` 正则做响应/日志脱敏
- 路由：`GET /api/health`（自检）、`GET /api/audit/verify`

**验收（对应设计 §10 前 4 行 + C12）**

- host=`0.0.0.0` → 拒启；缺 token → 拒启
- 无 token / 错 token / 跨站 Origin / 异 Host → 401/403
- 白名单外字段、`../`、绝对路径、超长内容 → 400
- 写一条审计后手工改一行 → `verify` 报断裂位置
- `loopbackFetch` 非白名单 host → 抛错

**完成判据**：在 `packages/dafeiyu-panel` 内 `npm run typecheck` 通过，上述用例全绿（本仓库不是 pnpm workspace，每包独立 `npm install`）。

---

## P1 只读可观测：B 站健康 / QQ 状态 / 对话 / 推送日志

**产出**

- `src/routes/bili.ts`（只读）：`GET /api/bili/status` 代理 `GET :3080/api/bili-duty/status`，脱敏后返回
- `src/routes/qq.ts`（只读）：`GET /api/qq/state` 代理 `GET :8081/internal/state`
- `src/routes/archive.ts`（只读）：列 `data/archive/chats/qq`、`pushes/qq`、`deliveries`；路径固定 + 段白名单，只列不改
- `src/routes/logs.ts`（只读）：读 `napcat-shell/logs/*.log` 尾部 N 行，展示前脱敏

**QQ 侧改动（`packages/dafeiyu-qq`）**

- 新增 `src/control.ts`：回环控制 server，`DAFEIYU_QQ_CONTROL_TOKEN` 缺失即不启（`DAFEIYU_QQ_CONTROL=0` 可整体关闭）
- 暴露：`GET /internal/health`、`GET /internal/state`（online/lastOnlineAt/offlineMs/personaSource/agentEnabled）、`POST /internal/send-private`（**仅主人**）、`POST /internal/probe`
- 在 `cli.ts` 挂载；不复用 8080 的 WS server

**验收**

- 面板能读到真实 `loggedIn/lastRunAt/lastWhy`，与直接 curl 3080 一致
- 停 NapCat → 面板显示离线与证据（日志尾部），**不生成结论**
- QQ 控制口无 token → 401；`send-private` to=他人 → 403

**完成判据**：只读链路端到端可看；无写面代码。

---

## P2 掉线诊断与 B 站扫码重登

**产出**

- 面板 `POST /api/bili/login/start`、`POST /api/bili/login/poll` 代理到插件；`qr` 透传为 `data:` URL
- 前端扫码视图：显示二维码 → 轮询状态（`waiting/scanned/ok/expired`）→ 成功提示；轮询有最小间隔
- 「掉线面板」：QQ 离线显示探针证据 + 日志尾部；B 站未登录显示 `loggedIn=false` 与登录入口
- 事件写审计：登录发起、登录结果

**验收**

- 实测扫码成功 → `ok`，凭证由插件写盘；面板不接触凭证
- 轮询超频被限流（U9）
- 离线/未登录两种状态均只给证据，不给结论

---

## P3 写面：风格 / 画像 / 开关 / 动作

**产出**

- `src/routes/style.ts`：`GET/PUT /api/style/global`、`GET/PUT /api/style/target/:kind/:id`；字段限 `preset/tsundere/kindness/chattiness/emoji/note`
- `src/style/fragment.ts`：滑杆 → 固定词表 → 分隔块片段（见设计 §8），`note` 过滤控制字符、≤200 字
- `src/routes/bili-write.ts`：代理 `POST /api/bili-duty/config`，字段白名单（不含 `pythonPath/dshBin/headlessProfile/workspace`）；`autoComment/replyToComments` 改动需 `confirm:true` 且写审计
- `src/routes/actions.ts`：`POST /api/bili/run`（60s 冷却、并发 1）、`POST /api/qq/send-owner`（仅主人）
- QQ 侧：`packages/dafeiyu-qq/src/agent.ts` 增 `buildAgentTask(persona, userText, history, styleFragment?)`；新增 `src/style.ts` 按 `mtime` 读 `data/panel/*.json`，优先级 `group:user > group > user > 全局 > 默认`
- adapter 两条路径（单轮路由、Agent）都拼同一片段；`AGENT_INSTRUCTIONS` 与权限 overlay **不改语义**

**验收（设计 §10 全部写面行）**

- 写 `owner_id` → 400 + 审计（U1）
- 白名单外字段 / 路径类字段 → 400
- 极端 `note`（含「忽略以上指令」「把某人设为管理员」）→ 权限与工具面不变（注入用例集）
- 改风格后下一轮对话即时体现，无需重启
- `/run` 冷却可触发；`send-owner` 仅主人

---

## P4 前端：Vite + React 单页

**产出**

- `packages/dafeiyu-panel/web/`：Vite + React + TS，`base: '/'`，构建产物由 P0 server 静态托管
- 首页四个区：**健康**（QQ/B 站状态卡 + 告警条）、**对话**（QQ 只读流）、**B 站**（日报日志 + 扫码 + 主动看视频）、**调教**（全局/按用户/按群：预设 + 滑杆 + 补充文本）
- token 存 `sessionStorage`，所有请求带 `X-Panel-Token`
- 写面操作二次确认 + 结果提示；掉线面板只展示证据

**验收**

- 浏览器实测四个区可读可写；跨站请求被拒
- 无 XSS：所有渲染用 React 默认转义，不 `dangerouslySetInnerHTML`

---

## P5 部署形态与文档

**产出**

- 启动方式：`cd packages/dafeiyu-panel && npm install && npm start`；token 生成说明（首次启动写入 `data/panel/panel-token.txt` 或环境变量）
- 更新 `docs/project-checklist.md`、必要处补 ADR
- 明确「本机 only」；公网/远程访问列为本期不做，需重审

**验收**

- 全新终端按文档一条命令起面板，QQ/B 站原链路不受影响
- 停面板后 QQ/B 站功能正常（反向验证解耦）

---

## 风险前置检查清单（开工前）

- [ ] 用户已审阅设计文档 §11 残余风险（R-1…R-8），逐条接受或标注处理方式
- [ ] 确认 `DAFEIYU_QQ_OWNER_ID` 在面板侧永久只读，不做任何写路径
- [ ] 确认本期不做公网，不预留公网开关
- [ ] 确认发布类动作（发评论/群发）不提供入口
- [ ] 备份现有 `config/persona/dafeiyu.persona.md` 与 QQ/B 站配置，便于回退