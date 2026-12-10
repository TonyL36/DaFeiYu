# 服务器部署脚本

## 可视化制作 Windows 安装包

在本地项目中双击 `deploy\windows\可视化打包.cmd`，选择项目来源和一个空的输出目录；可分别选择附加当前人设和会话、聊天归档与记忆。默认不附加这两类资料，也不主动附加本机凭据或登录态。源码中如果存在硬编码的敏感信息，仍需自行检查。

制作工具取的是所选项目目录的当前文件，不会自动从服务器拉取或合并。安装包里的固定口令只是格式兼容，**不能用于保护隐私**。安装时双击包内 `双击安装.cmd` 并选择空目录；安装 Node、Python、npm 和 Python 包需要管理员权限及网络。模型密钥、QQ / 微信客户端和登录需要自行配置，历史记录跨路径迁移与全新电脑安装尚需实机验收。

配套方案：[服务器部署方案设计](../docs/superpowers/specs/2026-12-04-server-deployment-design.md)。

## Windows Server（推荐，保留微信个人号）

在服务器上以**管理员 PowerShell** 执行，默认仓库放在 `D:\DaFeiYu`：

```powershell
# 1) 装依赖、设时区/电源、建目录（装完按提示手动装微信/QQ 客户端）
powershell -ExecutionPolicy Bypass -File deploy\windows\install-deps.ps1

# 2) 注册「登录自启 + 每 10 分钟看护」计划任务
powershell -ExecutionPolicy Bypass -File deploy\windows\register-startup.ps1

# 3) 注册「RDP 断开后把会话切回 console」任务（保微信 UIA）
powershell -ExecutionPolicy Bypass -File deploy\windows\keep-session.ps1 -Install

# 4) 首次手动启动 + 自检
$env:DSH_HOME = "D:\DaFeiYu\.dsh"
.\dafeiyu.ps1 -Action start
.\dafeiyu.ps1 -Action check

# 5) 每天备份（可挂计划任务）
powershell -ExecutionPolicy Bypass -File deploy\windows\backup.ps1
```

依赖/版本以仓库 `README.md` 和 `.env.example` 为准；密钥、`.dsh`、`data` 的迁移见方案 §4.3。

> 2026-12-08 起安装器还会：把 `bili-duty` venv 钉在 `mcp==1.30.0`（2.x 会让插件工具链静默失效）、
> 注册 `DaFeiYu-WeChat`（登录时在交互桌面拉起微信通道）。微信看护任务 `DaFeiYu-WeChat-Watchdog` **默认不装**（重启会抢焦点、打断用电脑的人），需要时加 `-WithWeChatWatchdog`。 也可以在面板「总览 → 微信看护（可选）」里直接开关。
> 细节见 [服务器安装实录](../docs/server-install-notes.md) 2.21。

## 安装时补丁（每次安装自动打）

`payload\core.7z` 是**构建那一刻**的代码快照，已经发出去的旧安装包会缺之后的修复。
`setup-server.ps1` 在「解压 + 路径改写」之后、启动服务之前会调用 `setup\apply-patches.ps1`，
把这些修复补回目标目录：

- 源码已经是修好的（特征串命中）→ 跳过，不重复改；
- 命中旧片段 → 精确替换并复查特征串；
- 两种都不命中 → 警告；必需补丁缺失时安装直接失败（宁可装不上，也不装带已知 bug 的版本）。

当前补丁表（在 `deploy\windows\apply-patches.ps1` 顶部）：

| 编号 | 内容 |
| --- | --- |
| 0001a/b | 面板「QQ 一键重登」：NapCat 凭据失效（HTTP 200 + `{"code":-1,"message":"Unauthorized"}`）时能重登重试，不再永远卡 Unauthorized |
| 0002 | 登录被 NapCat 限流时如实说「限流」，不再误报成「WebUI 令牌不匹配」 |
| 0003 | `napcat.ts` 文件头注释同步（非必需） |

只检查、不写入（在服务器上验证装完的代码）：

```powershell
powershell -ExecutionPolicy Bypass -File setup\apply-patches.ps1 -Root C:\DaFeiYu -Check
```

安装包若用 `build-installer.ps1` 重新构建，`core.7z` 里本来就是修好的代码，这一步会自动跳过。


## Linux（放弃微信个人号时）

见 `deploy/linux/README.md`。当前仓库的微信通道与 Windows QQ 注入方案**不能**直接跑在 Linux 上。
