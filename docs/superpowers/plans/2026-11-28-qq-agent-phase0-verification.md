# QQ 原生 Agent 接入：阶段零实施前验证计划

> 当前范围：用户已确定 QQ 看图 + 本地表情库，不接实时生图；基础方案不再重复审批。跨里程碑进度统一见 [项目主清单](../../project-checklist.md)。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> 环境适配：上述两个执行技能在当前会话未安装。本计划由当前助手逐项执行，不据此创建子代理、不自动提交；若需要替代执行流程，明确说明后使用本机直接工具。

**目标：** 在写接入代码前，确认原生会话、联网工具隔离和 B 站私信观察的真实契约，建立测试基线。

**架构：** QQ 保留现有通道，拟接原生会话；归档作为下游本地文件投影。当前阶段不创建第二套 Agent，不改 vendor，不开放发布工具。图片增补独立确认，不使已批准的基础方案失效。

**技术栈：** Windows PowerShell、Node.js、TypeScript、Vitest、DSH 0.2.2-rc.5、dsh-bili-scroll 2.0.2。

---

## 范围和文件地图

依据：`docs/superpowers/specs/2026-11-28-qq-agent-search-archive-design.md` 第 1 至 9 节，已确认。
本计划仅覆盖实施前验证；不是全量功能实施计划，不把后续开发标成完成。
本阶段只读源码、运行已有测试及经限定的能力探针，不改生产配置，不发送 QQ 或 B 站消息，不打印凭证。
归档模块和原生会话接入可分成后续独立、可测试的小计划；具体适配代码必须以本阶段的真实接口为依据。

| 路径 | 用途 |
| --- | --- |
| `packages/dafeiyu-qq/src/adapter.ts` | 现有消息、回复、推送入口 |
| `packages/dafeiyu-qq/src/types.ts` | 当前纯文本提取与消息段定义 |
| `packages/dafeiyu-qq/src/bili.ts` | 报告观察、摘要、推送去重 |
| `packages/dafeiyu-qq/test/adapter.test.ts`、`test/bili.test.ts` | 通道和报告基线 |
| `packages/dafeiyu-router/src/proxy.ts`、`src/classify.ts` | 多模态、工具传递与路由检查 |
| `config/persona/dafeiyu.persona.md` | 正式人设单一来源，当前不覆盖 |
| `.dsh/profiles/web/node_modules/dsh-bili-scroll/lib/dm.mjs` | 原生只读私信观察能力 |
| 本地 DSH 安装的 `dsh-api-session-controller/src/` | 会话创建、投递、等待、事件结构 |
| 本地 DSH 安装的 `dsh-tool-web/src/` | 搜索与读取工具边界 |

临时探针和调试输出使用系统临时目录，不放入工作区。最终脱敏验证结论写回本文档，不保存私聊原文。

## 任务 1：记录现有测试基线

涉及：两个包现有测试及 TypeScript 检查；不创建或修改代码。

- [x] 在 `D:\DaFeiYu\packages\dafeiyu-qq` 运行：

```powershell
npm test
npm run typecheck
```

实际结果：2 个测试文件、19 项测试通过；类型检查通过。

- [x] 在 `D:\DaFeiYu\packages\dafeiyu-router` 运行：

```powershell
npm test
npm run typecheck
```

实际结果：4 个测试文件、36 项测试通过；类型检查通过。

- [x] 明确基线限制：测试是 mock 单测，不证明联网、真实投递、人设加载或图片能力可用。

## 任务 2：确定会话接入契约

源码根目录为本机已确认安装：
`C:\Users\Dell\AppData\Local\npm-cache\_npx\63d4cff42d507497\node_modules\@deepseek-ai`。
此路径只用于本机侦察，后续代码不能硬编码该缓存目录。

- [x] 阅读 `dsh-api-session-controller/src/index.ts`。已确认存在 `session` Remote 命名空间及 `create/prompt/wait/events/cancel` 方法；`prompt` 的返回是接受输入的确认，不是最终回答。
- [ ] 完整读取请求、结果类型及会话命令实现：

```powershell
$r = 'C:\Users\Dell\AppData\Local\npm-cache\_npx\63d4cff42d507497\node_modules\@deepseek-ai'
Get-Content "$r\dsh-api-session-controller\src\types.ts" -Raw
Get-Content "$r\dsh-api-session-controller\src\commands.ts" -Raw
Get-Content "$r\dsh-api-session-controller\src\state\controller.ts" -Raw
```

记录：create 必填字段、会话 ID 来源、prompt 关联 ID、最终 assistant 输出字段、取消语义和附件引用。缺少任何一项就不编写网络适配器。

- [ ] 从已安装网关源码定位真实 transport 和鉴权，不猜测 `/api/session` 等路径：

```powershell
$r = 'C:\Users\Dell\AppData\Local\npm-cache\_npx\63d4cff42d507497\node_modules\@deepseek-ai'
Get-ChildItem $r -Directory -Filter '*typert*' | Select-Object Name
Get-ChildItem $r -Directory -Filter '*remote*' | Select-Object Name
```

对发现的网关包只查 `src` 目录的路由注册与认证实现，读取命中的完整函数。结果必须同时说明 URL/传输方式、参数编码、身份和资源权限；不将源码存在当作活服务验证。

- [ ] 记录会话隔离方案：会话键为 bot/type/user，2 个不同键不能获得同一原生会话；复用同键可恢复历史，等待操作必须关联当前轮次。
- [ ] 若必须改用 headless，先检查本机 CLI 帮助和结构化输出协议；无结构化结果或无法限制工具就停止该分支，不解析日志文本拼答案。

## 任务 3：检查原生搜索与工具隔离

- [x] 阅读 `dsh-tool-web/src/index.ts`。已确认工具注册依赖 `tools/web/systemPrompt`，并有 provider 就绪检查；工具包安装不意味着认证可用。
- [ ] 完整读取 provider 和信任边界：

```powershell
$r = 'C:\Users\Dell\AppData\Local\npm-cache\_npx\63d4cff42d507497\node_modules\@deepseek-ai'
Get-Content "$r\dsh-web-search-deepseek\src\provider.ts" -Raw
Get-Content "$r\dsh-tool-web\src\trust.ts" -Raw
Get-Content "$r\dsh-tool-web\src\search.ts" -Raw
Get-Content "$r\dsh-tool-web\src\fetch.ts" -Raw
```

记录凭据查找顺序和供应商限制，只记录“存在/缺失/不可用”，不打印 key、Cookie 或认证头。

- [ ] 核对实际 profile/preset 的工具白名单及默认继承规则；确认关闭执行终端、文件、子代理、设置管理和发布工具。若无法证明“只允许搜索和网页读取”，不得启动生产 QQ 会话。
- [ ] 在已确定契约的受限会话中运行一次不含私聊信息的查询，例如“DeepSeek Harness 官方文档”；捕获工具调用、结果来源、最终回答和结束状态。先核实认证与费用，缺授权则请求用户处理，不擅自切换付费服务。
- [ ] 核实网页读取拒绝内网、回环、元数据地址和跳转到这些地址。工具白名单和域名校验都通过后才允许接入。

通过条件：真实检索返回来源，且工具清单和访问边界符合设计；否则记录确切失败，不启用搜索模式。

## 任务 4：核实 B 站私信归档观察能力

- [x] 阅读 `lib/dm.mjs`。已发现 `loadCred`、`fetchMsgs`，后者返回 `key/ts/fromMe/kind/text`，文本截断到 500 字符，部分非文本内容会转换成提示文本。
- [ ] 检查 vendor 的 `bili_send_message` 输入与回执：

```powershell
$p = 'D:\DaFeiYu\.dsh\profiles\web\node_modules\dsh-bili-scroll'
Select-String -Path "$p\vendor\bilibili-mcp\mcp_server.py" -Pattern '^async def bili_send_message' -Context 3,100
```

若输出未覆盖函数结尾，继续读取直到下一同级函数。记录平台消息 ID、正文长度、分段与错误码，不调用发送函数。

- [ ] 在凭据有效时仅观察目标会话 UID `387523009`，过滤 `fromMe`。不遍历其他人的私信，不打印正文到工具输出，不把平台读取标为“用户已读”。
- [ ] 核对字符串截断、卡片转换、大小和分页是否影响正文真实性。不能获得完整正文时记录 `contentComplete=false`，不得将非文字占位符作为真实图片或卡片正文。
- [ ] 匹配原生发送回执、时间和内容摘要。没有确定匹配就使用 `unknown`；同文同时间不能仅凭短摘要假定为同一消息。

## 任务 5：冻结后续实施输入

- [x] 图片能力静态核实：QQ 当前忽略图片；原生 B 站评论未接图片参数，底层库支持不等于插件已支持。见设计第 10 节。
- [x] 用户已确认本地表情库 + QQ 看图，图片增补与归档附件模型按已确认设计冻结；基础搜索与归档设计无需再次审批。
- [ ] 以任务 2 至 4 的证据编写会话接入和归档两个实施计划，每项代码改动先写失败测试，再提供最小实现与完整验证命令；真实平台检查与 mock 测试分开。
- [ ] 记录已验证原生版本、调用契约、人设版本、允许工具、回滚路径和仍受阻事项。未完成项保持未勾选，不把本阶段测试通过当成新功能验收。

## 自查与当前结论

本阶段已建立 55 项既有单测和两包类型检查的通过基线；完成关键入口静态读取。
运行时联网、隔离 profile、B 站真实正文观察尚未通过实测；这些是明确的前置任务，不以猜测替代。
没有修改应用代码、运行配置或发送图片，没有创建提交。
