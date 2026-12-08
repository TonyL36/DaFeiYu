/**
 * 静态托管与数据面的分界（P4）。
 *
 * 关键不变量：
 *   - 首屏静态资源不需要 token（浏览器带不了自定义头），但仍拒跨站；
 *   - `/api/*` 依旧四道闸，未知接口仍是 404（不能退化成 index.html）；
 *   - 非白名单扩展名、越界路径、缺失产物都有明确状态码。
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PanelConfig } from "../src/config.js";
import { createPanel } from "../src/server.js";
import { AuditLog } from "../src/store/audit.js";

const TOKEN = "static-token";
const INDEX_HTML = "<!doctype html><title>大肥鱼面板</title><div id=root></div>";

let dir: string;
let webDir: string;
let server: http.Server | null = null;
let port = 0;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dfy-static-"));
  webDir = join(dir, "web");
  await mkdir(join(webDir, "assets"), { recursive: true });
  await writeFile(join(webDir, "index.html"), INDEX_HTML, "utf8");
  await writeFile(join(webDir, "assets", "app.js"), "console.log('panel');", "utf8");
  await writeFile(join(webDir, "secret.txt"), "不该被托管", "utf8");
});

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = null;
  await rm(dir, { recursive: true, force: true });
});

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

async function start(webDirOverride: string = webDir): Promise<void> {
  const config: PanelConfig = {
    host: "127.0.0.1",
    port: 0,
    token: TOKEN,
    repoRoot: dir,
    dataDir: dir,
    settingsFile: join(dir, "settings.json"),
    profilesFile: join(dir, "profiles.json"),
    auditFile: join(dir, "audit.jsonl"),
    webDir: webDirOverride,
  };
  const panel = createPanel({ config, audit: new AuditLog(config.auditFile) });
  server = panel.server;
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
}

function request(path: string, headers: Record<string, string> = {}, method = "GET"): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path, method, headers: { Host: `127.0.0.1:${port}`, ...headers } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("静态托管", () => {
  beforeEach(async () => {
    await start();
  });

  it("首页不需要 token", async () => {
    const res = await request("/");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
    expect(res.body).toBe(INDEX_HTML);
  });

  it("带 hash 的资源不需要 token，类型正确且不缓存（本地面板避免旧 bundle）", async () => {
    const res = await request("/assets/app.js");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/javascript");
    expect(res.headers["cache-control"]).toContain("no-store");
  });

  it("无扩展名的前端路由回 index.html", async () => {
    const res = await request("/style/user/123");
    expect(res.status).toBe(200);
    expect(res.body).toBe(INDEX_HTML);
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("跨站 Origin 读静态资源仍 403", async () => {
    const res = await request("/", { Origin: "http://evil.example.com" });
    expect(res.status).toBe(403);
  });

  it("Sec-Fetch-Site: cross-site 读静态资源仍 403", async () => {
    const res = await request("/assets/app.js", { "Sec-Fetch-Site": "cross-site" });
    expect(res.status).toBe(403);
  });

  it("非白名单扩展名不托管（即使文件真实存在）", async () => {
    expect((await request("/secret.txt")).status).toBe(404);
  });

  it("缺失的静态资源 → 404", async () => {
    expect((await request("/assets/nope.js")).status).toBe(404);
  });

  it("路径穿越仍被前置检查拦掉", async () => {
    expect((await request("/../index.html")).status).toBe(400);
    expect((await request("/%2e%2e/index.html")).status).toBe(400);
  });

  it("HEAD 返回同样的头但没有响应体", async () => {
    const res = await request("/assets/app.js", {}, "HEAD");
    expect(res.status).toBe(200);
    expect(res.body).toBe("");
  });

  it("静态资源不允许写方法", async () => {
    expect((await request("/", {}, "POST")).status).toBe(405);
  });

  it("静态放行不影响数据面：/api/health 无 token 仍 401", async () => {
    expect((await request("/api/health")).status).toBe(401);
  });

  it("静态放行不影响数据面：/api/nope 有 token 仍 404（不退化成 index.html）", async () => {
    const res = await request("/api/nope", { "X-Panel-Token": TOKEN });
    expect(res.status).toBe(404);
    expect(res.body).not.toContain("<div id=root>");
  });
});

describe("静态托管：未构建", () => {
  it("缺 index.html → 503 并提示构建命令", async () => {
    await start(join(dir, "not-built"));
    const res = await request("/");
    expect(res.status).toBe(503);
    expect(res.body).toContain("npm run build");
  });
});