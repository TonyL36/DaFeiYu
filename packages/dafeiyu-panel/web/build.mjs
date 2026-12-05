// 用 esbuild 直接打包前端（绕开 vite/rollup 的 worker 线程，避免在 DSH 子进程里卡住）。
import { build } from "esbuild";
import { mkdirSync, writeFileSync } from "node:fs";

async function main() {
  const version = Date.now().toString(36);
  await build({
    entryPoints: ["src/main.tsx"],
    bundle: true,
    minify: true,
    outdir: "dist/assets",
    outbase: "src",
    entryNames: "index",
    jsx: "automatic",
    loader: { ".tsx": "tsx", ".ts": "ts", ".css": "css" },
    define: { "process.env.NODE_ENV": '"production"' },
    logLevel: "info",
  });

  const html = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="dark" />
    <meta name="referrer" content="no-referrer" />
    <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Ctext y='26' font-size='26'%3E%F0%9F%90%9F%3C/text%3E%3C/svg%3E" />
    <title>大肥鱼 · 控制面板</title>
    <link rel="stylesheet" href="/assets/index.css?v=${version}" />
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/assets/index.js?v=${version}"></script>
  </body>
</html>
`;
  mkdirSync("dist", { recursive: true });
  writeFileSync("dist/index.html", html, "utf8");
  console.log("esbuild build done -> dist/index.html + dist/assets/index.{js,css}");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
