# MVP2 留痕 · QQ 通道（NapCat + OneBot v11）· 2026-11-28

对应设计文档 §6.3 `dafeiyu-qq`（QQ 通道）与 §7.2（QQ 数据流）。
本文档记录 QQ 通道从搭建到**全链路跑通**的真实过程、遇到的问题与修复。

---

## 1. 目标与结论

**目标**：QQ 私聊消息 → 大肥鱼 → 回复，走自研 `dafeiyu-router` 选层选供应商。

**结论：已跑通。** 真实链路日志：

```text
[dafeiyu-qq] reverse-WS server on ws://localhost:8080
[dafeiyu-qq] forwarding to router at http://localhost:8787/v1
[dafeiyu-qq] <- NapCat connected
[dafeiyu-qq] <- private from 2281612947: 你好
[dafeiyu-qq] -> reply to 2281612947: 嗨，你来了。我一直在本机和服务器之间来回游荡，随时准备听候差遣。
```

---

## 2. 组件与角色

| 组件 | 角色 | 地址 / 账号 |
| --- | --- | --- |
| NapCat Shell v4.18.42 + QQ NT 9.9.33 | 登录 QQ、收发消息、对外暴露 OneBot v11 | WebUI `http://127.0.0.1:6099` |
| 大肥鱼 QQ（bot） | 被登录的机器人账号 | `2762309558`（昵称「威力」） |
| 用户 QQ | 测试发送方 | `2281612947` |
| `dafeiyu-qq` 适配器 | 反向 WS 服务端，收 OneBot 事件 → 调路由 → 发回 | `ws://localhost:8080` |
| `dafeiyu-router` 路由代理 | OpenAI 兼容代理，两层路由 | `http://localhost:8787/v1` |

数据流：

```
QQ 用户 → NapCat → 反向 WS(OneBot v11) → dafeiyu-qq(:8080)
                                          ↓ POST /v1/chat/completions
                                   dafeiyu-router(:8787) → 智谱 / 千问
                                          ↓ 回复
                                   dafeiyu-qq → OneBot send_msg → QQ
```

---

## 3. 关键问题与修复

### 问题 1（根因）：NapCat 未配置反向 WS 客户端 —— bot 账号配置漏了

**现象**：NapCat 日志显示收到 `2281612947` 的私聊消息，但 `dafeiyu-qq` 适配器**日志无任何记录**；`netstat` 显示 8080 只有 `LISTENING`、**没有本地回环连接**。

**根因**：NapCat 的 OneBot 配置按账号分文件。bot 账号 `2762309558` 的
`napcat-shell/config/onebot11_2762309558.json` 中 `network.websocketClients` 是**空数组** ——
即 NapCat 根本没有客户端去连接适配器的 8080。对比另一账号 `2281612947` 的配置（含
`ws://127.0.0.1:8080`）即确认是配置遗漏。

**修复**：为 `onebot11_2762309558.json` 补上反向 WS 客户端：

```json
"websocketClients": [
  {
    "enable": true,
    "url": "ws://127.0.0.1:8080",
    "reconnectInterval": 3000,
    "accessToken": ""
  }
]
```

> 注意：OneBot 配置里字段名是 **`websocketClients`**（是 `network` 下的平级数组），
> **不是**某些文档写的 `network.websocket.reverseUrls`。以本机 NapCat 实际生成的配置文件为准。

### 问题 2：QQ 登录态失效，需重新扫码

改配置后重启 NapCat 时，QQ 安全机制判定登录态失效（`-q 2762309558` 启动后进入扫码流程）。
用手机 QQ 扫码重新登录即可。二维码路径：`napcat-shell/cache/qrcode.png`。

### 问题 3（可观测性）：适配器缺少连接日志

原 `adapter.ts` 只在收到消息时打日志，无法判断 NapCat 是否已连上。
新增两行连接/断开日志（`onConnection`）：

```text
[dafeiyu-qq] <- NapCat connected
[dafeiyu-qq] <- NapCat disconnected
```

改动位置：`packages/dafeiyu-qq/src/adapter.ts`。

---

## 4. 启动顺序（本机 Windows）

```powershell
# 1) 路由代理（必须先启动）
cd d:\DaFeiYu\packages\dafeiyu-router
npm start                     # 监听 8787

# 2) QQ 适配器
cd d:\DaFeiYu\packages\dafeiyu-qq
npm start                     # 监听 8080，NapCat 会自动重连

# 3) NapCat（注入到 bot 账号 2762309558）
$env:NAPCAT_PATCH_PACKAGE  = "d:\DaFeiYu\napcat-shell\qqnt.json"
$env:NAPCAT_LOAD_PATH      = "d:\DaFeiYu\napcat-shell\loadNapCat.js"
$env:NAPCAT_INJECT_PATH    = "d:\DaFeiYu\napcat-shell\NapCatWinBootHook.dll"
$env:NAPCAT_LAUNCHER_PATH  = "d:\DaFeiYu\napcat-shell\NapCatWinBootMain.exe"
$env:NAPCAT_MAIN_PATH      = "d:\DaFeiYu\napcat-shell\napcat.mjs"
& "d:\DaFeiYu\napcat-shell\NapCatWinBootMain.exe" "D:\Tencent\QQNT\QQ.exe" `
  "d:\DaFeiYu\napcat-shell\NapCatWinBootHook.dll" -q 2762309558
```

---

## 5. 已知限制 / 待办

- **只回私聊**：群消息当前不回复（设计上群聊需 @ 才应答，尚未实现）。
- **无判重/限流**：设计文档 §6.3 的过滤规则（白名单、限流、判重）尚未实现。
- **单账号**：当前固定 bot 账号 `2762309558`。
- **登录态易失效**：NapCat 重启后可能需要重新扫码（选「长期/记住我」可延长）。

---

## 6. 风险提示

- 个人号协议存在封号风险（与设计文档 §10 一致）：建议小号、控频、避免敏感词。
- 密钥不落仓库：适配器只转发文本，`.credentials.yaml` 不入仓（`.gitignore` 已忽略 `.dsh/`）。
