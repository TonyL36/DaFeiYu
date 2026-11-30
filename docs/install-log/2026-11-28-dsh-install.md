# DSH 安装留痕 · 2026-11-28

> 历史证据说明：本文按时间追加，前面的失败、待办和“完成清单”可能已由后续记录更新，不单独代表当前运行状态。当前事实和剩余验收以 [项目主清单](../project-checklist.md) 为准，原始命令输出保留不改写。

对应计划：`docs/superpowers/plans/2026-11-28-mvp1-foundation.md` → **Task 1：记录 DSH 侦察结果**。

**本机环境**

- 操作系统：Windows（终端 PowerShell）
- 工作目录：`d:\DaFeiYu`
- Node：`v24.14.1`
- npm registry：`https://registry.npmmirror.com`

> 说明：DSH 为开发者预览版，本文件如实记录命令的**真实输出**。若命令失败，按实际结果记录，不做任何补写。

---

## Step 1：查看 DSH CLI 帮助并记录

命令：

```powershell
npx -y @deepseek-ai/dsh@0.2.2-rc.5 --help
```

实际输出（**失败**，退出码 1）：

```text
npm error code ETARGET
npm error notarget No matching version found for commander@^15.0.0.
npm error notarget In most cases you or one of your dependencies are requesting
npm error notarget a package version that doesn't exist.
npm error A complete log of this run can be found in: C:\Users\Dell\AppData\Local\npm-cache\_logs\2026-11-28T07_02_04_212Z-debug-0.log
```

**结果：** 未打印任何 `dsh --help` 帮助内容。命令在安装依赖阶段即失败，`--help` 未被执行。

> ⚠️ **本节初次记录时得出的「上游依赖问题」结论已被推翻，正确原因见下方「Step 1 复盘：真实原因与修复」。** 原始失败输出保留在上方，作为排查过程留痕。

### 失败原因诊断（初次排查，结论有误，保留备查）

初次排查的判断依据：

- 配置的 registry 为淘宝镜像 `https://registry.npmmirror.com`，`npm view` 返回其缺少 `commander@15.x`；
- 改用官方 registry 复核，`npm view` 同样报 E404；
- 据此（**错误地**）推断为「DSH 声明的 `commander@^15.0.0` 在 npm 上不存在」。

诊断命令 1：

```powershell
npm config get registry
```

输出：

```text
https://registry.npmmirror.com
```

诊断命令 2：

```powershell
npm view commander@15.0.0 version
```

输出（**失败**，退出码 1）：

```text
npm error code E404
npm error 404 No match found for version 15.0.0
npm error 404
npm error 404  The requested resource 'commander@15.0.0' could not be found or you do not have permission to access it.
npm error 404
npm error 404 Note that you can also install from a
npm error 404 tarball, folder, http url, or git url.
npm error A complete log of this run can be found in: C:\Users\Dell\AppData\Local\npm-cache\_logs\2026-11-28T07_02_58_099Z-debug-0.log
```

诊断命令 3（改用官方 registry 复核）：

```powershell
npm view commander@15.0.0 version --registry=https://registry.npmjs.org
```

输出（**失败**，退出码 1）：

```text
npm error code E404
npm error 404 No match found for version 15.0.0
npm error 404
npm error 404  The requested resource 'commander@15.0.0' could not be found or you do not have permission to access it.
npm error 404
npm error 404 Note that you can also install from a
npm error 404 tarball, folder, http url, or git url.
npm error A complete log of this run can be found in: C:\Users\Dell\AppData\Local\npm-cache\_logs\2026-11-28T07_03_06_788Z-debug-0.log
```

诊断命令 4（当前 registry 上 commander 的最新版本）：

```powershell
npm view commander version
```

输出：

```text
14.0.3
```

诊断命令 5（确认 DSH 声明的依赖）：

```powershell
npm view @deepseek-ai/dsh@0.2.2-rc.5 dependencies
```

输出（节选，完整清单见 `_logs` 同批记录）：

```text
{
  'js-yaml': '^4.3.2',
  commander: '^15.0.0',
  '@deepseek-ai/cordis': '~4.1.0',
  ...（其余 @deepseek-ai/dsh-* 组件均为 0.2.2-rc.5）
}
```

**初次结论（已作废）：** ~~上游 `@deepseek-ai/dsh@0.2.2-rc.5` 依赖 `commander@^15.0.0`，而 npm 上 commander 最新为 `14.0.3`……属上游依赖问题，非本机环境问题。~~

### Step 1 复盘：真实原因与修复

初次结论是错误的。真正原因是**本机 npm 的 registry 元数据缓存陈旧（stale cache）**，而不是上游依赖不存在。

判定方法：绕过 npm 缓存，直接读取 registry 原始 packument（`Accept: application/vnd.npm.install-v1+json`），可见 `commander` 实际有 `15.0.0`、`15.1.0`，`dist-tags.latest = 15.1.0`：

```powershell
node -e "const R='https://registry.npmmirror.com';const H={accept:'application/vnd.npm.install-v1+json'};(async()=>{const c=await (await fetch(R+'/commander',{headers:H})).json();const vs=Object.keys(c.versions);console.log('commander last5:',vs.slice(-5));console.log('dist-tags:',c['dist-tags']);})()"
```

输出：

```text
commander last5: [ '14.0.2', '14.0.3', '15.0.0-0', '15.0.0', '15.1.0' ]
dist-tags: { '2_x': '2.20.3', latest: '15.1.0', next: '15.0.0-0' }
```

即：`npm view commander version` 返回 `14.0.3` 是**读到了过期缓存**，缓存的元数据里没有 15.x，于是 npm 解析 `^15.0.0` 时误报 `ETARGET`。同理 `js-yaml`、`ws` 也在首次安装中报出 `^4.3.2`、`^8.21.3` 无法解析，均为同一缓存问题。

修复方式：

```powershell
npm cache clean --force
```

清理后复核：

```powershell
npm view commander version   # 15.1.0
npm view js-yaml version     # 5.5.0
npm view ws version          # 8.23.1
```

随后安装即成功：

```powershell
npx -y @deepseek-ai/dsh@0.2.2-rc.5 --help
```

输出（节选，完整输出见「Step 1 修复后成功输出」）：

```text
Usage: dsh [--profile] <name> [options] [app-args...]
       dsh plugin --profile <name> <pnpm-args...>

dsh: boot a DeepSeek Harness profile — an ordered stack of plugin-bundle patch
layers under your own overrides.

Options:
  -V, --version                  output the version number
  --profile <name>               the profile under $DSH_HOME/profiles to boot
  --from-default-profile <name>  replace a custom profile with a fresh copy of a
                                 shipped profile template
  --patch <path>                 extra patch-list overlay applied after the
                                 profile layer (repeatable)
  --dump-config                  print the composed profile tree and exit
  --dump-config-schema           print JSON Schema for profile entries and
                                 patches without mounting
  --dump-default-config          print the profile tree without its user layer
                                 or --patch overlays and exit

Examples:
  dsh web                                   boot the web profile (same as: dsh --profile web)
  dsh headless "run the tests"              answer one task, print the result, and exit
  dsh tui --patch ./extra.yml               boot a custom profile with one extra overlay
  dsh plugin --profile tui add <package>    install a plugin into the tui profile
```

**修正后的结论：** DSH 安装阻塞是本机 npm 元数据缓存陈旧所致，**并非上游依赖缺失**。执行 `npm cache clean --force` 后，`npx -y @deepseek-ai/dsh@0.2.2-rc.5` 可正常安装与运行。

**经验教训（供后续复用）：** `npm view` 会命中本地缓存；当 `npm view` 报某版本不存在、而怀疑上游问题时，应先用 `npm cache clean --force` 或直连 registry 原始 packument 复核，再下结论。

---

## Step 2：记录版本与引擎要求

命令 1：

```powershell
npm view @deepseek-ai/dsh version engines
```

输出：

```text
version = '0.2.2-rc.5'
engines = { node: '>=24.9.0' }
```

命令 2：

```powershell
node -v
```

输出：

```text
v24.14.1
```

**结果：** 与计划预期一致 —— DSH 版本 `0.2.2-rc.5`，引擎要求 `{ node: '>=24.9.0' }`，本机 Node 为 `v24.14.1`（满足 `>=24.9.0`）。

---

## Task 2：启动 DSH Web

> 对应计划 `2026-11-28-mvp1-foundation.md` → **Task 2：安装并启动 DSH，跑通本地对话**。

### Step 1：启动命令与实际输出

先查看 web 应用自身参数（确认不会因缺参数而卡在交互询问）：

```powershell
npx -y @deepseek-ai/dsh@0.2.2-rc.5 web --help
```

输出（节选）：

```text
Usage: dsh --profile web [options]

Serve the DeepSeek Harness browser UI.

Options:
  --host <host>                  bind address: one concrete IPv4 or IPv6 literal
                                 of a local interface; wildcard addresses are
                                 rejected
  --no-open                      do not open the Web UI in the default browser
  --port <port>                  listen port; pass 0 to let the OS pick a free one
  --public-url <url>             advertise this HTTP(S) root in the printed,
                                 opened, runtime-context, and DSH_WEB_URL forms
  --trusted-host <authority...>  extra authority the /api browser-trust fence
                                 accepts (host or host:port; repeatable)
  --tls-cert <file>              PEM server certificate chain; requires --tls-key
  --tls-key <file>               unencrypted PEM private key; requires --tls-cert
```

启动命令（长驻前台进程；本次用 `--no-open` 以免自动弹出浏览器）：

```powershell
npx -y @deepseek-ai/dsh@0.2.2-rc.5 web --no-open
```

实际输出：

```text
dsh web: http://127.0.0.1:3080/?token=<本机一次性访问令牌>
```

**结果：** 默认端口为 `3080`（与计划预期一致，无需改端口）。启动后会打印带一次性 `token` 查询参数的本地地址。

### Step 2：验证 Web UI 可访问（含信任围栏检查）

不带 token 请求首页：

```powershell
Invoke-WebRequest -Uri "http://127.0.0.1:3080/" -UseBasicParsing
```

输出：

```text
ERR: 响应状态代码未指示成功: 401 (Unauthorized)。
```

带 token 请求首页：

```powershell
Invoke-WebRequest -Uri "http://127.0.0.1:3080/?token=<令牌>" -UseBasicParsing
```

输出：

```text
STATUS: 200
LEN: 41120
<title>DeepSeek Harness</title>
```

**结果：** 无 token 返回 `401`（`/api` 浏览器信任围栏生效，符合预期）；带 token 返回 `200`，页面标题为 `DeepSeek Harness`。Web UI 服务正常。

### Step 3：记录启动方式

- 启动命令：`npx -y @deepseek-ai/dsh@0.2.2-rc.5 web --no-open`
- 监听地址：`127.0.0.1:3080`（仅本机回环）
- 访问地址：终端打印的 `http://127.0.0.1:3080/?token=<令牌>`（令牌每次启动重新生成，不写入仓库）
- 停止方式：在运行该命令的终端按 `Ctrl+C`

> 说明：`?token=` 中的令牌是**本机一次性访问凭据**，仅用于打通浏览器与本地服务；出于安全考虑，本文件只记录其形式，不记录真实值。

### Step 4：浏览器操作（需人工完成）

以下步骤需要用户在本机浏览器完成，非命令行可代劳：

1. 打开上一步打印的 `http://127.0.0.1:3080/?token=<令牌>`；
2. 按页面提示添加并选中工作目录 `d:\DaFeiYu`；
3. 接入模型供应商并完成一次对话（见 Task 3）。

**状态：待用户在浏览器中完成。**

---

## 遇到的问题

1. **Step 1 首次失败（已解决）**：`npx -y @deepseek-ai/dsh@0.2.2-rc.5 --help` 退出码 1，报 `ETARGET / notarget No matching version found for commander@^15.0.0`。
   - 初次误判为「上游依赖缺失」；实际原因是**本机 npm 元数据缓存陈旧**。
   - 修复：`npm cache clean --force`。清理后 commander 为 `15.1.0`、js-yaml 为 `5.5.0`、ws 为 `8.23.1`，`^15.0.0` 等均可解析。
   - 修复后 `dsh --help` 正常输出版本、选项与示例（见「Step 1 复盘」）。
2. Step 2 正常，版本与引擎信息符合预期。
3. 本机 Node `v24.14.1` 满足 DSH 引擎要求（`>=24.9.0`）。
4. 排查期间曾用「为 `commander`/`js-yaml` 加 `overrides` 强制降级」的方式试探，证实可以绕过 —— 但那是治标，**正确做法是清理缓存**，故最终未在项目中保留任何 `overrides`。

---

## MVP1 完成清单（截至 2026-11-28）

### 已完成

| 计划任务 | 内容 | 证据 / 产出 |
| --- | --- | --- |
| Task 1 | DSH 侦察与安装留痕 | 本文件；含「一致命误判的更正」（npm 缓存陈旧，非上游依赖缺失） |
| Task 2 | 启动 DSH Web（**服务当前运行中**） | 代理环境需先 `$env:DSH_HOME="d:\DaFeiYu\.dsh"`；监听 `127.0.0.1:3080`；无 token 401、带 token 200（`<title>DeepSeek Harness</title>`）；详见下方「补充：执行代理的沙箱限制与规避」 |
| Task 4 | `dafeiyu-router` 包骨架 | `packages/dafeiyu-router/{package.json,tsconfig.json,vitest.config.ts}`；commit `cbd566e` |
| Task 5 | `classify`（复杂度→L1/L2） | `src/classify.ts` + `test/classify.test.ts`（5 例）；commit `4b00425` |
| Task 6+7 | `route`/`candidatesForTier`/`escalate` + `loadRegistry` + 示例配置 | `src/{route.ts,config.ts,index.ts}`、`providers.example.yml`、根 `.env.example`；commit `ac0e465` |
| Task 8 | 大肥鱼人设提示词 | `config/persona/dafeiyu.persona.md`；commit `3f42443` |
| Task 9 | README 与本清单 | `README.md`；本文件 |

单测结果（`cd packages/dafeiyu-router; npm test`）：

```text
 Test Files  3 passed (3)
      Tests  16 passed (16)
```

### 未完成 / 待办

| 事项 | 为什么未完成 | 下一步 |
| --- | --- | --- |
| **Task 3：接入自有模型供应商（千问 + 免费模型）** | 需要用户本人的 API Key；密钥不应出现在对话或仓库中 | 用户在 DSH Web UI 的 Settings→Models 添加两个 OpenAI 兼容提供方（或写入本机 `.env`），随后各发一句验证 |
| Task 2 Step 4：浏览器中选定工作目录 | 属人工图形界面操作 | 用户打开 `http://127.0.0.1:3080/?token=<令牌>`，添加工作目录 `d:\DaFeiYu` |
| Task 8 Step 2：把人设接入 DSH 会话 | 需在 UI 中配置，且 DSH 是否支持自定义系统提示尚待确认 | 接入后以「你是谁」验证风格；若不支持则记入本文件作为待接入项 |
| 路由接入 DSH 选模型 | MVP1 中 `dafeiyu-router` 只是独立可测模块，尚未接进 DSH 的模型选择流程 | 见设计文档 §13-2「待实测」；MVP1 后单独跟进 |
| MVP2 QQ 通道 / MVP3 B 站 / MVP4 上服务器 / MVP5 微信 | 明确属后续 MVP | 各自另立计划 |

### 安全提醒

- 本文件、`README.md` 与仓库内**不含任何真实密钥**；`?token=` 只记录其形式。
- `.gitignore` 已忽略 `.env`（并保留 `.env.example`）。

---

## 补充：执行代理的沙箱限制与规避（2026-11-28）

Task 2 首次启动的 DSH Web 进程后来退出了，原因不是 DSH 本身，而是**执行代理（AI）所在沙箱的写入限制**。

### 现象

```text
Error: EPERM: operation not permitted, open 'C:\Users\Dell\.dsh\profiles\web\cordis.yml'
  at writeFileSync (node:fs:2413:20)
  at prepareProfile (.../dsh/lib/profile-boot-QhDEDXsF.js:221:2)
TRAE Sandbox Error: hit restricted
  Not allow operate files: C:\Users\Dell\.dsh\profiles\web\cordis.yml
```

**含义：** DSH 默认把配置写入用户主目录 `C:\Users\Dell\.dsh`（即默认 `DSH_HOME`），而该路径在**代理沙箱**中不可写。故进程在初始化 profile 时被杀。

> 注意：这只是**代理沙箱**的限制。用户在自己的终端里正常运行 DSH 不受影响。

### 规避方式（已验证可写入）

把 `DSH_HOME` 指到工作目录内（`.gitignore` 已忽略 `.dsh/`）：

```powershell
$env:DSH_HOME = "d:\DaFeiYu\.dsh"
npx -y @deepseek-ai/dsh@0.2.2-rc.5 web --no-open
```

改用该方式后，DSH 成功在 `d:\DaFeiYu\.dsh\` 下写出 `logs\startup-*.log`、`.credentials.yaml` 等文件，证明**写入路径问题已解决**。

### 新的冲突：端口 3080 被遗留进程占用

上述第二次启动以如下错误结束：

```text
dsh: startup failed: 2 required plugins did not activate
Failed plugins (1):
  webserver (required)
    Package: @deepseek-ai/dsh-host-webserver
    Error: listen EADDRINUSE: address already in use 127.0.0.1:3080
```

排查：

```powershell
Get-NetTCPConnection -LocalPort 3080 -State Listen
```

输出：

```text
LocalAddress LocalPort OwningProcess
------------ --------- -------------
127.0.0.1         3080          8164
```

**原因：** 首次启动时父进程虽报错退出，其实际监听 3080 的子进程（PID 8164）仍在运行，故第二次启动端口冲突。

**处理结果（已解决）：** 经用户授权，已终止该遗留进程。终止前先核对其命令行，确认确为 DSH 而非其它 node 进程：

```powershell
Get-CimInstance Win32_Process -Filter "ProcessId = 8164" | Select-Object Name,CommandLine
```

输出：

```text
Name     : node.exe
CommandLine : "node" "...\node_modules\.bin\..\@deepseek-ai\dsh\lib\bin.js" web --no-open
```

确认无误后终止，端口 3080 随即释放。随后改用工作目录内的 `DSH_HOME` 重启：

```powershell
$env:DSH_HOME = "d:\DaFeiYu\.dsh"
npx -y @deepseek-ai/dsh@0.2.2-rc.5 web --no-open
```

输出：

```text
dsh web: http://127.0.0.1:3080/?token=<本机一次性访问令牌>
```

验证（带 token 请求首页）：

```text
STATUS: 200
<title>DeepSeek Harness</title>
```

`d:\DaFeiYu\.dsh\` 下正常生成了 `.credentials.yaml`、`profiles\web\`、`storages\workspace.json`、`logs\`，证明在代理沙箱内可正常读写。

**最终结论：** 在**代理环境**中启动 DSH Web 需显式把 `DSH_HOME` 指到工作目录内；在**用户自己的终端**中直接用默认 `DSH_HOME`（`C:\Users\Dell\.dsh`）即可，无需此设置。

### 给用户的可用启动方式（在自己的终端里执行，不受沙箱限制）

```powershell
cd d:\DaFeiYu
npx -y @deepseek-ai/dsh@0.2.2-rc.5 web
```

默认使用 `C:\Users\Dell\.dsh` 作为 `DSH_HOME` —— 这在**用户自己的终端**中是正常可写的。

---

## 里程碑：路由代理接入 DSH（2026-11-28 续）

### 背景

MVP1 的 `dafeiyu-router` 原只是独立可测模块，未接进 DSH 的选模型流程。用户要求尽快完善，故决定先做「路由接入」再做 QQ 通道。

### 方案：OpenAI 兼容路由代理（而非 DSH 内部插件）

| 方案 | 结论 |
|---|---|
| A. 写 DSH 内部插件接管选模型 | 弃用：DSH 预览版内部 API 不稳定，文档少 |
| **B. 本地路由代理** | **采用**：DSH 认一个「供应商」= `http://localhost:8787/v1`，代理内部 classify → 转发到真实 provider |
| C. 手动切换 | 非自动化 |

理由：不依赖 DSH 内部 API；纯标准 HTTP；可独立测试；「换供应商只改配置」直接落地。

### 实现

新增文件（均在 `packages/dafeiyu-router/`）：

- `src/proxy.ts` — `extractUserText` / `decide` / `buildUpstreamRequest` / `forwardChatCompletion`
- `src/server.ts` — HTTP 服务，处理 `/v1/chat/completions`（流式+非流式）、`/v1/models`、`/health`
- `src/cli.ts` — 启动入口，自动读 `d:\DaFeiYu\.dsh\.credentials.yaml` 的 `refs` 作为 env，**不重复存密钥**
- `test/proxy.test.ts` — 9 个测试

`src/config.ts` 新增 `loadDshCredentials()`。

### 关键修复

透传上游响应头时必须去掉 `content-encoding` / `content-length` / `transfer-encoding`：`fetch` 已自动解压，再声明编码会让客户端二次解压出错。

### DSH 配置变更（本地，`.dsh/` 不入仓）

`.dsh/profiles/web/cordis.patch.yml` 中：
- 在 `llm-pi-ai.providers` 下新增 `dafeiyu-router`：`baseURL: http://localhost:8787/v1`，模型 `glm-4.7-flash`（L1）、`qwen4-max`（L2）
- `agent-default-model` 改为 `provider: dafeiyu-router`，`model: glm-4.7-flash`

### 验证

代理直连测试（`curl http://localhost:8787/v1/chat/completions`）：

| 输入 | 路由 | 结果 |
|---|---|---|
| `你好`（短） | L1 → 智谱 `glm-4.7-flash` | 返回智谱「访问量过大」限流错误，证明 key 有效、模型名正确、路由正确 |
| `写代码：快速排序`（含关键词） | L2 → 千问 `qwen4-max` | 正常返回快速排序代码 |

单测：4 文件 / 25 例全绿。

### 启动顺序

1. `cd packages/dafeiyu-router; npm start` → 监听 8787
2. `$env:DSH_HOME="d:\DaFeiYu\.dsh"; npx -y @deepseek-ai/dsh@0.2.2-rc.5 web`
3. DSH 默认走代理，无需手动选模型

