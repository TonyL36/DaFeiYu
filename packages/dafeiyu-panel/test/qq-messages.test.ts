import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PanelConfig } from "../src/config.js";
import { HttpError } from "../src/errors.js";
import type { ReadOnlyPaths } from "../src/paths.js";
import {
  qqMessageRoutes,
  QQ_ANSWER_MISSED_PATH,
  QQ_MISSED_PATH,
  QQ_SEND_PATH,
  QQ_STATE_PATH,
} from "../src/routes/qq-messages.js";
import type { Handler, UpstreamResult } from "../src/routes/upstream.js";
import { createPanel } from "../src/server.js";
import { AuditLog, type AuditRecord } from "../src/store/audit.js";

const TOKEN = "qq-msg-token";

let dir: string;
let memoryDir: string;
let audit: AuditLog;
let paths: ReadOnlyPaths;
let panelServer: http.Server | null = null;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dfy-qqmsg-"));
  memoryDir = join(dir, "data", "memory", "qq");
  await mkdir(memoryDir, { recursive: true });
  await mkdir(join(dir, "data", "qq"), { recursive: true });
  await writeFile(join(dir, "data", "qq", "bot-account.txt"), "10001\n", "utf8");
  audit = new AuditLog(join(dir, "audit.jsonl"));
  paths = {
    archiveDir: join(dir, "data", "archive"),
    logDir: join(dir, "napcat-shell", "logs"),
    memoryDir,
    wechatMemoryDir: join(dir, "data", "memory", "wechat"),
    qqBotAccountFile: join(dir, "data", "qq", "bot-account.txt"),
  };
  delete process.env.DAFEIYU_QQ_CONTROL_TOKEN;
});

afterEach(async () => {
  if (panelServer) await new Promise<void>((resolve) => panelServer!.close(() => resolve()));
  panelServer = null;
  delete process.env.DAFEIYU_QQ_CONTROL_TOKEN;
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

function request(
  port: number,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<RawResponse> {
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
          ...headers,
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

function upstream(status: number, data: unknown): UpstreamResult {
  return { ok: status >= 200 && status < 300, reachable: true, upstreamStatus: status, data, at: new Date().toISOString() };
}

function okResult(data: unknown): UpstreamResult {
  return upstream(200, data);
}

/** 记忆目录里的会话文件名与 QQ 侧一致：encodeURIComponent(键) + `.jsonl`。 */
async function writeConversation(key: string): Promise<void> {
  await writeFile(
    join(memoryDir, `${encodeURIComponent(key)}.jsonl`),
    `${JSON.stringify({ role: "user", content: "在吗", at: Date.now() })}\n`,
    "utf8",
  );
}

function configOf(): PanelConfig {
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

describe("QQ 联系人（GET /api/qq/contacts）", () => {
  it("只列纯数字私聊：跳过群会话、旧群内单人键、段摘要与笔记本；ownerQQ 取自控制口", async () => {
    process.env.DAFEIYU_QQ_CONTROL_TOKEN = "qq-token";
    await writeConversation("10001:20001");
    await writeConversation("10001:20002");
    await writeConversation("10001:g30001");
    await writeConversation("10001:g30001:u20001");
    await writeFile(join(memoryDir, `${encodeURIComponent("10001:20001.notebook")}.jsonl`), "", "utf8");
    await writeFile(join(memoryDir, "index.json"), "{}", "utf8");

    const seen: string[] = [];
    const probe = async (_target: "qq", path: string): Promise<UpstreamResult> => {
      seen.push(path);
      return okResult({ online: true, ownerId: 10001 });
    };
    const routes = qqMessageRoutes(paths, audit, probe);
    const { port, close } = await serve(routes.contacts);
    try {
      const res = await request(port, "GET", "/contacts");
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body) as {
        ok: boolean;
        ownerQQ: number | null;
        contacts: { uid: number; label: string | null }[];
      };
      expect(body.ok).toBe(true);
      expect(body.ownerQQ).toBe(10001);
      expect(body.contacts.map((item) => item.uid).sort((a, b) => a - b)).toEqual([20001, 20002]);
      expect(body.contacts.every((item) => item.label === null)).toBe(true);
    } finally {
      await close();
    }
    expect(seen).toEqual([QQ_STATE_PATH]);
  });

  it("面板没配控制口令牌时 configured:false、ownerQQ 为 null，但磁盘上的联系人照常列出", async () => {
    await writeConversation("10001:20001");
    const probe = async (): Promise<UpstreamResult> => {
      throw new Error("缺令牌时不该打上游");
    };
    const routes = qqMessageRoutes(paths, audit, probe);
    const { port, close } = await serve(routes.contacts);
    try {
      const res = await request(port, "GET", "/contacts");
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body) as {
        ok: boolean;
        configured?: boolean;
        ownerQQ: number | null;
        contacts: { uid: number }[];
        error?: string;
      };
      expect(body.ok).toBe(true);
      expect(body.configured).toBe(false);
      expect(body.ownerQQ).toBeNull();
      expect(body.contacts.map((item) => item.uid)).toEqual([20001]);
      expect(body.error).toContain("DAFEIYU_QQ_CONTROL_TOKEN");
    } finally {
      await close();
    }
  });
});

describe("发消息（POST /api/qq/send）", () => {
  it("收件人与正文校验不过 → 400，不打上游、不写审计", async () => {
    process.env.DAFEIYU_QQ_CONTROL_TOKEN = "qq-token";
    const calls: unknown[] = [];
    const probe = async (): Promise<UpstreamResult> => {
      calls.push(1);
      return okResult({ ok: true });
    };
    const routes = qqMessageRoutes(paths, audit, probe);
    const { port, close } = await serve(routes.send);
    const bad = [
      { to: 0, text: "hi" },
      { to: -1, text: "hi" },
      { to: [1.5], text: "hi" },
      { to: ["20001"], text: "hi" },
      { to: [], text: "hi" },
      { to: Array.from({ length: 21 }, (_, index) => index + 1), text: "hi" },
      { to: 20001, text: "   " },
      { to: 20001, text: "x".repeat(2_001) },
      { to: 20001, text: "hi", extra: 1 },
    ];
    try {
      for (const body of bad) {
        expect((await request(port, "POST", "/send", body)).status).toBe(400);
      }
    } finally {
      await close();
    }
    expect(calls).toHaveLength(0);
    expect(await records()).toHaveLength(0);
  });

  it("代理 /internal/send：收件人去重、正文透传，审计只记收件人与成败（不记正文）", async () => {
    process.env.DAFEIYU_QQ_CONTROL_TOKEN = "qq-token";
    const calls: { path: string; init?: { method?: string; headers?: Record<string, string>; body?: string } }[] = [];
    const probe = async (
      _target: "qq",
      path: string,
      init?: { method?: string; headers?: Record<string, string>; body?: string },
    ): Promise<UpstreamResult> => {
      calls.push({ path, init });
      return okResult({ ok: true, sent: 2 });
    };
    const routes = qqMessageRoutes(paths, audit, probe);
    const { port, close } = await serve(routes.send);
    try {
      const res = await request(port, "POST", "/send", { to: [20001, 20001, 20002], text: "面板上线了" });
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ ok: true, sent: 2 });
    } finally {
      await close();
    }
    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe(QQ_SEND_PATH);
    expect(JSON.parse(calls[0].init?.body ?? "{}")).toEqual({ to: [20001, 20002], text: "面板上线了" });
    expect(calls[0].init?.headers?.["X-Control-Token"]).toBe("qq-token");
    expect(calls[0].init?.headers?.["Content-Type"]).toBe("application/json");

    const rec = (await records()).find((item) => item.action === "qq.send");
    expect(rec?.target).toBe("qq:20001,20002");
    expect(rec?.result).toBe("ok");
    expect(JSON.stringify(rec)).not.toContain("面板上线了");
  });

  it("上游 4xx 原样回传状态码与 body，审计记 failed", async () => {
    process.env.DAFEIYU_QQ_CONTROL_TOKEN = "qq-token";
    const probe = async (): Promise<UpstreamResult> =>
      upstream(403, { ok: false, error: "该号不在允许名单" });
    const routes = qqMessageRoutes(paths, audit, probe);
    const { port, close } = await serve(routes.send);
    try {
      const res = await request(port, "POST", "/send", { to: [20001], text: "别写进审计的正文" });
      expect(res.status).toBe(403);
      expect(JSON.parse(res.body)).toMatchObject({ ok: false, error: "该号不在允许名单" });
    } finally {
      await close();
    }
    const rec = (await records()).find((item) => item.action === "qq.send");
    expect(rec?.result.startsWith("failed")).toBe(true);
    expect(rec?.result).toContain("403");
    expect(JSON.stringify(rec)).not.toContain("别写进审计的正文");
  });
});

describe("漏回消息（GET /api/qq/missed）", () => {
  it("hours 越界 / 非整数 → 400；上游不可达降级成 items:[]；可达时按窗口透传", async () => {
    process.env.DAFEIYU_QQ_CONTROL_TOKEN = "qq-token";
    let next: UpstreamResult = {
      ok: false,
      reachable: false,
      error: "connect ECONNREFUSED 127.0.0.1:8081",
      at: new Date().toISOString(),
    };
    const calls: string[] = [];
    const probe = async (_target: "qq", path: string): Promise<UpstreamResult> => {
      calls.push(path);
      return next;
    };
    const routes = qqMessageRoutes(paths, audit, probe);
    const { port, close } = await serve(routes.missed);
    try {
      for (const query of ["?hours=0", "?hours=73", "?hours=abc", "?hours=1.5"]) {
        expect((await request(port, "GET", `/missed${query}`)).status).toBe(400);
      }

      const down = await request(port, "GET", "/missed");
      expect(down.status).toBe(200);
      const downBody = JSON.parse(down.body) as { ok: boolean; reachable: boolean; items: unknown[]; hours: number };
      expect(downBody.ok).toBe(false);
      expect(downBody.reachable).toBe(false);
      expect(downBody.items).toEqual([]);
      expect(downBody.hours).toBe(12);

      next = upstream(200, { ok: true, hours: 6, items: [{ uid: 20001, at: "2026-12-02T10:00:00.000Z", text: "在吗" }] });
      const up = await request(port, "GET", "/missed?hours=6");
      expect(up.status).toBe(200);
      const upBody = JSON.parse(up.body) as { ok: boolean; hours: number; items: { uid: number; text: string }[] };
      expect(upBody.ok).toBe(true);
      expect(upBody.hours).toBe(6);
      expect(upBody.items).toHaveLength(1);
      expect(upBody.items[0]).toMatchObject({ uid: 20001, text: "在吗" });
    } finally {
      await close();
    }
    expect(calls).toEqual([`${QQ_MISSED_PATH}?hours=12`, `${QQ_MISSED_PATH}?hours=6`]);
  });
});

describe("补答漏回（POST /api/qq/answer-missed）", () => {
  it("默认 limit=2，透传给控制口并写审计；limit 越界 / 未知字段 → 400", async () => {
    process.env.DAFEIYU_QQ_CONTROL_TOKEN = "qq-token";
    const bodies: unknown[] = [];
    const probe = async (
      _target: "qq",
      _path: string,
      init?: { body?: string },
    ): Promise<UpstreamResult> => {
      bodies.push(JSON.parse(init?.body ?? "{}"));
      return okResult({ ok: true, answered: 2 });
    };
    const routes = qqMessageRoutes(paths, audit, probe);
    const { port, close } = await serve(routes.answerMissed);
    try {
      const res = await request(port, "POST", "/answer-missed", {});
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ ok: true, answered: 2 });

      for (const body of [{ limit: 0 }, { limit: 6 }, { limit: 1.5 }, { limit: "2" }, { limit: 2, foo: 1 }]) {
        expect((await request(port, "POST", "/answer-missed", body)).status).toBe(400);
      }
      expect((await request(port, "POST", "/answer-missed", { limit: 3 })).status).toBe(200);
    } finally {
      await close();
    }
    expect(bodies).toEqual([{ limit: 2 }, { limit: 3 }]);
    const rec = (await records()).find((item) => item.action === "qq.answer-missed");
    expect(rec?.target).toBe(`qq:${QQ_ANSWER_MISSED_PATH}`);
    expect(rec?.result).toBe("ok limit=2");
  });
});

describe("面板层注册与 sudo 闸", () => {
  it("发消息 / 补答没有 sudo 票 → 403；联系人只读不拦", async () => {
    await writeConversation("10001:20001");
    const panel = createPanel({ config: configOf(), audit });
    panelServer = panel.server;
    await new Promise<void>((resolve) => panelServer!.listen(0, "127.0.0.1", resolve));
    const port = (panelServer.address() as AddressInfo).port;
    const auth = { "X-Panel-Token": TOKEN };

    expect((await request(port, "POST", "/api/qq/send", { to: 20001, text: "hi" }, auth)).status).toBe(403);
    expect((await request(port, "POST", "/api/qq/answer-missed", {}, auth)).status).toBe(403);

    const contacts = await request(port, "GET", "/api/qq/contacts", undefined, auth);
    expect(contacts.status).toBe(200);
    const body = JSON.parse(contacts.body) as { contacts: { uid: number }[] };
    expect(body.contacts.map((item) => item.uid)).toEqual([20001]);
  });
});
