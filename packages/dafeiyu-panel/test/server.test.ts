import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PanelConfig } from "../src/config.js";
import { createPanel } from "../src/server.js";
import { AuditLog } from "../src/store/audit.js";

const TOKEN = "integration-token";

let dir: string;
let server: http.Server | null = null;
let port = 0;
let config: PanelConfig;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dfy-panel-"));
  config = {
    host: "127.0.0.1",
    port: 0,
    token: TOKEN,
    repoRoot: dir,
    dataDir: dir,
    settingsFile: join(dir, "settings.json"),
    profilesFile: join(dir, "profiles.json"),
    auditFile: join(dir, "audit.jsonl"),
    webDir: join(dir, "web"),
  };
  const panel = createPanel({ config, audit: new AuditLog(config.auditFile) });
  server = panel.server;
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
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

/** 用原生 http 发请求：fetch 会规范化路径、禁改 Host，测不了拒绝路径。 */
function request(path: string, headers: Record<string, string> = {}): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path, method: "GET", headers: { Host: `127.0.0.1:${port}`, ...headers } },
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

describe("面板 HTTP 接口", () => {
  it("无 token → 401", async () => {
    expect((await request("/api/health")).status).toBe(401);
  });

  it("错 token → 401", async () => {
    expect((await request("/api/health", { "X-Panel-Token": "wrong" })).status).toBe(401);
  });

  it("跨站 Origin → 403", async () => {
    const res = await request("/api/health", { "X-Panel-Token": TOKEN, Origin: "http://evil.example.com" });
    expect(res.status).toBe(403);
  });

  it("异 Host → 403", async () => {
    const res = await request("/api/health", { "X-Panel-Token": TOKEN, Host: "evil.example.com" });
    expect(res.status).toBe(403);
  });

  it("带 token 的 /api/health 返回面板自检", async () => {
    const res = await request("/api/health", { "X-Panel-Token": TOKEN });
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.version).toBeDefined();
    expect((body.audit as Record<string, unknown>).ok).toBe(true);
  });

  it("/api/audit/verify 正常时 200", async () => {
    const res = await request("/api/audit/verify", { "X-Panel-Token": TOKEN });
    expect(res.status).toBe(200);
    expect((JSON.parse(res.body) as Record<string, unknown>).ok).toBe(true);
  });

  it("路径穿越（含编码）→ 400", async () => {
    expect((await request("/api/../api/health", { "X-Panel-Token": TOKEN })).status).toBe(400);
    expect((await request("/api/%2e%2e/api/health", { "X-Panel-Token": TOKEN })).status).toBe(400);
  });

  it("不存在的接口 → 404", async () => {
    expect((await request("/api/nope", { "X-Panel-Token": TOKEN })).status).toBe(404);
  });

  it("响应不带任何 CORS 头", async () => {
    const res = await request("/api/health", { "X-Panel-Token": TOKEN });
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("拒绝事件写入审计", async () => {
    await request("/api/health");
    const res = await request("/api/audit/verify", { "X-Panel-Token": TOKEN });
    const body = JSON.parse(res.body) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.count as number).toBeGreaterThanOrEqual(1);
  });
});