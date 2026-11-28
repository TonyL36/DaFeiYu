import { QQAdapter } from "./adapter";

const port = Number(process.env.DAFEIYU_QQ_PORT ?? 8080);
const routerUrl = process.env.DAFEIYU_ROUTER_URL ?? "http://localhost:8787/v1";
const accessToken = process.env.DAFEIYU_QQ_ACCESS_TOKEN;

const adapter = new QQAdapter({ port, routerUrl, accessToken });

// eslint-disable-next-line no-console
console.log(`[dafeiyu-qq] reverse-WS server on ws://localhost:${port}`);
// eslint-disable-next-line no-console
console.log(`[dafeiyu-qq] forwarding to router at ${routerUrl}`);

process.on("SIGINT", () => {
  adapter.close();
  process.exit(0);
});
