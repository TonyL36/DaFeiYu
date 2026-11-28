# MVP2：QQ 通道 — NapCat 安装与配置指南

> 本文档是「大肥鱼」QQ 通道的操作手册。代码部分（`packages/dafeiyu-qq`）已完成并有测试；NapCat 的安装、QQ 登录、反向 WS 配置需要你亲手完成。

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
  -v D:\DaFeiYu\napcat\config:/app/napcat/config `
  -v D:\DaFeiYu\napcat\QQ:/app/.config/QQ `
  mlikiowa/napcat-docker:latest
```

- WebUI 默认 `http://localhost:6099`（首次需设置密码）
- 配置目录挂载到 `D:\DaFeiYu\napcat\config`

### 方案 B：Windows 直接运行

1. 去 NapCat GitHub Releases 下载最新版 zip
2. 解压到 `D:\DaFeiYu\napcat\`
3. 运行 `NapCat.exe`（首次会安装/启动 NTQQ 并弹出登录）

## 3. 登录 QQ

1. 打开 NapCat WebUI `http://localhost:6099`
2. 首次登录会弹出二维码，用手机 QQ 扫码
3. 建议用**小号**登录（个人号协议有封号风险，主号慎用）

## 4. 配置反向 WebSocket（关键）

NapCat 配置文件在 `napcat/config/onebot11_<你的QQ号>.json`。

需要修改以下字段：

```json
{
  "network": {
    "websocket": {
      "enable": true,
      "enableReverse": true,
      "reverseUrls": [
        {
          "url": "ws://localhost:8080",
          "accessToken": ""
        }
      ]
    }
  }
}
```

或者在 WebUI 里：
- 进入「网络」→「WebSocket」
- 开启「反向 WebSocket」
- 反向地址填：`ws://localhost:8080`
- access_token 留空（或设一个，然后在启动 dafeiyu-qq 时设 `DAFEIYU_QQ_ACCESS_TOKEN`）

保存后重启 NapCat。

## 5. 启动大肥鱼 QQ 适配器

```powershell
# 终端 1：路由代理（必须先启动）
cd d:\DaFeiYu\packages\dafeiyu-router
npm start

# 终端 2：QQ 适配器
cd d:\DaFeiYu\packages\dafeiyu-qq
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
