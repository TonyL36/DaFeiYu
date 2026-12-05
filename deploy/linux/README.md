# Linux 部署（备选，仅适用于放弃微信个人号时）

当前仓库的**微信个人号通道**依赖 Windows UIA + 微信 PC 客户端，**不能在 Linux 上运行**；QQ 通道的 `napcat-shell` 也是 Windows QQ 注入方案。Linux 只能完整跑：

- `dafeiyu-router`（8787）
- `dafeiyu-panel`（8790）
- DSH Web / Headless（3080）
- B 站插件（随 DSH profile）
- QQ 适配器（**需要先把 NapCat 换成 Linux/Docker 方案并改启动链，本仓库不含**）

## 目录约定

```text
/opt/dafeiyu          仓库（git clone 或 rsync 上传）
/opt/dafeiyu/data     运行数据（也可挂到 /var/lib/dafeiyu 后符号链接）
/etc/dafeiyu/env      环境变量（参考 deploy/env.server.example）
```

## systemd 单元

`systemd/` 下是示例：`dafeiyu-router.service`、`dafeiyu-panel.service`、`dafeiyu-dsh.service`。

```bash
sudo useradd -r -m -d /opt/dafeiyu dafeiyu || true
sudo mkdir -p /etc/dafeiyu
sudo cp deploy/env.server.example /etc/dafeiyu/env
sudo editor /etc/dafeiyu/env
sudo cp deploy/linux/systemd/*.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now dafeiyu-router dafeiyu-panel dafeiyu-dsh
```

Node 22 与 Python 3.11+ 需自行安装（NodeSource / uv）；`npm install` 按各包的 `package.json` 执行。远程访问用 Tailscale/SSH 隧道，**不要对公网开放 8790/3080**。
