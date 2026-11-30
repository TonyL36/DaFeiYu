import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PanelConfig } from "../src/config.js";
import { HttpError } from "../src/errors.js";
import type { LoopbackInit } from "../src/loopback.js";
import { RateLimiter } from "../src/middleware/limits.js";
import { biliLoginRoutes } from "../src/routes/bili-login.js";
import type { Handler, UpstreamResult } from "../src/routes/upstream.js";
import { createPanel } from "../src/server.js";
import { AuditLog, type AuditRecord } from "../src/store/audit.js";

const TOKEN = "p2-token";

let dir: string;
let audit: AuditLog;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dfy-p2-"));
  audit = new AuditLog(join(dir, "audit.jsonl"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

interface RawResponse {
  status: number;
  body: string;
}

interface Served {
  port: number;
  close: () => Promise<void>;
}

/** 把单个 Handler 直接挂到一个临时 http server 上，绕开面板鉴权以便单独测路由逻辑。 */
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

async function actions(): Promise<string[]> {
  const raw = await readFile(join(dir, "audit.jsonl"), "utf8").catch(() => "");
  return raw
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => (JSON.parse(line) as AuditRecord).action);
}

function okResult(data: unknown): UpstreamResult {
  return { ok: true, reachable: true, upstreamStatus: 200, data, at: new Date().toISOString() };
}

describe("B 站扫码登录代理", () => {
  it("start 透传 qr 为 data: URL", async () => {
    const qr = "data:image/png;base64,iVBORw0KGgo=";
    const called: { target: string; path: string; init?: LoopbackInit }[] = [];
    const routes = biliLoginRoutes(audit, new RateLimiter(), async (target, path, init) => {
      called.push({ target, path, init });
      return okResult({ ok: true, key: "k1", url: "https://passport.bilibili.com/x", qr });
    });
    const { port, close } = await serve(routes.start);
    try {
      const res = await request(port, "POST", "/start");
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body) as { data: { qr: string; key: string } };
      expect(body.data.qr).toBe(qr);
      expect(body.data.key).toBe("k1");
      expect(called[0].path).toBe("/api/bili-duty/login/start");
      expect(called[0].init?.method).toBe("POST");
    } finally {
      await close();
    }
    expect(await actions()).toContain("bili.login.start");
  });

  it("start 3 秒内重复发起 → 429 并记审计", async () => {
    const routes = biliLoginRoutes(audit, new RateLimiter(), async () => okResult({ ok: true }));
    const { port, close } = await serve(routes.start);
    try {
      expect((await request(port, "POST", "/start")).status).toBe(200);
      expect((await request(port, "POST", "/start")).status).toBe(429);
    } finally {
      await close();
    }
    const results = (await actions()).filter((a) => a === "bili.login.start");
    expect(results).toHaveLength(2);
  });

  it("poll 只接受 { key }", async () => {
    const routes = biliLoginRoutes(audit, new RateLimiter(), async () => okResult({ ok: true, state: "waiting" }));
    const { port, close } = await serve(routes.poll);
    try {
      expect((await request(port, "POST", "/poll", {})).status).toBe(400);
      expect((await request(port, "POST", "/poll", { key: "a/b" })).status).toBe(400);
      expect((await request(port, "POST", "/poll", { key: "k1", key2: "x" })).status).toBe(400);
      expect((await request(port, "POST", "/poll", { key: "k1" })).status).toBe(200);
    } finally {
      await close();
    }
  });

  it("poll 1 秒内重复 → 429", async () => {
    const routes = biliLoginRoutes(audit, new RateLimiter(), async () => okResult({ ok: true, state: "waiting" }));
    const { port, close } = await serve(routes.poll);
    try {
      expect((await request(port, "POST", "/poll", { key: "k1" })).status).toBe(200);
      expect((await request(port, "POST", "/poll", { key: "k1" })).status).toBe(429);
    } finally {
      await close();
    }
  });

  it("同一 key 的成功结果只写一次审计", async () => {
    let clock = 0;
    const limiter = new RateLimiter(() => clock);
    const routes = biliLoginRoutes(audit, limiter, async () => okResult({ ok: true, state: "ok" }));
    const { port, close } = await serve(routes.poll);
    try {
      expect((await request(port, "POST", "/poll", { key: "k1" })).status).toBe(200);
      clock += 2_000;
      expect((await request(port, "POST", "/poll", { key: "k1" })).status).toBe(200);
    } finally {
      await close();
    }
    expect((await actions()).filter((a) => a === "bili.login.poll")).toHaveLength(1);
  });
});

describe("QQ 掉线证据", () => {
  it("返回未配置探针 + 最新日志尾部（脱敏），且不给结论", async () => {
    const logDir = join(dir, "logs");
    await mkdir(logDir, { recursive: true });
    await writeFile(join(logDir, "old.log"), "旧\n", "utf8");
    await writeFile(join(logDir, "new.log"), "BILI_JCT=deadbeefcafe\n连接断开\n", "utf8");
    process.env.DAFEIYU_QQ_LOG_DIR = logDir;
    delete process.env.DAFEIYU_QQ_CONTROL_TOKEN;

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
    const panel = createPanel({ config, audit });
    const server = panel.server;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const res = await new Promise<RawResponse>((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port,
            path: "/api/diagnostics/qq",
            method: "GET",
            headers: { Host: `127.0.0.1:${port}`, "X-Panel-Token": TOKEN },
          },
          (response) => {
            const chunks: Buffer[] = [];
            response.on("data", (c: Buffer) => chunks.push(c));
            response.on("end", () =>
              resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
            );
          },
        );
        req.on("error", reject);
        req.end();
      });
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body) as {
        state: { configured: boolean };
        log: { file: string; lines: string[] };
        note: string;
      };
      expect(body.state.configured).toBe(false);
      expect(body.log.file).toBe("new.log");
      expect(body.log.lines.join("\n")).not.toContain("deadbeefcafe");
      expect(body.log.lines.join("\n")).toContain("[已脱敏]");
      expect(typeof body.note).toBe("string");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      delete process.env.DAFEIYU_QQ_LOG_DIR;
    }
  });
});