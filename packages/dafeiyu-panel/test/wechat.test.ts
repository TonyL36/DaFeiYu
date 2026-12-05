import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PanelConfig } from "../src/config.js";
import { HttpError } from "../src/errors.js";
import { handleWeChatState, wechatRoutes } from "../src/routes/wechat.js";
import type { Handler, UpstreamResult } from "../src/routes/upstream.js";
import { createPanel } from "../src/server.js";
import { AuditLog, type AuditRecord } from "../src/store/audit.js";

const CONTROL_TOKEN = "wechat-control-token";
const PANEL_TOKEN = "wechat-panel-token";

let dir: string;
let audit: AuditLog;
let config: PanelConfig;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dfy-wechat-"));
  audit = new AuditLog(join(dir, "audit.jsonl"));
  config = {
    host: "127.0.0.1",
    port: 0,
    token: PANEL_TOKEN,
    repoRoot: dir,
    dataDir: dir,
    settingsFile: join(dir, "settings.json"),
    profilesFile: join(dir, "profiles.json"),
    auditFile: join(dir, "audit.jsonl"),
    webDir: join(dir, "web"),
  };
});

afterEach(async () => {
  delete process.env.DAFEIYU_WECHAT_CONTROL_TOKEN;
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

function okResult(data: unknown): UpstreamResult {
  return { ok: true, reachable: true, upstreamStatus: 200, data, at: new Date().toISOString() };
}

interface Call {
  path: string;
  method: string;
  body?: unknown;
  headers?: Record<string, string>;
}

/** 假上游：按 method+path 回放，并把每次调用记下来。 */
function fakeUpstream(
  reply: (call: Call) => UpstreamResult,
  calls: Call[] = [],
): (target: "wechat", path: string, init?: { method?: string; body?: string; headers?: Record<string, string> }) =>
  Promise<UpstreamResult> {
  return async (_target, path, init) => {
    const call: Call = {
      path,
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(init.body) : undefined,
      headers: init?.headers,
    };
    calls.push(call);
    return reply(call);
  };
}

describe("微信通道：缺令牌时不伪造", () => {
  it("只读状态返回 configured:false，且不发出任何请求", async () => {
    const calls: Call[] = [];
    const probe = fakeUpstream(() => {
      throw new Error("不该被调用");
    }, calls);
    const routes = wechatRoutes(audit, probe);
    const { port, close } = await serve(routes.readConfig);
    try {
      const res = await request(port, "GET", "/internal/config");
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body) as { ok: boolean; configured: boolean; error: string };
      expect(body.ok).toBe(false);
      expect(body.configured).toBe(false);
      expect(body.error).toContain("DAFEIYU_WECHAT_CONTROL_TOKEN");
    } finally {
      await close();
    }
    expect(calls).toHaveLength(0);
  });

  it("总览的 /api/wechat/state 同构：没有令牌就如实说未配置", async () => {
    const { port, close } = await serve(handleWeChatState);
    try {
      const res = await request(port, "GET", "/internal/state");
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body) as { ok: boolean; configured: boolean };
      expect(body.ok).toBe(false);
      expect(body.configured).toBe(false);
    } finally {
      await close();
    }
  });

  it("写配置：缺令牌时先过校验，再回 configured:false，不打上游", async () => {
    const calls: Call[] = [];
    const probe = fakeUpstream(() => {
      throw new Error("不该被调用");
    }, calls);
    const routes = wechatRoutes(audit, probe);
    const { port, close } = await serve(routes.writeConfig);
    try {
      const res = await request(port, "POST", "/internal/config", { groupReplyMax: 3 });
      expect(res.status).toBe(200);
      expect((JSON.parse(res.body) as { configured: boolean }).configured).toBe(false);
    } finally {
      await close();
    }
    expect(calls).toHaveLength(0);
    expect(await records()).toHaveLength(0);
  });
});

describe("微信通道：配置写面白名单", () => {
  it("白名单外字段 / 空 patch / 各类非法值一律 400，且不打上游", async () => {
    process.env.DAFEIYU_WECHAT_CONTROL_TOKEN = CONTROL_TOKEN;
    const calls: Call[] = [];
    const probe = fakeUpstream(() => okResult({ ok: true }), calls);
    const routes = wechatRoutes(audit, probe);
    const { port, close } = await serve(routes.writeConfig);
    try {
      // 端口类与未知键不可写
      expect((await request(port, "POST", "/c", { sidecarPort: 9000 })).status).toBe(400);
      expect((await request(port, "POST", "/c", { controlPort: 9001 })).status).toBe(400);
      expect((await request(port, "POST", "/c", { ownerWxid: "wxid_a", restart: true })).status).toBe(400);
      expect((await request(port, "POST", "/c", {})).status).toBe(400);

      // 逐字段类型 / 范围
      expect((await request(port, "POST", "/c", { enabled: "yes" })).status).toBe(400);
      expect((await request(port, "POST", "/c", { ownerWxid: "   " })).status).toBe(400);
      expect((await request(port, "POST", "/c", { ownerWxid: 123 })).status).toBe(400);
      expect((await request(port, "POST", "/c", { ownerAlias: "" })).status).toBe(400);
      expect((await request(port, "POST", "/c", { groups: "1@chatroom" })).status).toBe(400);
      expect((await request(port, "POST", "/c", { groups: ["有 空格@chatroom"] })).status).toBe(400);
      expect((await request(port, "POST", "/c", { groups: Array(51).fill("1@chatroom") })).status).toBe(400);
      // 空 triggers 会被微信侧回落默认值，面板这层直接拒
      expect((await request(port, "POST", "/c", { groupTriggers: [] })).status).toBe(400);
      expect((await request(port, "POST", "/c", { groupTriggers: Array(11).fill("鱼") })).status).toBe(400);
      expect((await request(port, "POST", "/c", { groupReplyWindowMs: 999 })).status).toBe(400);
      expect((await request(port, "POST", "/c", { groupReplyWindowMs: 600_001 })).status).toBe(400);
      expect((await request(port, "POST", "/c", { groupReplyWindowMs: 1.5 })).status).toBe(400);
      expect((await request(port, "POST", "/c", { groupReplyMax: 0 })).status).toBe(400);
      expect((await request(port, "POST", "/c", { groupReplyMax: 21 })).status).toBe(400);
      expect((await request(port, "POST", "/c", { historyMaxMessages: 0 })).status).toBe(400);
      expect((await request(port, "POST", "/c", { historyMaxMessages: 51 })).status).toBe(400);
    } finally {
      await close();
    }
    expect(calls).toHaveLength(0);
    expect(await records()).toHaveLength(0);
  });

  it("空 groups 是合法值：先读 before 再合并写入，落审计", async () => {
    process.env.DAFEIYU_WECHAT_CONTROL_TOKEN = CONTROL_TOKEN;
    const before = { enabled: true, ownerWxid: "wxid_a", groups: ["1@chatroom"], groupReplyMax: 2 };
    const calls: Call[] = [];
    const probe = fakeUpstream((call) => {
      if (call.method === "POST") return okResult({ ok: true, config: { ...before, groups: [], groupReplyMax: 3 } });
      return okResult({ ok: true, path: "data/wechat/config.json", config: before });
    }, calls);
    const routes = wechatRoutes(audit, probe);
    const { port, close } = await serve(routes.writeConfig);
    try {
      const res = await request(port, "POST", "/internal/config", { groups: [], groupReplyMax: 3 });
      expect(res.status).toBe(200);
      expect((JSON.parse(res.body) as { ok: boolean }).ok).toBe(true);
    } finally {
      await close();
    }

    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /internal/config",
      "POST /internal/config",
    ]);
    expect(calls[0].headers?.["X-Control-Token"]).toBe(CONTROL_TOKEN);
    expect(calls[1].body).toEqual({ groups: [], groupReplyMax: 3 });
    expect(calls[1].headers?.["X-Control-Token"]).toBe(CONTROL_TOKEN);

    const list = await records();
    expect(list).toHaveLength(1);
    expect(list[0].action).toBe("wechat.config.update");
    expect(list[0].before).toEqual(before);
    expect(list[0].after).toEqual({ patch: { groups: [], groupReplyMax: 3 }, config: { ...before, groups: [], groupReplyMax: 3 } });
    expect(list[0].result).toBe("ok");
  });

  it("群 id 去重后透传，不重复写入", async () => {
    process.env.DAFEIYU_WECHAT_CONTROL_TOKEN = CONTROL_TOKEN;
    const calls: Call[] = [];
    const probe = fakeUpstream(() => okResult({ ok: true }), calls);
    const routes = wechatRoutes(audit, probe);
    const { port, close } = await serve(routes.writeConfig);
    try {
      expect((await request(port, "POST", "/c", { groups: ["1@chatroom", "1@chatroom"] })).status).toBe(200);
    } finally {
      await close();
    }
    expect(calls[1].body).toEqual({ groups: ["1@chatroom"] });
  });
});

describe("微信通道：给主人发私聊", () => {
  it("只接受 text，收件人由服务端从状态取", async () => {
    process.env.DAFEIYU_WECHAT_CONTROL_TOKEN = CONTROL_TOKEN;
    const calls: Call[] = [];
    const probe = fakeUpstream((call) => {
      if (call.path === "/internal/state") return okResult({ online: true, ownerWxid: "wxid_owner_real" });
      return okResult({ ok: true });
    }, calls);
    const routes = wechatRoutes(audit, probe);
    const { port, close } = await serve(routes.sendOwner);
    try {
      expect((await request(port, "POST", "/s", { to: "wxid_evil", text: "你好" })).status).toBe(400);
      expect((await request(port, "POST", "/s", { text: "   " })).status).toBe(400);
      expect((await request(port, "POST", "/s", { text: "x".repeat(2_001) })).status).toBe(400);

      const res = await request(port, "POST", "/s", { text: "面板上线了" });
      expect(res.status).toBe(200);
      expect((JSON.parse(res.body) as { ok: boolean }).ok).toBe(true);
    } finally {
      await close();
    }

    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /internal/state",
      "POST /internal/send-private",
    ]);
    expect(calls[1].body).toEqual({ to: "wxid_owner_real", text: "面板上线了" });
    expect(calls[1].headers?.["X-Control-Token"]).toBe(CONTROL_TOKEN);
    const rec = (await records()).find((r) => r.action === "wechat.send-owner");
    expect(rec?.result).toBe("ok");
  });

  it("主人还是占位 wxid 时不发消息，记 owner-unknown", async () => {
    process.env.DAFEIYU_WECHAT_CONTROL_TOKEN = CONTROL_TOKEN;
    const calls: Call[] = [];
    const probe = fakeUpstream(() => okResult({ online: true, ownerWxid: "wxid_owner0001" }), calls);
    const routes = wechatRoutes(audit, probe);
    const { port, close } = await serve(routes.sendOwner);
    try {
      const res = await request(port, "POST", "/s", { text: "喂" });
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body) as { ok: boolean; error: string };
      expect(body.ok).toBe(false);
      expect(body.error).toContain("未发送");
    } finally {
      await close();
    }
    expect(calls.map((c) => c.path)).toEqual(["/internal/state"]);
    expect((await records()).find((r) => r.action === "wechat.send-owner")?.result).toBe("owner-unknown");
  });

  it("状态读不到时不发送，也不猜收件人", async () => {
    process.env.DAFEIYU_WECHAT_CONTROL_TOKEN = CONTROL_TOKEN;
    const calls: Call[] = [];
    const probe = fakeUpstream(
      () => ({ ok: false, reachable: false, error: "连接失败", at: new Date().toISOString() }),
      calls,
    );
    const routes = wechatRoutes(audit, probe);
    const { port, close } = await serve(routes.sendOwner);
    try {
      const res = await request(port, "POST", "/s", { text: "喂" });
      expect(res.status).toBe(200);
      expect((JSON.parse(res.body) as { ok: boolean }).ok).toBe(false);
    } finally {
      await close();
    }
    expect(calls.map((c) => c.path)).toEqual(["/internal/state"]);
    const rec = (await records()).find((r) => r.action === "wechat.send-owner");
    expect(rec?.result).toContain("reachable=false");
  });
});

describe("微信通道：面板五道闸", () => {
  it("读要令牌；写要 sudo 票；未配控制口令牌时写面如实回 configured:false", async () => {
    const panel = createPanel({ config, audit });
    await new Promise<void>((resolve) => panel.server.listen(0, "127.0.0.1", resolve));
    const port = (panel.server.address() as AddressInfo).port;
    const auth = { "X-Panel-Token": PANEL_TOKEN };
    const password = "wechat-panel-secret";
    try {
      await request(port, "POST", "/api/auth/setup", { password }, auth);

      // 没有面板令牌 → 401
      expect((await request(port, "GET", "/api/wechat/state")).status).toBe(401);
      // 面板控制口令牌没配 → 200 + configured:false（不伪造在线）
      const state = await request(port, "GET", "/api/wechat/state", undefined, auth);
      expect(state.status).toBe(200);
      expect((JSON.parse(state.body) as { configured: boolean }).configured).toBe(false);

      // 写面没有 sudo 票 → 403
      expect((await request(port, "POST", "/api/wechat/config", { enabled: false }, auth)).status).toBe(403);

      // 拿票后能过闸，但缺控制口令牌仍如实回 configured:false
      const issued = await request(port, "POST", "/api/auth/sudo", { password }, auth);
      expect(issued.status).toBe(200);
      const ticket = (JSON.parse(issued.body) as { ticket: string }).ticket;
      const written = await request(port, "POST", "/api/wechat/config", { enabled: false }, {
        ...auth,
        "X-Panel-Sudo": ticket,
      });
      expect(written.status).toBe(200);
      expect((JSON.parse(written.body) as { configured: boolean }).configured).toBe(false);

      // 发私聊也要 sudo 票
      expect((await request(port, "POST", "/api/wechat/send-owner", { text: "喂" }, auth)).status).toBe(403);
    } finally {
      await new Promise<void>((resolve) => panel.server.close(() => resolve()));
    }
  });
});