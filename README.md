# 大肥鱼（DaFeiYu）

自研的 DSH 插件基座个人 AI 伙伴：本地对话 + （后续）QQ 通道 + B 站能力 + 服务器常驻。

## 目录
- `docs/superpowers/specs/` — 设计文档
- `docs/superpowers/plans/` — 实现计划
- `docs/install-log/` — 安装留痕
- `packages/dafeiyu-router/` — 模型两层路由（免费模型 / 千问，可择 DeepSeek）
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
npm test        # 25 个测试
npm start       # 启动代理（端口 8787）
```

核心文件：
- `src/classify.ts` — 输入复杂度分类（L1/L2）
- `src/route.ts` — 按层级 + priority 选供应商
- `src/config.ts` — 从 YAML 读注册表 + 读 DSH 密钥
- `src/proxy.ts` — 转发请求到真实供应商
- `src/server.ts` — HTTP 代理服务

注册表在项目根 `dafeiyu.providers.yml`（不含密钥）。换供应商只改这个文件。

## 安全
- 密钥只放本机 `.env` / DSH Settings，绝不入库。
