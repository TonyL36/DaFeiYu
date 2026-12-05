import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PanelConfig } from "../src/config.js";
import { createPanel } from "../src/server.js";
import { AuditLog } from "../src/store/audit.js";
import { SUDO_TTL_MS, SudoStore } from "../src/store/sudo.js";

const TOKEN = "sudo-compat-token";
const PASSWORD = "sup3r-secret";

let dir: string;
let server: http.Server | null = null;
let port = 0;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dfy-panel-sudo-"));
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

function cookieOf(res: RawResponse): string {
  const raw = res.headers["set-cookie"];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const session = list.find((item) => item.startsWith("dfy_panel_sid="));
  return session ? session.split(";")[0]! : "";
}

/** 设密码并返回会话 Cookie。 */
async function loginCookie(): Promise<string> {
  const res = await request("/api/auth/setup", { method: "POST", body: { password: PASSWORD } });
  expect(res.status).toBe(200);
  return cookieOf(res);
}

async function ticket(cookie: string, password = PASSWORD): Promise<RawResponse> {
  return request("/api/auth/sudo", {
    method: "POST",
    headers: { Cookie: cookie },
    body: { password },
  });
}

async function ticketId(cookie: string): Promise<string> {
  const res = await ticket(cookie);
  expect(res.status).toBe(200);
  return String((JSON.parse(res.body) as { ticket?: unknown }).ticket ?? "");
}

/** 用「改全局语气」当 sudo 闸的探针：无冷却、不碰上游、写盘幂等。 */
function putStyle(headers: Record<string, string>): Promise<RawResponse> {
  return request("/api/style/global", { method: "PUT", headers, body: { preset: "摸鱼" } });
}

describe("sudo 票（单元）", () => {
  it("单次使用：第二次就不认了", () => {
    const store = new SudoStore();
    const t = store.issue("s1");
    expect(store.consume(t.id, "s1")).toBe(true);
    expect(store.consume(t.id, "s1")).toBe(false);
    expect(store.size).toBe(0);
  });

  it("超时作废（TTL 5 分钟）", () => {
    let now = 1_000_000;
    const store = new SudoStore(() => now);
    const t = store.issue("s1");
    expect(t.expiresAt - now).toBe(SUDO_TTL_MS);

    now += SUDO_TTL_MS;
    expect(store.consume(t.id, "s1")).toBe(false);
  });

  it("票绑定会话：别的会话拿去用不了", () => {
    const store = new SudoStore();
    const t = store.issue("s1");
    expect(store.consume(t.id, "s2")).toBe(false);
    // 别会话试过之后票还在，本会话仍能用（避免「撞一下就把票废掉」的拒绝服务面）。
    expect(store.consume(t.id, "s1")).toBe(true);
  });

  it("renew：换一张新票，旧票作废", () => {
    const store = new SudoStore();
    const first = store.issue("s1");
    const second = store.renew(first.id, "s1");
    expect(second).not.toBeNull();
    expect(store.consume(first.id, "s1")).toBe(false);
    expect(store.consume(second!.id, "s1")).toBe(true);
  });

  it("revoke：一次清掉该会话的全部票", () => {
    const store = new SudoStore();
    const a = store.issue("s1");
    const b = store.issue("s1");
    store.revoke("s1");
    expect(store.consume(a.id, "s1")).toBe(false);
    expect(store.consume(b.id, "s1")).toBe(false);
    expect(store.size).toBe(0);
  });

  it("形态不对的票直接拒（不做字符串前缀匹配）", () => {
    const store = new SudoStore();
    store.issue("s1");
    expect(store.consume("short", "s1")).toBe(false);
    expect(store.consume("", "s1")).toBe(false);
    expect(store.consume(null, "s1")).toBe(false);
  });
});

describe("sudo 闸（集成）", () => {
  it("没登录就取票 → 401", async () => {
    expect((await request("/api/auth/sudo", { method: "POST", body: { password: PASSWORD } })).status).toBe(401);
  });

  it("密码不对 → 401，且拿不到票", async () => {
    const cookie = await loginCookie();
    const res = await ticket(cookie, "wrong-password");
    expect(res.status).toBe(401);
    expect(res.body).not.toContain("ticket");
  });

  it("敏感写无票 → 403；有票 → 200；同一张票不能再用第二次", async () => {
    const cookie = await loginCookie();
    expect((await putStyle({ Cookie: cookie })).status).toBe(403);

    const id = await ticketId(cookie);
    expect(id).not.toBe("");
    expect((await putStyle({ Cookie: cookie, "X-Panel-Sudo": id })).status).toBe(200);
    expect((await putStyle({ Cookie: cookie, "X-Panel-Sudo": id })).status).toBe(403);
  });

  it("票绑定会话：另一个会话换的票用不了", async () => {
    const cookie1 = await loginCookie();
    const login = await request("/api/auth/login", { method: "POST", body: { password: PASSWORD } });
    expect(login.status).toBe(200);
    const cookie2 = cookieOf(login);
    expect(cookie2).not.toBe(cookie1);

    const id = await ticketId(cookie2);
    expect((await putStyle({ Cookie: cookie1, "X-Panel-Sudo": id })).status).toBe(403);
    expect((await putStyle({ Cookie: cookie2, "X-Panel-Sudo": id })).status).toBe(200);
  });

  it("renew 续签：旧票即刻作废，新票可用", async () => {
    const cookie = await loginCookie();
    const first = await ticketId(cookie);
    const renewed = await request("/api/auth/sudo", {
      method: "POST",
      headers: { Cookie: cookie, "X-Panel-Sudo": first },
      body: { renew: true },
    });
    expect(renewed.status).toBe(200);
    const second = String((JSON.parse(renewed.body) as { ticket?: unknown }).ticket ?? "");
    expect(second).not.toBe(first);

    expect((await putStyle({ Cookie: cookie, "X-Panel-Sudo": first })).status).toBe(403);
    expect((await putStyle({ Cookie: cookie, "X-Panel-Sudo": second })).status).toBe(200);
  });

  it("拿一张不存在的票续签 → 403", async () => {
    const cookie = await loginCookie();
    const res = await request("/api/auth/sudo", {
      method: "POST",
      headers: { Cookie: cookie, "X-Panel-Sudo": "aaaaaaaaaaaaaaaaaaaaaaaa" },
      body: { renew: true },
    });
    expect(res.status).toBe(403);
  });

  it("退出登录顺带吊销票（X-Panel-Token 通路）", async () => {
    await loginCookie(); // 先设好面板密码（token 通路也要有密码才能换票）
    const headers = { "X-Panel-Token": TOKEN };
    const res = await request("/api/auth/sudo", { method: "POST", headers, body: { password: PASSWORD } });
    const id = String((JSON.parse(res.body) as { ticket?: unknown }).ticket ?? "");
    expect(id).not.toBe("");

    expect((await putStyle({ ...headers, "X-Panel-Sudo": id })).status).toBe(200);

    const again = await request("/api/auth/sudo", { method: "POST", headers, body: { password: PASSWORD } });
    const id2 = String((JSON.parse(again.body) as { ticket?: unknown }).ticket ?? "");
    expect((await request("/api/auth/logout", { method: "POST", headers })).status).toBe(200);
    expect((await putStyle({ ...headers, "X-Panel-Sudo": id2 })).status).toBe(403);
  });

  it("按目标的语气覆盖（PUT /api/style/target/...）同样要 sudo", async () => {
    const cookie = await loginCookie();
    const path = "/api/style/target/user/10001";
    const body = { tsundere: 70 };

    expect((await request(path, { method: "PUT", headers: { Cookie: cookie }, body })).status).toBe(403);
    const id = await ticketId(cookie);
    expect((await request(path, { method: "PUT", headers: { Cookie: cookie, "X-Panel-Sudo": id }, body })).status).toBe(200);
  });

  it("主人账号：闸在字段校验之前，过闸后未配 QQ 控制令牌如实报 configured:false", async () => {
    const cookie = await loginCookie();

    // 无票：即使字段是垃圾，也先被 403 挡下（说明校验没跑在闸前面）。
    const noTicket = await request("/api/account/qq", {
      method: "POST",
      headers: { Cookie: cookie },
      body: { evilField: 1 },
    });
    expect(noTicket.status).toBe(403);

    // 有票 + 白名单外字段 → 400。
    const id = await ticketId(cookie);
    const bad = await request("/api/account/qq", {
      method: "POST",
      headers: { Cookie: cookie, "X-Panel-Sudo": id },
      body: { evilField: 1 },
    });
    expect(bad.status).toBe(400);
    expect(bad.body).toContain("evilField");

    // 有票 + 合法字段，但面板没配 DAFEIYU_QQ_CONTROL_TOKEN → 200 且 configured:false（不伪造成功）。
    const id2 = await ticketId(cookie);
    const ok = await request("/api/account/qq", {
      method: "POST",
      headers: { Cookie: cookie, "X-Panel-Sudo": id2 },
      body: { biliPushTargets: [10001] },
    });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toMatchObject({ ok: false, reachable: false, configured: false });
  });

  it("收件人列表超过上限 → 400（有票也不行）", async () => {
    const cookie = await loginCookie();
    const id = await ticketId(cookie);
    const many = Array.from({ length: 21 }, (_, i) => 10000 + i);
    const res = await request("/api/account/qq", {
      method: "POST",
      headers: { Cookie: cookie, "X-Panel-Sudo": id },
      body: { biliPushTargets: many },
    });
    expect(res.status).toBe(400);
    expect(res.body).toContain("biliPushTargets");
  });

  it("主人账号字段越界 → 400（有票也不行）", async () => {
    const cookie = await loginCookie();
    const id = await ticketId(cookie);
    const res = await request("/api/account/qq", {
      method: "POST",
      headers: { Cookie: cookie, "X-Panel-Sudo": id },
      body: { retentionDays: 999 },
    });
    expect(res.status).toBe(400);
  });

  it("单轮超时越界 → 400；合法值只受上下限约束（60000–3600000 毫秒）", async () => {
    const cookie = await loginCookie();
    for (const agentTimeoutMs of [1_000, 60 * 60_000 + 1]) {
      const id = await ticketId(cookie);
      const res = await request("/api/account/qq", {
        method: "POST",
        headers: { Cookie: cookie, "X-Panel-Sudo": id },
        body: { agentTimeoutMs },
      });
      expect(res.status).toBe(400);
      expect(res.body).toContain("agentTimeoutMs");
    }

    // 合法值能过校验（没配 QQ 控制令牌 → 如实 configured:false，不伪造成功）。
    const id = await ticketId(cookie);
    const ok = await request("/api/account/qq", {
      method: "POST",
      headers: { Cookie: cookie, "X-Panel-Sudo": id },
      body: { agentTimeoutMs: 600_000 },
    });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toMatchObject({ ok: false, configured: false });
  });
});
