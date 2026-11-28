# 大肥鱼（DaFeiYu）

自研的 DSH 插件基座个人 AI 伙伴：本地对话 + （后续）QQ 通道 + B 站能力 + 服务器常驻。

## 目录
- `docs/superpowers/specs/` — 设计文档
- `docs/superpowers/plans/` — 实现计划
- `docs/install-log/` — 安装留痕
- `packages/dafeiyu-router/` — 模型两层路由（免费模型 / 千问，可择 DeepSeek）
- `config/persona/` — 大肥鱼人设

## 快速开始（本地对话）
1. 装 Node >= 24.9.0
2. `npx @deepseek-ai/dsh@0.2.2-rc.5 web`
3. 打开输出的本地地址，添加工作目录 `d:\DaFeiYu`
4. Settings→Models 配置你自己的 OpenAI 兼容供应商（千问 / 免费模型）

## 路由模块
```
cd packages/dafeiyu-router
npm install
npm test
```

## 安全
- 密钥只放本机 `.env` / DSH Settings，绝不入库。
