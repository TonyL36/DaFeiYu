/**
 * 前端静态托管（P4）。
 *
 * 与 `/api/*` 的区别：浏览器首屏 `<script src>` / `<link href>` 带不了自定义头，
 * 所以静态资源只做 Host / Sec-Fetch-Site / Origin 三道闸（由 server 调用），
 * 不校验 token；真正的数据面仍在 `/api/*`，那一条路四道闸一个都不能少。
 *
 * 约束：
 *   - 只放行扩展名白名单内的文件，其余 404；
 *   - 解析后的真实路径必须仍在 webDir 内（双保险，不依赖上面的路径检查）；
 *   - 无扩展名的路径一律回 index.html（SPA 路由）；
 *   - 未构建（缺 index.html）时回 503 并提示构建命令，而不是空白页。
 */
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";
import { HttpError } from "./errors.js";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

export interface StaticOptions {
  webDir: string;
  pathname: string;
}

/** 解码 URL 路径片段；非法编码直接 400。 */
function decodePath(pathname: string): string {
  try {
    return decodeURIComponent(pathname);
  } catch {
    throw new HttpError(400, "请求路径编码非法");
  }
}

function inside(webDir: string, target: string): boolean {
  return target === webDir || target.startsWith(webDir + sep);
}

async function readFileOrNull(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path);
  } catch {
    return null;
  }
}

/**
 * 处理一次静态请求。调用方已完成 Origin 三道闸与路径安全检查。
 * 抛 HttpError 表示 4xx/5xx，正常则写响应。
 */
export async function serveStatic(
  req: IncomingMessage,
  res: ServerResponse,
  options: StaticOptions,
): Promise<void> {
  const method = req.method ?? "GET";
  if (method !== "GET" && method !== "HEAD") {
    throw new HttpError(405, `静态资源只支持 GET/HEAD，收到 ${method}`);
  }

  const webDir = resolve(options.webDir);
  const decoded = decodePath(options.pathname);
  const rel = decoded.replace(/^\/+/, "");
  const ext = extname(rel).toLowerCase();

  // 带扩展名：只认白名单；无扩展名：SPA 路由，一律回 index.html。
  let target: string;
  let cacheControl: string;
  if (!ext) {
    target = resolve(webDir, "index.html");
    cacheControl = "no-store";
  } else {
    const type = MIME[ext];
    if (!type) throw new HttpError(404, `不托管该类型的静态资源：${ext}`);
    target = resolve(webDir, rel);
    if (!inside(webDir, target)) throw new HttpError(404, "静态资源路径越界");
    // 本地面板：宁可每次重新拉取，也不要在浏览器里留半天的旧 bundle。
    cacheControl = "no-store";
  }

  const body = await readFileOrNull(target);
  if (!body) {
    if (!ext) {
      throw new HttpError(
        503,
        `前端尚未构建：缺少 ${target}。请先在 packages/dafeiyu-panel/web 下执行 npm install && npm run build`,
      );
    }
    throw new HttpError(404, `找不到静态资源：${decoded}`);
  }

  res.writeHead(200, {
    "Content-Type": MIME[ext || ".html"],
    "Content-Length": body.length,
    "Cache-Control": cacheControl,
    "X-Content-Type-Options": "nosniff",
  });
  res.end(method === "HEAD" ? undefined : body);
}