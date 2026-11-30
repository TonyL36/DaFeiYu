import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PanelConfig } from "../src/config.js";
import { createPanel } from "../src/server.js";
import { AuditLog } from "../src/store/audit.js";

const TOKEN = "compat-token";
const PASSWORD = "sup3r-secret";

let dir: string;
let server: http.Server | null = null;
let port = 0;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dfy-panel-auth-"));
  const config: PanelConfig = {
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

interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
}

function request(path: string, options: RequestOptions = {}): Promise<RawResponse> {
  const { method = "GET", headers = {}, body } = options;
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        headers: {
          Host: `127.0.0.1:${port}`,
          ...(payload ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(payload)) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** 从 Set-Cookie 里取出会话 Cookie 的 `name=value` 片段。 */
function cookieOf(res: RawResponse): string {
  const raw = res.headers["set-cookie"];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const session = list.find((item) => item.startsWith("dfy_panel_sid="));
  return session ? session.split(";")[0]! : "";
}

async function setup(): Promise<RawResponse> {
  return request("/api/auth/setup", { method: "POST", body: { password: PASSWORD } });
}

async function authState(headers: Record<string, string> = {}): Promise<Record<string, unknown>> {
  const res = await request("/api/auth/state", { headers });
  return JSON.parse(res.body) as Record<string, unknown>;
}

describe("密码登录", () => {
  it("首次打开：needsSetup 且未登录，无需 token 即可访问", async () => {
    const res = await request("/api/auth/state");
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true, needsSetup: true, authenticated: false });
  });

  it("设置密码：成功即登录，Cookie 带 HttpOnly + SameSite=Strict，落盘不含明文", async () => {
    const res = await setup();
    expect(res.status).toBe(200);
    const cookie = res.headers["set-cookie"];
    const raw = (Array.isArray(cookie) ? cookie[0] : cookie) ?? "";
    expect(raw).toContain("HttpOnly");
    expect(raw).toContain("SameSite=Strict");

    const record = JSON.parse(await readFile(join(dir, "credentials.json"), "utf8")) as Record<string, unknown>;
    expect(record.algo).toBe("scrypt");
    expect(typeof record.hash).toBe("string");
    expect(JSON.stringify(record)).not.toContain(PASSWORD);

    expect(await authState()).toMatchObject({ needsSetup: false, authenticated: false });
    const health = await request("/api/health", { headers: { Cookie: cookieOf(res) } });
    expect(health.status).toBe(200);
  });

  it("已设过密码后再 setup → 409", async () => {
    expect((await setup()).status).toBe(200);
    expect((await setup()).status).toBe(409);
  });

  it("密码太短 → 400", async () => {
    const res = await request("/api/auth/setup", { method: "POST", body: { password: "short" } });
    expect(res.status).toBe(400);
  });

  it("请求体夹带别的字段 → 400", async () => {
    const res = await request("/api/auth/setup", { method: "POST", body: { password: PASSWORD, user: "root" } });
    expect(res.status).toBe(400);
  });

  it("密码不对 → 401", async () => {
    expect((await setup()).status).toBe(200);
    const res = await request("/api/auth/login", { method: "POST", body: { password: "wrong-password" } });
    expect(res.status).toBe(401);
  });

  it("密码正确 → 200 + 会话 Cookie，之后带 Cookie 可访问数据面", async () => {
    expect((await setup()).status).toBe(200);
    const res = await request("/api/auth/login", { method: "POST", body: { password: PASSWORD } });
    expect(res.status).toBe(200);
    const cookie = cookieOf(res);
    expect(cookie).not.toBe("");
    expect((await request("/api/health", { headers: { Cookie: cookie } })).status).toBe(200);
  });

  it("登录失败后立刻重试 → 429（指数退避）", async () => {
    expect((await setup()).status).toBe(200);
    expect((await request("/api/auth/login", { method: "POST", body: { password: "wrong-password" } })).status).toBe(401);
    expect((await request("/api/auth/login", { method: "POST", body: { password: "wrong-password" } })).status).toBe(429);
  });

  it("注销：Cookie 下发 Max-Age=0，旧会话随即失效", async () => {
    const cookie = cookieOf(await setup());
    expect(cookie).not.toBe("");
    const logout = await request("/api/auth/logout", { method: "POST", headers: { Cookie: cookie } });
    expect(logout.status).toBe(200);
    expect(String(logout.headers["set-cookie"])).toContain("Max-Age=0");
    expect((await request("/api/health", { headers: { Cookie: cookie } })).status).toBe(401);
  });

  it("凭据文件损坏：state 如实报错，不静默当成没设过密码", async () => {
    await writeFile(join(dir, "credentials.json"), "not-json", "utf8");
    const state = await authState();
    expect(state.needsSetup).toBe(false);
    expect(String(state.error)).toContain("credentials.json");
    expect((await request("/api/auth/login", { method: "POST", body: { password: PASSWORD } })).status).toBe(500);
  });

  it("/api/auth/* 仍挡异 Host 与跨站 Origin", async () => {
    expect((await request("/api/auth/state", { headers: { Host: "evil.example.com" } })).status).toBe(403);
    expect((await request("/api/auth/state", { headers: { Origin: "http://evil.example.com" } })).status).toBe(403);
  });

  it("兼容通路：带正确 X-Panel-Token 依然统计为已登录", async () => {
    expect((await setup()).status).toBe(200);
    expect(await authState({ "X-Panel-Token": TOKEN })).toMatchObject({ authenticated: true });
  });
});