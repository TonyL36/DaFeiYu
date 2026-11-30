import http from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { QQAdapter } from "../src/adapter.js";
import { DEFAULT_OWNER_QQ, ConfigStore, type QqConfig } from "../src/config.js";
import { startControlServer } from "../src/control.js";

const TOKEN = "control-token";
const OWNER = 2281612947;

interface SentCall {
  to: number;
  text: string;
}

function makeAdapter(): { adapter: QQAdapter; sent: SentCall[] } {
  const sent: SentCall[] = [];
  const stub = {
    isOnline: () => true,
    ownerQQ: OWNER,
    status: {
      online: true,
      lastOnlineAt: new Date().toISOString(),
      offlineMs: 0,
      connections: 1,
      personaSource: "napcat-shell/persona.md",
      agentEnabled: true,
      ownerId: OWNER,
      groupWhitelist: [123456],
      visionEnabled: false,
    },
    sendPrivate: (to: number, text: string) => {
      sent.push({ to, text });
      return true;
    },
  };
  return { adapter: stub as unknown as QQAdapter, sent };
}

let server: Server | null = null;
let port = 0;

beforeEach(() => {
  delete process.env.DAFEIYU_QQ_CONTROL;
});

afterEach(async () => {
  if (!server) return;
  const closing = server;
  server = null;
  await new Promise<void>((resolve) => closing.close(() => resolve()));
});

async function start(token: string | undefined = TOKEN): Promise<void> {
  const { adapter } = makeAdapter();
  const result = startControlServer({ adapter, port: 0, token, log: () => {} });
  if (!result) throw new Error("控制口应已启动");
  server = result.server;
  if (!server.listening) await once(server, "listening");
  port = (server.address() as AddressInfo).port;
}

interface RawResponse {
  status: number;
  body: string;
}

function request(method: string, path: string, body?: unknown, token?: string): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        headers: {
          ...(token ? { "X-Control-Token": token } : {}),
          ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe("QQ 控制口", () => {
  it("没配 token 时不启动（不裸奔监听）", () => {
    const { adapter } = makeAdapter();
    const messages: string[] = [];
    const result = startControlServer({ adapter, port: 0, token: "", log: (m) => messages.push(m) });
    expect(result).toBeNull();
    expect(messages.join("\n")).toContain("不启动");
  });

  it("DAFEIYU_QQ_CONTROL=0 时不启动", () => {
    process.env.DAFEIYU_QQ_CONTROL = "0";
    const { adapter } = makeAdapter();
    expect(startControlServer({ adapter, port: 0, token: TOKEN, log: () => {} })).toBeNull();
  });

  it("缺 token → 401", async () => {
    await start();
    expect((await request("GET", "/internal/health")).status).toBe(401);
  });

  it("错 token → 401", async () => {
    await start();
    expect((await request("GET", "/internal/health", undefined, "nope")).status).toBe(401);
  });

  it("GET /internal/state 返回状态快照", async () => {
    await start();
    const res = await request("GET", "/internal/state", undefined, TOKEN);
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.ownerId).toBe(OWNER);
    expect(body.online).toBe(true);
  });

  it("发私聊给他人 → 403", async () => {
    await start();
    const res = await request("POST", "/internal/send-private", { to: 10001, text: "hi" }, TOKEN);
    expect(res.status).toBe(403);
  });

  it("发私聊给主人 → 200", async () => {
    const { adapter, sent } = makeAdapter();
    const result = startControlServer({ adapter, port: 0, token: TOKEN, log: () => {} });
    server = result!.server;
    if (!server.listening) await once(server, "listening");
    port = (server.address() as AddressInfo).port;

    const res = await request("POST", "/internal/send-private", { to: OWNER, text: "主人你好" }, TOKEN);
    expect(res.status).toBe(200);
    expect((JSON.parse(res.body) as Record<string, unknown>).delivered).toBe(true);
    expect(sent).toEqual([{ to: OWNER, text: "主人你好" }]);
  });

  it("未知路由 → 404", async () => {
    await start();
    expect((await request("GET", "/internal/nope", undefined, TOKEN)).status).toBe(404);
  });
});

describe("QQ 控制口 · 运行时配置", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dafeiyu-qq-config-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function makeStore(): ConfigStore {
    return new ConfigStore({ file: join(dir, "qq", "config.json"), env: {}, log: () => {} });
  }

  async function startWithConfig(store: ConfigStore | undefined, onApply?: (config: QqConfig) => void): Promise<void> {
    const { adapter } = makeAdapter();
    const result = startControlServer({
      adapter,
      port: 0,
      token: TOKEN,
      config: store,
      applyConfig: onApply,
      log: () => {},
    });
    if (!result) throw new Error("控制口应已启动");
    server = result.server;
    if (!server.listening) await once(server, "listening");
    port = (server.address() as AddressInfo).port;
  }

  it("未注入 ConfigStore 时配置路由返回 501", async () => {
    await startWithConfig(undefined);
    expect((await request("GET", "/internal/config", undefined, TOKEN)).status).toBe(501);
    expect((await request("POST", "/internal/reload", undefined, TOKEN)).status).toBe(501);
  });

  it("GET 返回文件路径与当前配置", async () => {
    const store = makeStore();
    await startWithConfig(store);
    const res = await request("GET", "/internal/config", undefined, TOKEN);
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { ok: boolean; path: string; config: { ownerQQ: number } };
    expect(body.ok).toBe(true);
    expect(body.path).toBe(store.path);
    expect(body.config.ownerQQ).toBe(DEFAULT_OWNER_QQ);
  });

  it("POST 不认识的字段 → 400，且不落盘", async () => {
    const store = makeStore();
    await startWithConfig(store);
    const res = await request("POST", "/internal/config", { nope: 1 }, TOKEN);
    expect(res.status).toBe(400);
    expect(existsSync(store.path)).toBe(false);
  });

  it("POST 空对象 → 400", async () => {
    const store = makeStore();
    await startWithConfig(store);
    expect((await request("POST", "/internal/config", {}, TOKEN)).status).toBe(400);
  });

  it("POST 合法字段 → 200，写盘并即时生效", async () => {
    const store = makeStore();
    const appliedConfigs: QqConfig[] = [];
    await startWithConfig(store, (config) => appliedConfigs.push(config));

    const res = await request("POST", "/internal/config", { ownerQQ: 10086, groups: [111, 222] }, TOKEN);
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as {
      config: { ownerQQ: number; groups: number[] };
      restartRequired: string[];
    };
    expect(body.config.ownerQQ).toBe(10086);
    expect(body.config.groups).toEqual([111, 222]);
    expect(body.restartRequired).toEqual([]);

    // applyConfig 即时回调一次，带的是生效后的配置。
    expect(appliedConfigs).toHaveLength(1);
    expect(appliedConfigs[0].ownerQQ).toBe(10086);

    // 已原子落盘：另起一个 store 重读能拿到。
    const reread = new ConfigStore({ file: store.path, env: {}, log: () => {} });
    expect(reread.get().ownerQQ).toBe(10086);
    expect(reread.get().groups).toEqual([111, 222]);
  });

  it("POST 改 retentionDays → 返回 restartRequired 提示", async () => {
    const store = makeStore();
    await startWithConfig(store, () => {});
    const res = await request("POST", "/internal/config", { retentionDays: 30 }, TOKEN);
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { restartRequired: string[] };
    expect(body.restartRequired.join()).toContain("retentionDays");
  });

  it("POST /internal/reload 从磁盘重读外部改动", async () => {
    const store = makeStore();
    const appliedConfigs: QqConfig[] = [];
    await startWithConfig(store, (config) => appliedConfigs.push(config));

    // 模拟面板/手工在进程外改了文件。
    mkdirSync(join(dir, "qq"), { recursive: true });
    writeFileSync(
      store.path,
      JSON.stringify({ ownerQQ: 99999, groups: [7], biliPushEnabled: true, biliPushTargets: [], historyMaxMessages: 12, retentionDays: 10 }),
      "utf-8",
    );

    const res = await request("POST", "/internal/reload", undefined, TOKEN);
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { config: { ownerQQ: number; groups: number[] } };
    expect(body.config.ownerQQ).toBe(99999);
    expect(body.config.groups).toEqual([7]);
    expect(appliedConfigs[appliedConfigs.length - 1].ownerQQ).toBe(99999);
  });
});