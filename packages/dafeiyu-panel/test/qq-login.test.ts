import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PanelConfig } from "../src/config.js";
import { HttpError } from "../src/errors.js";
import { RateLimiter } from "../src/middleware/limits.js";
import {
  NAPCAT_QUICK_LIST_PATH,
  NAPCAT_QUICK_SET_PATH,
  NAPCAT_REFRESH_PATH,
  NAPCAT_STATUS_PATH,
  type NapCatClient,
  type NapCatResult,
  type QrcodeSnapshot,
} from "../src/napcat.js";
import { qqLoginRoutes } from "../src/routes/qq-login.js";
import type { Handler } from "../src/routes/upstream.js";
import { AuditLog, type AuditRecord } from "../src/store/audit.js";

const TOKEN = "qq-login-token";
const QR = { dataUrl: "data:image/png;base64,iVBORw0KGgo=", at: new Date().toISOString() };

let dir: string;
let audit: AuditLog;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dfy-qq-login-"));
  audit = new AuditLog(join(dir, "audit.jsonl"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function makeConfig(): PanelConfig {
  return {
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
}

function ok(data: unknown): NapCatResult {
  return { ok: true, reachable: true, configured: true, upstreamStatus: 200, data, at: "2026-11-29T00:00:00.000Z" };
}

interface FakeClient extends NapCatClient {
  calls: { path: string; body: Record<string, unknown> }[];
}

/** 注入式假客户端：不真打 6099，只记录被调用的路径与请求体。 */
function fakeClient(
  resolve: (path: string, body: Record<string, unknown>) => NapCatResult,
  qr: QrcodeSnapshot | null = null,
): FakeClient {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  return {
    calls,
    async call(path: string, body: Record<string, unknown> = {}): Promise<NapCatResult> {
      calls.push({ path, body });
      return resolve(path, body);
    },
    async qrcodeImage(): Promise<QrcodeSnapshot | null> {
      return qr;
    },
  };
}

interface RawResponse {
  status: number;
  body: string;
}

interface Served {
  port: number;
  close: () => Promise<void>;
}

/** 把单个 Handler 直接挂到临时 http server 上，绕开面板鉴权单测路由逻辑。 */
function serve(handler: Handler): Promise<Served> {
  const server = http.createServer((req, res) => {
    handler(req, res).catch((error: unknown) => {
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof Error ? error.message : String(error);
      if (res.headersSent) {
        res.end();
        return;
      }
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: message }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: (server.address() as AddressInfo).port,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

function request(port: number, method: string, path: string, body?: unknown): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        headers: {
          Host: `127.0.0.1:${port}`,
          "Content-Type": "application/json",
          ...(payload ? { "Content-Length": Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

async function records(): Promise<AuditRecord[]> {
  const raw = await readFile(join(dir, "audit.jsonl"), "utf8").catch(() => "");
  return raw
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as AuditRecord);
}

describe("QQ 一键重登 state", () => {
  it("一次取齐登录态 + 快速登录账号 + 二维码图片", async () => {
    const client = fakeClient((path) => {
      if (path === NAPCAT_STATUS_PATH) return ok({ isLogin: false, loginPhase: "waiting_qrcode", qrcodeurl: "private-login-url" });
      if (path === NAPCAT_QUICK_LIST_PATH) return ok([{ uin: "10001" }]);
      throw new Error(`未预期的上游路径：${path}`);
    }, QR);
    const { port, close } = await serve(qqLoginRoutes(makeConfig(), audit, client).state);
    try {
      const res = await request(port, "GET", "/state");
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body) as {
        ok: boolean;
        data: { status: { isLogin: boolean }; accounts: unknown[]; qrcode: string; qrcodeAt: string };
      };
      expect(body.ok).toBe(true);
      expect(body.data.status.isLogin).toBe(false);
      expect(body.data.status).not.toHaveProperty("qrcodeurl");
      expect(body.data.accounts).toEqual([{ uin: "10001" }]);
      expect(body.data.qrcode).toBe(QR.dataUrl);
      expect(body.data.qrcodeAt).toBe(QR.at);
      expect(client.calls.map(({ path }) => path)).toEqual([NAPCAT_STATUS_PATH, NAPCAT_QUICK_LIST_PATH]);
    } finally {
      await close();
    }
  });

  it.each([
    { name: "已登录", status: { isLogin: true }, qr: QR },
    { name: "仍在生成", status: { isLogin: false, loginPhase: "generating_qrcode" }, qr: QR },
    { name: "本地图片过期", status: { isLogin: false, loginPhase: "waiting_qrcode" }, qr: { ...QR, at: "2000-01-01T00:00:00.000Z" } },
  ])("$name 时不返回旧二维码", async ({ status, qr }) => {
    const client = fakeClient((path) => ok(path === NAPCAT_STATUS_PATH ? status : []), qr);
    const { port, close } = await serve(qqLoginRoutes(makeConfig(), audit, client).state);
    try {
      const res = await request(port, "GET", "/state");
      expect(JSON.parse(res.body).data).toMatchObject({ qrcode: null, qrcodeAt: null });
    } finally {
      await close();
    }
  });

  it("上游不可达时如实回 ok:false（不伪造在线，也不补请求）", async () => {
    const client = fakeClient(() => ({
      ok: false,
      reachable: false,
      configured: false,
      error: "读不到令牌",
      at: "2026-11-29T00:00:00.000Z",
    }));
    const { port, close } = await serve(qqLoginRoutes(makeConfig(), audit, client).state);
    try {
      const res = await request(port, "GET", "/state");
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body) as { ok: boolean; configured: boolean };
      expect(body.ok).toBe(false);
      expect(body.configured).toBe(false);
    } finally {
      await close();
    }
    expect(client.calls).toHaveLength(1);
  });
});

describe("QQ 一键重登 start", () => {
  it("只接受 quick（正整数 QQ 号）", async () => {
    const routes = qqLoginRoutes(makeConfig(), audit, fakeClient(() => ok({})));
    const { port, close } = await serve(routes.start);
    try {
      expect((await request(port, "POST", "/start", { nope: 1 })).status).toBe(400);
      expect((await request(port, "POST", "/start", { quick: 0 })).status).toBe(400);
      expect((await request(port, "POST", "/start", { quick: 1.5 })).status).toBe(400);
      expect((await request(port, "POST", "/start", { quick: "10001" })).status).toBe(400);
    } finally {
      await close();
    }
  });

  it("带 quick → 调 SetQuickLogin 并写一次审计", async () => {
    const client = fakeClient((path) =>
      path === NAPCAT_QUICK_SET_PATH ? ok({ result: true, message: "ok" }) : ok({}),
    );
    const { port, close } = await serve(qqLoginRoutes(makeConfig(), audit, client).start);
    try {
      const res = await request(port, "POST", "/start", { quick: 10001 });
      expect(res.status).toBe(200);
      expect(client.calls[0].path).toBe(NAPCAT_QUICK_SET_PATH);
      expect(client.calls[0].body).toEqual({ uin: 10001 });
    } finally {
      await close();
    }
    const hit = (await records()).filter((r) => r.action === "qq.login" && r.result.includes("quick:10001"));
    expect(hit).toHaveLength(1);
  });

  it("不带 quick → 请求换码，不在新图片落盘前回传旧图片", async () => {
    const previousQr = { ...QR, at: new Date(Date.now() - 30_000).toISOString() };
    let qr = previousQr;
    const client = fakeClient((path) => {
      if (path === NAPCAT_STATUS_PATH) return ok({ isLogin: false, loginPhase: "waiting_qrcode" });
      if (path === NAPCAT_QUICK_LIST_PATH) return ok([]);
      return ok({}); // RefreshQRcode
    });
    client.qrcodeImage = async () => qr;
    const routes = qqLoginRoutes(makeConfig(), audit, client);
    const start = await serve(routes.start);
    const state = await serve(routes.state);
    try {
      const res = await request(start.port, "POST", "/start", {});
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body).data.qrcode).toBeNull();
      qr = { ...QR, at: new Date().toISOString() };
      const next = await request(state.port, "GET", "/state");
      expect(JSON.parse(next.body).data.qrcode).toBe(QR.dataUrl);
    } finally {
      await start.close();
      await state.close();
    }
    expect(client.calls[0].path).toBe(NAPCAT_REFRESH_PATH);
    expect(client.calls.filter(({ path }) => path === NAPCAT_REFRESH_PATH)).toHaveLength(1);
  });

  it("6099 不可达时不重复请求，并保留连接失败原因", async () => {
    const client = fakeClient(() => ({
      ok: false,
      reachable: false,
      configured: true,
      error: "6099 连不上",
      at: new Date().toISOString(),
    }));
    const { port, close } = await serve(qqLoginRoutes(makeConfig(), audit, client).start);
    try {
      const res = await request(port, "POST", "/start", {});
      expect(JSON.parse(res.body)).toMatchObject({ ok: false, reachable: false, error: "6099 连不上" });
      expect(client.calls.map(({ path }) => path)).toEqual([NAPCAT_REFRESH_PATH]);
    } finally {
      await close();
    }
  });

  it("3 秒内重复发起 → 429 并记审计", async () => {
    const routes = qqLoginRoutes(makeConfig(), audit, fakeClient(() => ok({})));
    const { port, close } = await serve(routes.start);
    try {
      expect((await request(port, "POST", "/start", { quick: 10001 })).status).toBe(200);
      expect((await request(port, "POST", "/start", { quick: 10001 })).status).toBe(429);
    } finally {
      await close();
    }
    const hit = (await records()).filter((r) => r.action === "qq.login");
    expect(hit).toHaveLength(2);
  });
});

describe("QQ 一键重登 poll", () => {
  it("只接受 refresh", async () => {
    const routes = qqLoginRoutes(makeConfig(), audit, fakeClient((path) => {
      if (path === NAPCAT_STATUS_PATH) return ok({ isLogin: false });
      return ok([]);
    }));
    const { port, close } = await serve(routes.poll);
    try {
      expect((await request(port, "POST", "/poll", { other: 1 })).status).toBe(400);
      expect((await request(port, "POST", "/poll", {})).status).toBe(200);
    } finally {
      await close();
    }
  });

  it("refresh:true 时先刷新二维码", async () => {
    const client = fakeClient((path) => {
      if (path === NAPCAT_STATUS_PATH) return ok({ isOffline: false });
      return ok([]);
    });
    const { port, close } = await serve(qqLoginRoutes(makeConfig(), audit, client).poll);
    try {
      expect((await request(port, "POST", "/poll", { refresh: true })).status).toBe(200);
    } finally {
      await close();
    }
    expect(client.calls[0].path).toBe(NAPCAT_REFRESH_PATH);
  });

  it("登录成功终态只上报一次", async () => {
    let clock = 0;
    const client = fakeClient((path) => {
      if (path === NAPCAT_STATUS_PATH) return ok({ isLogin: true });
      return ok([]);
    });
    const routes = qqLoginRoutes(makeConfig(), audit, client, new RateLimiter(() => clock));
    const { port, close } = await serve(routes.poll);
    try {
      expect((await request(port, "POST", "/poll", {})).status).toBe(200);
      clock += 2_000;
      expect((await request(port, "POST", "/poll", {})).status).toBe(200);
    } finally {
      await close();
    }
    const terminal = (await records()).filter((r) => r.action === "qq.login" && r.result === "online");
    expect(terminal).toHaveLength(1);
  });

  it("1 秒内重复轮询 → 429", async () => {
    const client = fakeClient((path) => {
      if (path === NAPCAT_STATUS_PATH) return ok({ isLogin: false });
      return ok([]);
    });
    const { port, close } = await serve(qqLoginRoutes(makeConfig(), audit, client).poll);
    try {
      expect((await request(port, "POST", "/poll", {})).status).toBe(200);
      expect((await request(port, "POST", "/poll", {})).status).toBe(429);
    } finally {
      await close();
    }
  });
});
