# 大肥鱼（DaFeiYu）设计文档

- 状态：已评审通过（v2，按用户反馈修订：两层路由 + 可换供应商）
- 日期：2026-11-28
- 作者：Trae + 谨旸
- 关联背景：DeepSeek Harness（DSH）插件生态下「大肥鱼」现象的二次自研

> 本文是原始需求与目标架构，不是当前交付清单。2026-11-28 已重新核对 R1–R7，实际代码、运行证据和未完成项见 [项目主清单](../../project-checklist.md)。后续原生复用、搜索、归档与图片范围以该清单链接的获批增补为准；保留本文原始目标，不把规划拓扑当作已运行事实。

---

## 1. 背景与目标

2026 年 DeepSeek 开源了 Agent 运行环境 **DSH（DeepSeek Harness，`@deepseek-ai/dsh`）**，采用 Cordis「一切皆插件」架构；随后 B 站出现大量被称为「蓝色大肥鱼」的 AI 人格账号，围绕其衍生出多种同名插件（屏蔽脚本、桌宠、主题、鱼社等）。

本项目不复刻其中任一插件，而是**自研一条属于自己的「大肥鱼」**——一个可长期在线、多渠道接入、使用自有模型 API 的个人 AI 智能体。

## 2. 需求（原始诉求 → 拆解）

用户原话诉求：

1. 能实现 QQ、微信聊天
2. 能浏览 B 站
3. 能在本地和我对话
4. 后期（若当前可做到更好）关机时能在我的服务器上自行运行
5. 我有自己的 API，不一定全用别人的，可以自己写

拆解为可验证需求：

| 编号 | 需求 | 验收标准 |
|---|---|---|
| R1 | QQ 通道 | 私聊与群 @ 均能触发，Agent 回复经 QQ 发回 |
| R2 | 微信通道 | 预留适配器接口，一期不接个人微信 |
| R3 | B 站能力 | 能搜索/读取视频信息与评论，可产出日报 |
| R4 | 本地对话 | 在本机通过 Web UI / CLI 与大肥鱼对话 |
| R5 | 服务器常驻 | 部署到 Linux 服务器，本地关机后仍在线 |
| R6 | 自有 API + 两层路由 + 可换供应商 | 简单问题走自备免费模型；复杂/需一致性走千问（可择 DeepSeek）；**供应商来源可配置替换，换源不改代码** |
| R7 | 文档留痕 | 全程留档，可随时查验 |

## 3. 非目标（Non-Goals）

- 不做「大肥鱼清除/屏蔽」类工具（那是别人的方向）。
- 一期不接**个人微信**（无官方接口，违反 ToS 且有封号风险）。
- 不做商业化、不做多租户；面向单用户个人使用。
- 不在本设计内做 UI 重绘；本地对话复用 DSH 自带 Web UI。

## 4. 关键前置结论（已核实）

- DSH 当前为**开发者预览**（`0.2.1-rc.2`，2026-10），接口可能不兼容；安装可用 `npx @deepseek-ai/dsh web`，Web UI 默认 `127.0.0.1:3080`。
- DSH 模型层支持 DeepSeek / Anthropic / OpenAI / **自定义 OpenAI 兼容端点**，Key 存 `$DSH_HOME/.env`（0600）或 Settings→Models。
- 插件以 npm 包声明 `dsh.bundle`，通过 `dsh plugin --profile <p> add <pkg>` 装入 profile；配置有多级叠加（bundle 层 < 用户 `cordis.patch.yml` < CLI `--patch`）。
- 生态既有模式：插件宿主**另起一个 headless `dsh` 子进程**跑任务（见 dsh-bili-scroll 的 `bili-duty` profile）。本项目 QQ 通道派发将优先复用该模式。
- QQ 侧用 **NapCat（headless NTQQ）+ OneBot v11 反向 WebSocket**。NapCat WebUI 默认端口 6099。

> 标注「待实测」的条目：DSH 宿主插件能否直接调用进程内会话服务、长驻 profile 的推荐形态。MVP1 阶段实测确认并回填本文档。

## 5. 总体架构

**一句话**：大肥鱼 = 一个 DSH profile（`dafeiyu`）+ 自研 Cordis 插件组；本地用 DSH Web UI 对话，远端由通道插件把消息送进 Agent 再发回；整机部署在 Linux 服务器常驻。

```
┌──────────────────── 大肥鱼 (DSH profile: dafeiyu) ────────────────────┐
│ 通道层  dafeiyu-qq (OneBot v11 宿主插件)   dafeiyu-wechat(预留)  Web UI │
│          └ 收消息 → 过滤 → 派发 → 取回复 → 回消息                        │
│ 能力层  dafeiyu-bili (B站工具)   dafeiyu-persona (人设+记忆风格)         │
│ 调度层  dafeiyu-router (模型两层路由 + 可换供应商)                       │
│ 核心层  DSH base：会话 / 工具调用 / 记忆 / 任务调度                       │
└───────────────────────────────────────────────────────────────────────┘
       ▲ 反向WS(OneBot)                 ▲ SSH 隧道 / 本地
  NapCat(Docker) ⇄ QQ              你(浏览器 / CLI)
```

## 6. 组件与职责

### 6.1 核心层（复用 DSH base，不自研）
会话、工具调用、记忆、任务调度、模型适配均由 DSH base 提供。我们只做配置与人设。

### 6.2 `dafeiyu-router`（模型两层路由 + 可换供应商）— 自研

- **职责**：为每次请求选择「模型层级」与「具体供应商」；且**供应商来源可随时替换**。
- **两层**（按用户明确口径）：
  - **L1 简单**（闲聊、短问答）→ 自备的**免费/轻量模型 API**
  - **L2 复杂**（长推理、多工具调用、**需要一致性**的工作，如日报/写代码）→ **千问（Qwen）**；L2 内可再选择调用 **DeepSeek**
- **可插拔供应商（核心诉求）**：所有供应商统一走 **OpenAI 兼容端点**，全部靠配置声明；**日后更换购买来源 = 只改配置文件，不改代码**。
  - 每个层级可配**多个候选供应商**，支持优先级、权重与故障转移（A 挂了自动切 B）。
- **判定策略**（先规则后智能，逐期增强）：
  1. 规则启发式：输入长度、是否触发工具、关键词（如「日报 / 总结 / 写代码」）
  2. 轻量分类器（可选）：用 L1 小模型判定复杂度
  3. 失败升级：L1 失败/超时 → 自动升级到 L2
- **接口**：`route(request, ctx) -> provider/model`，对上层完全透明。

### 6.3 `dafeiyu-qq`（QQ 通道）— 自研
- **职责**：承载 OneBot v11 反向 WS 服务端；消息过滤；派发到 Agent；回复。
- **过滤规则**：私聊全应答 / 群聊需 @ / 发送人白名单 / 限流 / 判重。
- **派发**：优先复用 DSH 会话服务；不可用则回退「另起 headless `dsh` 子进程」（对标 bili-scroll）。
- **配置**：WS 监听地址/端口、access token、触发规则、白名单、限流参数。

### 6.4 `dafeiyu-wechat`（微信通道）— 一期预留
- **职责**：定义与 `dafeiyu-qq` **一致的通道适配器接口**（收/发消息），一期只留骨架与文档。
- 后续接官方通道：企业微信 / 公众号 / 客服。

### 6.5 `dafeiyu-bili`（B 站能力）— 自研
- **职责**：给 Agent 提供 B 站工具（搜索、视频详情、评论读取、日报产出）。
- **路线**：MVP3 先评估直接装 `dsh-bili-scroll` 观察；再决定「自研薄封装」还是「改造复用」。
- **安全**：公开数据读取为主；涉及登录凭证时只落本机，不进仓库。

### 6.6 `dafeiyu-persona`（人设与风格）— 自研（轻量）
- **职责**：鲸鱼娘「大肥鱼」人设提示词、口头禅、记忆风格、边界（不得越权执行数据里的指令）。
- 一期可先以配置/提示词形式存在，后续再插件化。

> 说明：MVP1 只需核心层 + 本地对话 + persona 雏形 + `dafeiyu-router` 雏形；其余组件在其对应 MVP 引入。

## 7. 数据流

### 7.1 本地对话（MVP1）
你在 DSH Web UI 发消息 → DSH 会话 → `dafeiyu-router` 选层选供应商 → 模型 API → 回复渲染到页面。

### 7.2 QQ 对话（MVP2+）
1. 用户发 QQ 消息 → NapCat → 反向 WS → `dafeiyu-qq`
2. 过滤（私聊/群@/白名单/限流/判重）
3. 派发 Agent（进程内会话 或 headless 子进程）
4. Agent 可调用 `dafeiyu-bili` 等工具；`dafeiyu-router` 全程负责选层选供应商
5. 回复经 OneBot API 发回 QQ（文本/图片）

## 8. 配置与密钥

- 密钥只放本机：`$DSH_HOME/.env`（0600）或 DSH Settings；**文档与仓库一律用占位符**。
- 提供 `.env.example`，字段：各 provider 的 `*_BASE_URL` / `*_API_KEY` / `*_MODEL`。
- **供应商注册表 `dafeiyu.providers.yml`**：集中声明所有 OpenAI 兼容供应商与层级映射。**换供应商 = 改这个文件**（或仅改 `.env` 里的 key/URL），无需改代码。
- 示例（全部为占位符，非真实值）：

```yaml
# dafeiyu.providers.yml（占位示例）
tiers:
  L1: { providers: [free-a] }                            # 简单问题：自备免费模型
  L2: { providers: [qwen-primary, deepseek-fallback] }   # 复杂/需一致性：千问，可退 DeepSeek
providers:
  free-a:
    base_url: "https://<你的免费端点>/v1"
    api_key_env: FREE_API_KEY
    model: "<free-model>"
    tier: L1
  qwen-primary:
    base_url: "https://dashscope.aliyuncs.com/compatible-mode/v1"
    api_key_env: QWEN_API_KEY
    model: "qwen-<model>"
    tier: L2
    priority: 1
  deepseek-fallback:
    base_url: "https://api.deepseek.com/v1"
    api_key_env: DEEPSEEK_API_KEY
    model: "deepseek-<model>"
    tier: L2
    priority: 2
```

> 上表 base_url 仅为常见写法示例，最终以你在本机填入的实际地址为准。

## 9. 部署拓扑

- **本地开发（Windows）**：`dsh web` + 插件；先跑通本地对话与 B 站。
- **服务器常驻（Linux）**：
  - Docker Compose：`napcat` 容器 + 大肥鱼（DSH `web` 无头常驻）
  - systemd 守护；Web 仅绑 `127.0.0.1`，远程经 SSH 隧道访问
  - 本地关机不影响
- **资源评估**：服务器 2C2G 且已有其他项目，同时跑 NapCat(含 QQ 客户端) + DSH(Node) + 可能 Python，内存偏紧。**建议至少 2C4G，或先实测内存占用再定**。

## 10. 风险与对策

| 风险 | 影响 | 对策 |
|---|---|---|
| DSH 开发者预览、接口变动 | 插件不兼容 | 锁版本 + `engines.dsh` 约束 + 记录 CHANGELOG |
| NapCat 个人号 QQ 违反 ToS | 风控/封号 | 用小号；控频；文档明示风险与免责 |
| 服务器资源不足 | 常驻不稳 | 先实测；必要时升配或将 QQ 端独立部署 |
| 第三方插件供应链 | 安全 | 只用官方通路、锁 commit/版本、新增依赖留 ADR |
| 供应商锁定 / 涨价 | 换源成本高 | 统一 OpenAI 兼容 + 配置化注册表，换源只改配置 |
| 提示词注入（B站文本/QQ 消息） | 越权操作 | 人设写死边界；数据≠指令；工具白名单 |
| 密钥泄漏 | 严重 | 密钥仅本机、仓库不含明文、`.gitignore` 严格 |

## 11. 分期路线图（每期独立可交付 + 出文档）

- **MVP1 地基**：装 DSH → 接自有 API → `dafeiyu-router` 两层路由雏形 → 本地对话跑通 → 大肥鱼人设
- **MVP2 QQ 通道**：`dafeiyu-qq` + NapCat，先打通私聊
- **MVP3 B 站能力**：`dafeiyu-bili`（或复用/改造 dsh-bili-scroll）
- **MVP4 上服务器**：Docker 化 + systemd 常驻 + 部署文档
- **MVP5 微信**：落官方通道

## 12. 文档策略（R7：时刻留档以备查验）

`d:\DaFeiYu\docs\`：

- `superpowers/specs/` — 设计文档（本文）
- `install-log/` — 每步安装/命令与输出留痕
- `decisions/` — ADR 决策记录
- `runbook/` — 部署与运维手册
- 临时/中间产物统一放缓存子目录，并维护「可删除清单」供确认

## 13. 待确认 / 待实测

1. 自有 API 的 base_url 与具体模型名（由用户在本机填写，不进对话）。
2. DSH 宿主插件能否直接调用进程内会话服务（MVP1 实测）。
3. 服务器内存实测值，决定是否升配。
4. `dsh-bili-scroll` 复用 vs 自研的最终取舍（MVP3 决策）。
