/**
 * 面板启动入口。
 *
 * 只做四件事：读配置（非回环地址即拒启）→ 准备数据目录 → 起服务 → 记一条启动审计。
 * 浏览器入口用密码登录，首次打开页面时设置密码；DAFEIYU_PANEL_TOKEN 只作脚本兼容通路。
 */
import { mkdir } from "node:fs/promises";
import { loadConfig } from "./config.js";
import { createPanel, PANEL_VERSION } from "./server.js";
import { AuditLog } from "./store/audit.js";

async function main(): Promise<void> {
  const config = loadConfig();
  await mkdir(config.dataDir, { recursive: true });

  const audit = new AuditLog(config.auditFile);
  await audit.append({
    actor: "panel",
    action: "panel.start",
    target: `${config.host}:${config.port}`,
    after: { version: PANEL_VERSION },
    result: "ok",
  });

  const { server } = createPanel({ config, audit });

  server.on("error", (error) => {
    console.error("[panel] 监听失败：", error.message);
    process.exit(1);
  });

  server.listen(config.port, config.host, () => {
    console.log(`[panel] 大肥鱼控制面板已启动：http://${config.host}:${config.port}`);
    console.log(`[panel] 数据目录：${config.dataDir}`);
    console.log("[panel] 浏览器打开后首次设置密码，之后用密码登录（忘记密码：删掉 data/panel/credentials.json 再刷新）");
    if (config.token) {
      console.log("[panel] 兼容通路可用：请求头 X-Panel-Token（来自 DAFEIYU_PANEL_TOKEN）");
    } else {
      console.log("[panel] 未设置 DAFEIYU_PANEL_TOKEN：只能用网页密码登录（脚本调用需要它）");
    }
  });

  const shutdown = (signal: string) => {
    console.log(`[panel] 收到 ${signal}，正在关闭…`);
    server.close(() => process.exit(0));
    // 兜底：5 秒内没关干净就强退
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((error: unknown) => {
  console.error("[panel] 启动失败：", error instanceof Error ? error.message : error);
  process.exit(1);
});