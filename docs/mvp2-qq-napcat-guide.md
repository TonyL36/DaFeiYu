# MVP2：QQ 通道 — NapCat 安装与配置指南

> 本文档是「大肥鱼」QQ 通道的安装与操作手册。QQ 侧核心能力（原生 Agent、多轮对话、搜索、看图、分类归档、本地表情库）与 B 站日报桥均已落地并真机验收；当前状态与欠账以 [项目主清单](project-checklist.md) 为准。NapCat 已有历史登录与联调记录，重启仍可能需要扫码；登录恢复本轮未复验。

## 1. 整体架构

```
QQ 用户 → NapCat (OneBot v11 反向 WS) → dafeiyu-qq-adapter (:8080)
                                                    ↓
                                         dafeiyu-router-proxy (:8787)
                                                    ↓
                                              智谱 / 千问
```

- **NapCat**：基于 NTQQ 的无头框架，负责登录 QQ、收发消息，对外暴露 OneBot v11 协议
- **dafeiyu-qq-adapter**：我们写的适配器，接收 OneBot 消息事件 → 调路由代理 → 发回 QQ
- **反向 WS**：NapCat 主动连接适配器（`ws://localhost:8080`），断线自动重连

## 2. 安装 NapCat

NapCat 官方推荐用 Docker，但 Windows 上也有直接运行的版本。

### 方案 A：Docker（推荐，隔离干净）

```powershell
# 拉取镜像
docker pull mlikiowa/napcat-docker:latest

# 运行（替换你的工作目录）
docker run -d `
  --name napcat `
  -p 6099:6099 `
  -p 3000:3000 `
  -v C:\DaFeiYu\napcat\config:/app/napcat/config `
  -v C:\DaFeiYu\napcat\QQ:/app/.config/QQ `
  mlikiowa/napcat-docker:latest
```

- WebUI 默认 `http://localhost:6099`（首次需设置密码）
- 配置目录挂载到 `C:\DaFeiYu\napcat\config`

### 方案 B：Windows 直接运行（本机采用）

1. 从 NapCat GitHub Releases（<https://github.com/NapNeko/NapCatQQ/releases>）下载 NapCat Shell 版 zip（本机为 v4.18.42），解压到 `C:\DaFeiYu\napcat-shell\`

   > ⚠️ `napcat-shell/` 属于第三方程序 + 运行数据（含 WebUI token、QQ 数据库、登录二维码），**不纳入版本库**（见根 `.gitignore`）。克隆仓库后需按本节自行下载解压；`config/webui.json` 里的 WebUI 密码/token 由 NapCat 首次启动在本机生成，勿提交。
   >
   > 📦 **下载的第三方插件一律留档**：本次抢修用到的程序统一在 `.dsh\downloads\qq-rescue-2026-12-05\`（含 QQ 9.9.35 安装包、NapCat 归档、备选框架；动 QQ/NapCat 前先读其 README）。原始 zip 复制到 `.dsh\downloads\`（已在 `.gitignore` 里），文件名带版本与日期，例如 `NapCat.Shell.v4.18.42-20261205.zip`。别只留在桌面或临时目录——桌面的会被清理/覆盖，出问题时可据此核对哈希、回滚版本。
2. 本机已有 QQ NT（`C:\Tencent\QQNT\QQ.exe`，v9.9.35）
3. 通过 `NapCatWinBootMain.exe` 注入启动，并**用 `-q <QQ号>` 指定要登录的账号**：

```powershell
$env:NAPCAT_PATCH_PACKAGE  = "C:\DaFeiYu\napcat-shell\qqnt.json"
$env:NAPCAT_LOAD_PATH      = "C:\DaFeiYu\napcat-shell\loadNapCat.js"
$env:NAPCAT_INJECT_PATH    = "C:\DaFeiYu\napcat-shell\NapCatWinBootHook.dll"
$env:NAPCAT_LAUNCHER_PATH  = "C:\DaFeiYu\napcat-shell\NapCatWinBootMain.exe"
$env:NAPCAT_MAIN_PATH      = "C:\DaFeiYu\napcat-shell\napcat.mjs"
& "C:\DaFeiYu\napcat-shell\NapCatWinBootMain.exe" "C:\Tencent\QQNT\QQ.exe" `
  "C:\DaFeiYu\napcat-shell\NapCatWinBootHook.dll" -q 10002
```

> `-q` 决定加载**哪一个账号的配置文件**（即 `config/onebot11_<QQ号>.json`），必须与 bot 账号一致。

## 3. 登录 QQ

1. 从 Windows 托盘退出普通 QQ 后，在项目根目录用 `dafeiyu.ps1 -Action napcat -QrOnly` 单独启动 NapCat，不用重启路由、微信或面板。`-QrOnly` 跳过快速登录；只扫描自己主动打开的本机登录页上的二维码。
2. `127.0.0.1:6099` 可访问后，打开 [NapCat WebUI](http://127.0.0.1:6099) 或大肥鱼面板的「QQ 一键重登」，用手机 QQ 扫码并确认。面板自动查询只读状态，不会换码；过期后手动更换。
3. 建议用**小号**登录（个人号协议有封号风险，主号慎用）。登录后还要确认 QQ 适配器日志出现 `NapCat connected`，WebUI 能打开不等于已登录。

**NapCat 启动崩溃（Process resumed 后立刻 Process exited、6099 不起、Windows 事件 1000 里 QQNT.dll 报 0x80000003）：** 先检查 NapCat 目录的完整性标签——icacls "C:\DaFeiYu\napcat-shell"，如果出现 Mandatory Label\Low Mandatory Level，说明目录被降为低完整性，QQ 会拒绝加载从这里注入的 DLL（表现为 __fastfail）。修复：icacls "C:\DaFeiYu\napcat-shell" /setintegritylevel (OI)(CI)M /T（根目录也建议 icacls "C:\DaFeiYu" /setintegritylevel (OI)(CI)M 恢复 Medium 继承），然后重新启动 NapCat。2026-12-05 的掉线就是这个原因，详见 [交接文档](handover-2026-12-05-qq-injection-failure.md)。
**QQ 显示离线、8081 不监听（适配器启动挂起）：** 先看 logs\qq.out.log 最后的「启动：」行——正常应看到「启动：开始加载模块…」「启动：配置就绪」「启动：创建适配器」「启动：适配器已创建，开始监听」四行；若只停在 npm 两行或某一阶段，说明 tsx 启动卡住（2026-12-07 开机时出现过，NapCat 一直在重连 8080）。处置：杀掉 dafeiyu-qq 的 node 进程后手工重启：
`powershell
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'dafeiyu-qq' -and $_.CommandLine -match 'src[\\/]cli\.ts' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
cd C:\DaFeiYu\packages\dafeiyu-qq; npm start
`
dafeiyu.ps1 -Action start 已内置自愈：起适配器后等 60 秒，8081 没监听会自动重启一次。 另外**面板总览页有「通道运维」卡**：可以直接点「重启 QQ 适配器 / 重启 NapCat / 清除待应用热更新 / 修复目录完整性」，不用敲命令（需要面板密码，见 [面板说明](panel-guide.md) §5.1.1）。排查见 [交接文档](handover-2026-12-05-qq-injection-failure.md) 与 [项目主清单](project-checklist.md)。

**6099 不监听：** 先看 `logs/napcat.out.log` 和 Windows 事件查看器 → Windows 日志 → 应用程序。若 `QQ.exe` 在出现 WebUI 前退出，换 WebUI 令牌或扫码都无效。先单独打开官方 QQ 验证是否正常，验证完从托盘退出，再试 NapCat。若官方 QQ 也闪退，优先用腾讯官方安装包修复；若只有 NapCat 启动失败，按其官方文档核对系统、QQ 版本和完整 Shell 包，不要替换单个 DLL 或清除 QQ 数据。

## 4. 配置反向 WebSocket（关键）

NapCat 的 OneBot 配置**按账号分文件**，位于 `napcat-shell/config/onebot11_<你的QQ号>.json`。

> ⚠️ **实测踩坑**：bot 账号那份配置的 `websocketClients` 默认是**空数组** —— 此时 NapCat
> 不会主动连适配器，表现为「NapCat 能收到消息，但适配器日志毫无记录」。务必补上。

需要修改的字段是 `network` 下的 **`websocketClients`**（平级数组），**不是** `network.websocket.reverseUrls`：

```json
{
  "network": {
    "httpServers": [],
    "httpSseServers": [],
    "httpClients": [],
    "websocketServers": [],
    "websocketClients": [
      {
        "enable": true,
        "url": "ws://127.0.0.1:8080",
        "reconnectInterval": 3000,
        "accessToken": ""
      }
    ],
    "plugins": []
  }
}
```

`accessToken` 留空即可；若要设置，则启动 dafeiyu-qq 时同步设 `DAFEIYU_QQ_ACCESS_TOKEN`。

保存后**重启 NapCat**（改配置不热加载）。重启后若提示扫码，用手机 QQ 扫码重新登录（登录态会失效）。

验证连接是否建立：

```powershell
netstat -ano | Select-String ":8080"     # 应出现 127.0.0.1:xxxxx → 127.0.0.1:8080 的 ESTABLISHED
```

适配器终端应打印 `[dafeiyu-qq] <- NapCat connected`。

## 5. 启动大肥鱼 QQ 适配器

```powershell
# 终端 1：路由代理（必须先启动）
cd C:\DaFeiYu\packages\dafeiyu-router
npm start

# 终端 2：QQ 适配器
cd C:\DaFeiYu\packages\dafeiyu-qq
npm start
```

成功标志：
- 适配器终端输出 `[dafeiyu-qq] reverse-WS server on ws://localhost:8080`
- NapCat 日志里能看到 `WebSocket 已连接`

## 6. 测试

1. 用另一个 QQ 号给登录的大肥鱼 QQ 号发私聊消息
2. 应该能收到自动回复（走 L1 智谱免费模型）
3. 发「写代码」类消息，应走 L2 千问/DeepSeek

## 7. 风险提示

- **个人号协议封号风险**：QQ 官方不允许第三方客户端，频繁发消息可能被封号。建议用小号、降低消息频率、避免敏感词。
- **群聊注意**：群消息默认不回复（除非被 @）。如需群聊回复，在适配器里加判断逻辑。
- **不要在 QQ 里暴露 API key**：适配器只转发文本，不回传任何密钥。

## 8. 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `DAFEIYU_QQ_PORT` | `8080` | 反向 WS 监听端口 |
| `DAFEIYU_ROUTER_URL` | `http://localhost:8787/v1` | 路由代理地址 |
| `DAFEIYU_QQ_ACCESS_TOKEN` | 无 | NapCat 接入令牌（可选） |
| `DAFEIYU_STICKER` | 开 | 设为 `0` 关闭 nekowhale 表情包（`[sticker:]` 标记与主题搜索一并失效） |
| `DAFEIYU_QQ_HEALTH_WARN_MS` | `60000` | 通道健康探针：NapCat 离线超过该毫秒数就 `console.warn` 告警一次（恢复后复位） |
| `DAFEIYU_QQ_HEALTH_INTERVAL_MS` | `30000` | 健康探针检查间隔（毫秒） |

### 通道健康探针

`dafeiyu-qq` 每 `DAFEIYU_QQ_HEALTH_INTERVAL_MS` 检查一次反向 WS 上是否还有活跃连接；
一旦 NapCat 离线超过 `DAFEIYU_QQ_HEALTH_WARN_MS`，会打印一条带时间戳的告警（每段离线只告警一次，重连后自动复位）：

```
[dafeiyu-qq] ⚠ 通道告警：NapCat 已离线约 60 秒（最后一次在线 2026/11/29 14:08:33）。
检查 NapCat 是否掉登录：WebUI :6099 状态页 / cache\qrcode.png 是否重新生成。
```

它是**症状告警**不是自愈：看到告警说明 NapCat 侧掉了登录，需要人工处理（见下）。

### NapCat 磁盘日志

`config/napcat*.json` 里的 `fileLog` 已置为 `true`，NapCat 会把日志写到 `napcat-shell/logs/<时间戳>.log`
（含 `fileLogLevel: debug` 级明细，单文件 5MB 轮转、最多 5 份）。排查掉线时先看这里的最后几行；
`fileLog` 为 `false` 时该目录是空的（2026-11-29 那次掉线一度无法取证）。改完配置需**重启 NapCat** 才生效。

> 注意：NapCat 运行期间用资源管理器/`Get-ChildItem` 看该日志可能显示 **0 字节**（NTFS 目录项未随打开中的写句柄刷新），
> 用编辑器打开或直接读文件即可看到内容，不是没写进去。

一句话取证口径：快速登录被拒时日志原话是「你的用户身份已失效，为保证账号安全，请你重新登录」——
看到这句就是 QQ 侧强制失效登录态，只能扫码重登，不是本地网络问题。
