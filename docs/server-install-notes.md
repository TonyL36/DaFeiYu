# 服务器安装实录与一键安装包设计

- 日期：2026-12-07
- 服务器：京东云轻量 · Windows Server 2022（10.0.20348.1850）· 公网 <SERVER_IP> · 主机名 `<HOSTNAME>`
- 现状：面板 / DSH / 路由 / QQ 适配器 / 微信通道已跑；NapCat WebUI（6099）未起来
- 本文记录**实际安装过程中踩到的每一个坑**与修法，作为一键安装包的规格说明。

---

## 1. 绝对路径总表（服务器）

| 用途 | 绝对路径 |
| --- | --- |
| 项目根 | `C:\DaFeiYu` |
| 启动脚本 | `C:\DaFeiYu\dafeiyu.ps1` |
| DSH 家目录 | `C:\DaFeiYu\.dsh` |
| 面板数据 | `C:\DaFeiYu\data\panel` |
| 表情库 | `C:\DaFeiYu\data\nekowhale` |
| QQ 抢救归档 | `C:\DaFeiYu\.dsh\downloads\qq-rescue-2026-12-05` |
| NapCat 壳 | `C:\DaFeiYu\napcat-shell` |
| 日志 | `C:\DaFeiYu\logs`（`dsh.out.log`、`panel.out.log`、`napcat.out.log` …） |
| 安装包缓存 | `C:\DaFeiYu\_installers` |
| 工具 | `C:\DaFeiYu\tools`（`7zr.exe`、`PsExec64.exe`） |
| Node | `C:\Program Files\nodejs\node.exe`（v22.23.5） |
| npm | `C:\Program Files\nodejs\npm.cmd` |
| Python | `C:\Program Files\Python312\python.exe`（3.12.7） |
| B 站 venv | `C:\DaFeiYu\.dsh\bili-duty\.venv\Scripts\python.exe` |
| OpenSSH | `C:\osh\OpenSSH-Win64\sshd.exe`（服务 `sshd`） |
| QQ | `C:\Tencent\QQNT\QQ.exe`（9.9.35.52892） |
| 微信 | `C:\WX`（安装目录，Weixin.exe 在 `C:\WX\Weixin.exe`） |
| DSH 全局包 | `C:\Users\Administrator\AppData\Roaming\npm\node_modules\@deepseek-ai\dsh\lib\bin.js` |
| 计划任务 | `DaFeiYu`（路由+面板）、`DaFeiYu-DSH`、`DaFeiYu-Interactive` |

> **这台机器没有 D 盘。** 所有 `D:\DaFeiYu` 都必须改成 `C:\DaFeiYu`。

---

## 2. 安装过程踩到的坑（按时间顺序）

### 2.1 上行带宽只有 ~330 KB/s
1.36 GB 全量包传了 36 MB 就放弃；改成 203 MB 精简包 + 866 MB 增量包两次传。
**结论**：一键包要控制体积，node_modules 让服务器自己 `npm install`（npmmirror 秒级）。

### 2.2 `Add-WindowsCapability` 装 OpenSSH 失败（0x800f0954）
京东云镜像关掉了 Windows Update，官方装法不可用。
**修法**：下载 `OpenSSH-Win64.zip` → `Expand-Archive` → `install-sshd.ps1`。
**注意**：`C:\DaFeiYu` 若带 Low 完整性标签，从该目录直接跑 `7zr.exe` 会变成 Low 进程、连输出文件都创建不了 —— 要先 `icacls /setintegritylevel "(OI)(CI)M" /T`，或把工具复制到 `%TEMP%` 再跑。

### 2.3 解压路径搞错，文件散落在 C 盘根目录
7z 包内是"裸内容"（`dafeiyu.ps1` 在根），第一次 `-oC:\` 把整套散到了 `C:\`。
**修法**：`-oC:\DaFeiYu`；一键安装包必须自带明确的解压根目录。

### 2.4 PowerShell 脚本中文乱码导致解析失败
用无 BOM 的 UTF-8 写 `.ps1`，Windows PowerShell 5.1 按 ANSI 读 → 中文变乱码、引号失配 → 整脚本 ParserError。
**修法**：所有含中文的 `.ps1` 一律 **UTF-8 with BOM**；或脚本内只用 ASCII。

### 2.5 `d:\DaFeiYu` 硬编码残留（最坑）
只改了 `dafeiyu.ps1` 的 `$Root` 不够，实际还有：
- `.dsh\storages\workspace.json` 里 4 个工作区路径
- `.dsh` 下 **549 个** json/yml（历史会话 projcache）里的 `D:\\DaFeiYu`
- `.dsh\profiles\web\cordis.patch.yml` 的 `pythonPath`
- `deploy\windows\*.ps1` 的默认 `$Root`
- `scripts\bili-dayrun.ps1`、`workspace\restart-dsh.ps1`
- 面板 `ops.ts` 默认根目录

症状：DSH 打开会话报 `working-directory: directory does not exist: "D:\DaFeiYu\.dsh"`。
**修法**：一次性批量替换（注意 JSON 里是 `D:\\DaFeiYu` 双反斜杠），并复查零残留。

### 2.6 打包排除规则误伤源码
`-xr!nekowhale` 本意是排除 `data\nekowhale`（486 MB 表情库），结果把
`packages\dafeiyu-qq\src\nekowhale` 和 `packages\dafeiyu-wechat\src\nekowhale`（各 7 个 .ts）也排掉了。
症状：`ERR_MODULE_NOT_FOUND ... src/nekowhale/index.js`。
**修法**：排除规则写成精确路径，别用裸目录名。

### 2.7 带空格的 Python 路径未加引号
`"$Py wechat_sidecar.py"` 经 `cmd /c` 变成 `C:\Program ...` 被空格截断。
**修法**：`"`"$Py`" wechat_sidecar.py"`。

### 2.8 服务以 SYSTEM 跑在 session 0，GUI 通道用不了
微信 UIA / QQ 注入都需要**已登录且未锁屏的交互桌面**（session 2）。
**修法**：用 PsExec `-i 2` 把启动拉进 RDP 会话：
`PsExec64.exe -i 2 -d -u Administrator -p <pw> powershell -File C:\DaFeiYu\dafeiyu.ps1 -Action start -Quiet`
（`schtasks /it` 从 session 0 用 `/run` 触发时仍然落在 session 0，不可靠。）

### 2.9 `npx` 解析不到 `dsh`
系统级 registry 是 npmjs（国内慢/超时），`npx -y @deepseek-ai/dsh@...` 卡死。
**修法**：`npm config set registry https://registry.npmmirror.com --location=global` + `npm i -g @deepseek-ai/dsh@0.2.2-rc.5`，任务直接跑 `node ...\dsh\lib\bin.js web --no-open`。

### 2.10 pywin32 的 `win32ui` 加载失败
Server 2022 缺 MFC 运行库。
**修法**：装 `vc_redist.x64.exe`；必要时把 `pywin32_system32` 里的两个 DLL 复制到 `System32`。

### 2.11 DSH token 每次启动都变
打开 `http://127.0.0.1:3080` 不带 token 会报 `dsh web authentication required`。
**修法**：从 `C:\DaFeiYu\logs\dsh.out.log` 里取 `dsh web: http://...?token=...`；桌面快捷方式指向带 token 的地址。

### 2.12 NapCat 注入看起来成功、但不监听 6099（已解决）
`NapCatWinBootMain` 打印 `Process resumed`，`Get-Process QQ | % { $_.Modules }` 里也能看到
`NapCatWinBootHook.dll` 已加载，但 6099 始终不监听、`napcat-shell\logs` 为空。

**根因**：`C:\DaFeiYu\napcat-shell\node_modules` 不存在。
`napcat.mjs` 虽然是个 bundle，但仍要 `require('ws')` / `require('express')`（见该目录 package.json），
缺依赖时它在注入后立刻抛 `Cannot find package` 退出，日志来不及落盘，表现为"注入成功但静默失败"。

**修法**：
```powershell
cd C:\DaFeiYu\napcat-shell
npm install --registry=https://registry.npmmirror.com
```
装完 66 个包，重启 QQ（重跑 `launcher-user.bat -q <botQQ>`）后 6099 正常监听。

### 2.13 打包排除规则又一次误伤：`-xr!node_modules` 是递归的
`7zr a ... -xr!node_modules` 会把**所有层级**的 node_modules 都排除，包括 `napcat-shell\node_modules`。
`packages\*` 的依赖靠安装器 `npm install` 补，但 `napcat-shell` 当时没在安装器清单里，于是漏装。
**修法**：安装器必须对 `packages\{router,qq,wechat,panel,panel\web}` **和 `napcat-shell`** 都跑 `npm install`。

### 2.14 QQ 弹「QQ 已损坏，请重新安装」
这是 QQ 的反注入自检：启动时发现进程里多了非官方模块（`NapCatWinBootHook.dll`），
failfast 退出并把自己标记为损坏。**不是文件真的损坏**，重装通常不必要。
本例后来靠"补齐 napcat-shell 依赖 + 普通用户重新双击启动"恢复，没有再重装。

### 2.16 QQ 回「这轮原生 Agent 没跑成 (agent exit 1)」—— npx 缓存是坏的（已解决）
原始日志：`Cannot find package '...\_npx\63d4cff42d507497\node_modules\@deepseek-ai\dsh-session-title\node_modules\zod\index.js'`
以及 `...\yaml\index.js` —— 指向 **SYSTEM 账号的 npx 缓存**（`C:\Windows\System32\config\systemprofile\AppData\Local\npm-cache\_npx`）。
这是早期用 SYSTEM 跑 `npx -y @deepseek-ai/dsh@...` 被中断留下的半成品依赖树。

适配器 `resolveDshBin()` 的查找顺序：`DAFEIYU_DSH_BIN` → 包解析 → `%APPDATA%\npm\...` → `%ProgramFiles%\nodejs\node_modules\...` → npx 缓存。
SYSTEM 的 APPDATA 没有 npm 目录，所以落到了坏的 npx 缓存。

**修法**（装到机器级，任何账号都能解析）：
```powershell
npm install -g @deepseek-ai/dsh@0.2.2-rc.5 --prefix "C:\Program Files\nodejs" --registry=https://registry.npmmirror.com
Remove-Item "C:\Windows\System32\config\systemprofile\AppData\Local\npm-cache\_npx" -Recurse -Force
```
然后重启 QQ 适配器（只重启它，不动 NapCat）。

顺便解释两个现象：
- **「聊天记录里没找到但马上回答了」**：原生 Agent 失败后适配器会退回"单轮转发"（直接问模型、不带工具、不落会话），所以没有会话记录、也不会带表情包。
- **「见不着表情包」**：`[sticker:]` 是原生 Agent 才会产出的标记；单轮转发路径不产生它。

### 2.18 RDP 断开后没有回到 console（tscon 空转，已解决）
`keep-session.ps1` 注册的 `DaFeiYu-KeepConsole` 任务确实触发了（`LastTaskResult: 0`），但会话没被搬走。

原因有两层：
1. 脚本只认英文状态 `Disc`，中文服务器上 `query session` 显示「断开」；
2. 会话断开后**会话名列会变成空**（`rdp-tcp#0` 消失），字段左移，`user sessionname id state` 的正则匹配不上。

现象：`query session` 里 `Administrator 2 断开`，而 console 会话仍是无用户状态。

**修法**：脚本改成 ASCII-only（中文状态用 `[char]0x65AD + [char]0x5F00` 拼），
并且不再按固定列解析，而是"行内出现断开状态词 + 数字"就取该数字作 session id；
注册方式改成 `schtasks /create /xml`（`Register-ScheduledTask` 的 CIM trigger 会报 MismatchedPSTypeName）。

验证：
```
console  Administrator  2  运行中     ← 搬回来了
QQ 5476/7504/8512/9964  session 2
6099 监听中
```

回到这个会话要用 **`mstsc /admin`**（或 .rdp 里 `administrative session:i:1`），
普通连接会新开一个 session，看不到正在跑的 QQ。

### 2.17 一键安装器需要的补充
`setup-server.ps1` 除了 `packages\*` 的 `npm install`，还要：
- `napcat-shell` 的 `npm install`（见 2.12）
- 机器级 DSH：`npm i -g @deepseek-ai/dsh@0.2.2-rc.5 --prefix "C:\Program Files\nodejs"`（见 2.16）

### 2.15 启动 NapCat 的上下文很关键
失败的三种：计划任务（SYSTEM / session 0）、`PsExec -i 2 -u Administrator`（提权）、`PsExec -i 2 -l`（受限令牌）。
成功的唯一方式：**在 RDP 桌面里由 Administrator 普通用户双击** `Start-NapCat`（即 `launcher-user.bat`）。
判定注入是否真的成功，不要只看启动器的 `Process resumed`，要看：
```powershell
Get-Process QQ | ForEach-Object { $_.Modules | Where-Object { $_.ModuleName -like '*NapCat*' } }
```

### 2.19 面板「QQ 一键重登」掉线后卡死：NapCat 凭据缓存永不自愈（2026-12-08，已修）
症状：QQ 掉线后点「获取二维码」只弹 `Unauthorized`，扫码重登整个用不了；审计里连续
`qq.login reachable=true message=Unauthorized`。

根因：面板进程内存里缓存 NapCat WebUI 的 `Credential`；NapCat 重启后旧凭据作废，但它回的
是 **HTTP 200 + `{"code":-1,"message":"Unauthorized"}`**，旧代码只在 HTTP 401 时才重登，
于是拿着废凭据一直打，永不自愈。第二个坑：连点触发 `login rate limit` 时旧代码一律翻译成
「WebUI 令牌不匹配」，让人去改根本没问题的令牌。

修法（`packages\dafeiyu-panel\src\napcat.ts`）：新增 `credentialRejected()`（401/403 或
响应体 Unauthorized 都算失效）；`call()` 撞上就丢旧凭据、重登一次、重试一次，仍被拒就照实报；
`loginFailure()` 把限流单独报。回归测试见 `test\napcat.test.ts`。

**安装层面的处理**：这个修复晚于 2026-12-07 的安装包，重装会把旧代码盖回来。现在
`setup-server.ps1` 解压后会自动调用 `setup\apply-patches.ps1` 把补丁补回去（幂等，可反复跑）。
验证：
```powershell
powershell -ExecutionPolicy Bypass -File C:\DaFeiYu-Setup\setup\apply-patches.ps1 -Root C:\DaFeiYu -Check
```
把 `core.7z` 用当前仓库重建后，补丁步骤会自动跳过（源码里已有特征串）。

### 2.20 解压 payload 卡在「Enter password」
`build-installer.ps1` 打 `core.7z` 用的是 `-pDFY2026pack -mhe=on`（口令 + 头加密），
但 `setup-server.ps1` 的 `Expand-Payload` 没传 `-p`：7zr 会停下来等人输口令，无人值守安装就卡死。
**修法**：`Expand-Payload` 传 `-p<ArchivePassword>`（默认 `DFY2026pack`，可用
`-ArchivePassword` 覆盖）；口令错时直接抛错，不再静默失败。

### 2.21 迁到 C: 后成批功能回退（2026-12-08 修复，装包已含）
这些是「能跑但静默失效」的类型，单看日志查不出来；已全部修进源码，安装器同步改了三处。

| # | 症状 | 根因 / 修法 |
| --- | --- | --- |
| 1 | B站日报 / 评论的 QQ 推送静默停发（桥照样打印「已启用」） | `dafeiyu-qq/src/cli.ts` 把报告目录写死 `d:/DaFeiYu/...`；改成从 `repoRoot` 派生 |
| 2 | 刷B站/值班 Agent 没有工具（`venvReady:true` 是假绿） | venv 里装到 `mcp 2.x`，`mcp_server.py` 用的是 1.x 的 `from mcp.server.fastmcp`；**安装器**改为钉 `mcp==1.30.0` + `httpx` |
| 3 | 微信通道起不来 / 重启后不回 | SYSTEM 开机任务在 session 0，UIA 看不到桌面微信。`dafeiyu.ps1` 在 session 0 跳过微信、新增 `-Action wechat`；**安装器**新增计划任务 `DaFeiYu-WeChat`（登录时、交互会话）；看护任务 `DaFeiYu-WeChat-Watchdog` 改为**可选、默认不装**（见 2.22） |
| 4 | 同一条微信消息被重复回复/重复点评 | sidecar 只等 20s ACK，Agent 常跑几十秒 → 超时重放；`control.ts` 改成先 ACK、后台串行处理 |
| 5 | RDP 断开期间微信「收到了但没回」 | UIA 操作在窗口切换期永久卡住并占住 GUI 锁；sidecar 六处临界区改限时抢锁（120s 超时报忙），单次操作超 300s 自行退出（`_gui_guard` / `_start_gui_watchdog`），watchdog 任务兜底 |
| 6 | 微信发图出现 `[st…]` / `[表情包:x]` 字面 | 微信侧 `nekowhale/kit.ts` 是旧拷贝：未命中的标记 `continue` 前没推进位置，标记漏进正文；改为丢弃 + warn，出站再剥一遍，发图失败不再发字面 |
| 7 | 聊天记录/记忆没法像 DSH 会话一样导出 | 新增 `GET /api/export/all`、`GET /api/export/conversation`（JSON/Markdown），面板「对话」页可导出全部或单会话 |

另外：**所有含中文的 `.ps1` 统一加了 UTF-8 BOM**。Windows PowerShell 5.1 会把无 BOM 的 UTF-8 当 ANSI 读，
`deploy\windows\backup.ps1`、`install-deps.ps1`、`package-for-server.ps1` 在 5.1 下会直接 ParserError（已实测）。

### 2.22 微信看护任务（每 N 分钟检查）改为可选、默认不装
原来安装器无条件注册 `DaFeiYu-WeChat-Watchdog`（每 2 分钟看一次 `/health`）。它的重启动作会把微信窗口拉到前台，
正在用电脑的人会被反复打断，因此改成：

- **默认不装**；要装加 `-WithWeChatWatchdog`（可配 `-WatchdogMinutes`，默认 5 分钟）。
- 已经装过旧版本的，重装时若没带这个开关，会顺手把旧任务**移除**。
- **面板上也能开关**：总览页「微信看护（可选）」卡片（8790），勾选/取消即可（要 sudo 密码，动作落审计），还能改间隔。

  ```powershell
  # 关掉（就是这条在打断你）
  powershell -ExecutionPolicy Bypass -File C:\DaFeiYu\deploy\windows\wechat-watchdog.ps1 -Uninstall
  # 打开（默认 5 分钟一次）
  powershell -ExecutionPolicy Bypass -File C:\DaFeiYu\deploy\windows\wechat-watchdog.ps1 -Install -IntervalMinutes 5
  # 看现在有没有开
  powershell -ExecutionPolicy Bypass -File C:\DaFeiYu\deploy\windows\wechat-watchdog.ps1 -Status
  ```

- 即使开着，也不再每 2 分钟折腾：
  - 连续 **2 次**不健康才重启，重启后 **15 分钟**内不再动（`-CooldownMinutes`）；
  - `Weixin.exe` 没在跑时直接跳过（当作你主动关了微信，不抢焦点）；
  - 放一个空文件 `data\wechat\watchdog-paused` 可临时暂停，不用动任务；
  - 任务用 `wscript + wechat-watchdog.vbs` 启动，**完全无窗口**（`-WindowStyle Hidden` 仍会闪一下）。

---
## 3. 一键安装包应该做什么

目标：**双击一次 = 装完**。设计成一个文件夹（或自解压包），内含：

```
DaFeiYu-Setup\
  双击安装.cmd                ← 双击入口（自动请求管理员权限）
  setup\setup-server.ps1      ← 主安装脚本
  payload\core.7z             ← 项目代码 + .dsh + config + docs（不含 data\nekowhale、node_modules）
  payload\extra.7z            ← data\nekowhale + .dsh\downloads（QQ 安装包、NapCat 归档）
  payload\installers\         ← node.msi / python-3.12.7.exe / vc_redist.x64.exe / OpenSSH-Win64.zip
  payload\tools\7zr.exe
```

`setup-server.ps1` 的步骤（全部幂等，可重复运行）：

1. 检查管理员权限；检测目标根目录（有 D 盘用 `D:\DaFeiYu`，否则 `C:\DaFeiYu`）
2. 解压 core → 目标根；解压 extra → 目标根
3. **批量把包内所有 `D:\DaFeiYu` 改成实际根目录**（含双反斜杠 JSON 形式）
4. 设完整性 `icacls /setintegritylevel "(OI)(CI)M" /T`
5. 装 Node（msi `/qn`）、Python（`/quiet InstallAllUsers=1 PrependPath=1`）、VC++（`/install /quiet`）
6. npm registry 指向 npmmirror → 四个包 + panel/web 各 `npm install`
7. `pip install -r sidecar\requirements.txt`（`PYTHONUTF8=1`）；建 bili-duty venv 并装 `mcp==1.30.0`（**不能装 2.x**）+ `httpx` + `bilibili-api-python`
8. 离线装 OpenSSH（zip → install-sshd.ps1），并修 `administrators_authorized_keys`
9. 建计划任务：`DaFeiYu`（开机）、`DaFeiYu-DSH`（开机）、`DaFeiYu-Interactive`、`DaFeiYu-WeChat`（登录时，交互会话）；`DaFeiYu-WeChat-Watchdog` 仅在 `-WithWeChatWatchdog` 时安装
10. 桌面快捷方式：安装 QQ / 安装微信 / 控制面板 / DSH（带 token）/ 项目目录
11. 起服务，跑 `dafeiyu.ps1 -Action check`，打印 8 个端口结果
12. 输出「下一步」：装 QQ 9.9.35（勿升级）、装微信 4.2.1、扫码登录、跑一次 interactive 启动

### 关键约束（写进安装器，别再犯）

- 路径替换必须覆盖 `.dsh/**/*.json|yml`，且同时处理 `d:\DaFeiYu`、`d:\\DaFeiYu`（JSON）、`d:/DaFeiYu`（YAML/overlay）三种写法
- payload 的 7z 带口令 + 头加密，解压必须传 `-p`，否则卡在 `Enter password`
- 解压后、启动前必须跑 `apply-patches.ps1`，旧包缺的修复在安装阶段补回去
- 排除打包目录要用精确路径（`data\nekowhale`），不能裸名
- 含中文的 ps1 必须 UTF-8 BOM
- 带空格的路径一律加引号
- GUI 通道必须进交互会话（PsExec `-i`）
- npm registry 先改镜像再装
- DSH token 从日志取，写进快捷方式

---

## 4. 当前服务与端口

| 端口 | 服务 | 状态 |
| --- | --- | --- |
| 8787 | 模型路由 | ✅ |
| 8790 | 控制面板 | ✅ |
| 3080 | DSH Web | ✅ |
| 8080 / 8081 | QQ 适配器 | ✅ |
| 8082 / 8083 | 微信 sidecar / 适配器 | ✅ |
| 6099 | NapCat WebUI | ✅（QQ 通道已连通：`[dafeiyu-qq] <- NapCat connected`） |

DSH 最新地址见 `C:\DaFeiYu\logs\dsh.out.log` 的 `dsh web:` 行（每次重启变）。

### 4.1 本次验证到的实际链路

| 环节 | 证据 |
| --- | --- |
| QQ 注入 | `QQ 5476 sess 2: NapCatWinBootHook.dll` |
| NapCat 适配器 | 日志 `WebSocket反向服务: ws://127.0.0.1:8080, : 已启动` |
| 适配器接上 | `qq.out.log` 末行 `<- NapCat connected` |
| 真实消息 | NapCat 日志已抓到群聊图片与文本（`接收 <- 群聊 …`） |
| bili 插件 | DSH 日志不再出现 `skipping profile bundle "dsh-bili-scroll"` |
