# 大肥鱼（DaFeiYu）

基于 DSH 的个人 AI 伙伴。当前已有本地路由、QQ 私聊文字通道、**微信个人号私聊通道（本机实测通过）**和部分 B 站能力；服务器常驻尚未交付。

## 当前进度

以 [项目主清单](docs/project-checklist.md) 为唯一当前状态入口，包含原始 R1–R7、最早 MVP1 任务和剩余执行顺序。

已确认下一阶段包含 QQ 原生搜索、多轮对话、分类归档、统一人设，以及 **QQ 看图 + 本地表情库**，不包含实时生图。设计获批不表示这些功能已经上线。

## 目录
- `docs/superpowers/specs/` — 设计文档
- `docs/superpowers/plans/` — 实现计划
- `docs/install-log/` — 安装留痕
- `packages/dafeiyu-router/` — 模型两层路由（免费模型 / 千问，可择 DeepSeek）
- `packages/dafeiyu-qq/` — QQ 私聊文字通道与 B 站日报桥
- `packages/dafeiyu-wechat/` — 微信个人号通道（Node 适配器 + 本地 Python UIA/DB sidecar）
- `config/persona/` — 大肥鱼人设

## 快速开始（本地对话）

### 1. 启动路由代理（必须先启动）

代理把 DSH 的请求按「简单/复杂」自动分流到免费模型或千问。

```powershell
cd packages/dafeiyu-router
npm install
npm start
# → [dafeiyu-router] listening on http://localhost:8787
```

代理会自动从 `d:\DaFeiYu\.dsh\.credentials.yaml` 读取已配置的 API 密钥，无需重复填写。

### 2. 启动 DSH

```powershell
$env:DSH_HOME="d:\DaFeiYu\.dsh"
npx -y @deepseek-ai/dsh@0.2.2-rc.5 web
```

打开输出的本地地址（带 token），添加工作目录 `d:\DaFeiYu`。

DSH 已预配置为默认走 `dafeiyu-router` 代理——你不需要手动选模型，代理会自动判断：

| 输入特征 | 路由 | 实际模型 |
|---|---|---|
| 短闲聊、简单问答 | L1 | 智谱 `glm-4.7-flash`（免费） |
| 含「写代码/总结/分析」等关键词、长文本、需工具 | L2 | 千问 token-plan `qwen4-max` |

### 3. 验证

- 发「你好」→ 应走 L1（智谱免费层高峰期限流属正常）
- 发「帮我写代码实现快速排序」→ 应走 L2（千问，正常返回）

## 路由模块

`packages/dafeiyu-router/` — 两层路由 + OpenAI 兼容代理。

```
cd packages/dafeiyu-router
npm test        # 运行当前路由测试，验收记录见项目主清单
npm start       # 启动代理（端口 8787）
```

核心文件：
- `src/classify.ts` — 输入复杂度分类（L1/L2）
- `src/route.ts` — 按层级 + priority 选供应商
- `src/config.ts` — 从 YAML 读注册表 + 读 DSH 密钥
- `src/proxy.ts` — 转发请求到真实供应商
- `src/server.ts` — HTTP 代理服务

注册表在项目根 `dafeiyu.providers.yml`（不含密钥）。换供应商只改这个文件。

## 微信通道（个人号，本机私聊实测通过）

读走本地库解密（SQLCipher），写走 UIA 点击/Layout（微信窗口需保持可交互）。两个进程都只绑 `127.0.0.1`，缺 token 不启动。

```powershell
# 1. sidecar（127.0.0.1:8082）
cd packages/dafeiyu-wechat/sidecar
$env:DAFEIYU_WECHAT_SIDECAR_TOKEN="<随机串>"
$env:DAFEIYU_WECHAT_CONTROL_TOKEN="<随机串>"
python wechat_sidecar.py

# 2. Node 通道（控制口 127.0.0.1:8083，面板后续从这里接）
cd packages/dafeiyu-wechat
$env:DAFEIYU_WECHAT_SIDECAR_TOKEN="<同上>"
$env:DAFEIYU_WECHAT_CONTROL_TOKEN="<同上>"
npm start
```

- 权限：主人私聊 → 完整工具集；其他私聊与所有群聊 → 受限工具集（无 shell/文件/子代理等）
- 群聊默认不响应，需在 `data/wechat/config.json` 的 `groups` 里加 `xxx@chatroom` 白名单
- 停用：`$env:DAFEIYU_WECHAT=0`
- 设计、风险与实机验收记录：[微信通道设计](docs/superpowers/specs/2026-11-30-dafeiyu-wechat-design.md)

## 安全
- 密钥只放本机 `.env` / DSH Settings，绝不入库。
