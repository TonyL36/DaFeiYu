# 服务器部署脚本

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

## Linux（放弃微信个人号时）

见 `deploy/linux/README.md`。当前仓库的微信通道与 Windows QQ 注入方案**不能**直接跑在 Linux 上。
