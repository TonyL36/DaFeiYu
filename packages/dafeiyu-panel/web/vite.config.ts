import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

/**
 * 前端构建产物由面板 server 静态托管（`base: "/"`，输出 `web/dist`）。
 *
 * 开发时 `npm run dev` 起在 5173，`/api` 代理到面板 8790：
 *   - changeOrigin 让 Host 变成 127.0.0.1:8790，过面板的 Host 闸；
 *   - 去掉 Origin/Referer，避免 5173 被面板的 Origin 闸拒掉（浏览器会把它们带过来）。
 */
export default defineConfig({
  base: "/",
  plugins: [react()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8790",
        changeOrigin: true,
        configure: (proxy) => {
          proxy.on("proxyReq", (proxyReq) => {
            proxyReq.removeHeader("origin");
            proxyReq.removeHeader("referer");
          });
        },
      },
    },
  },
});