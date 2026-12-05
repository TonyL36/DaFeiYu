import http from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import type { QQAdapter } from "../src/adapter";
import { startControlServer, type ControlReply } from "../src/control";

const TOKEN = "control-token";

function makeAdapter(): QQAdapter {
  const stub = {
    isOnline: () => true,
    ownerQQ: 10001,
    status: {
      online: true,
      lastOnlineAt: new Date().toISOString(),
      offlineMs: 0,
      connections: 1,
      personaSource: "-",
      agentEnabled: true,
      ownerId: 10001,
      groupWhitelist: [],
      visionEnabled: false,
    },
    sendPrivate: () => true,
  };
  return stub as unknown as QQAdapter;
}

let server: Server | null = null;
let port = 0;

afterEach(async () => {
  if (!server) return;
  const closing = server;
  server = null;
  await new Promise<void>((resolve) => closing.close(() => resolve()));
});

async function start(options: {
  send?: (body: Record<string, unknown>) => ControlReply | Promise<ControlReply>;
  missed?: (hours: number) => ControlReply | Promise<ControlReply>;
  answerMissed?: (limit: number) => ControlReply | Promise<ControlReply>;
}): Promise<void> {
  const result = startControlServer({ adapter: makeAdapter(), port: 0, token: TOKEN, log: () => {}, ...options });
  if (!result) throw new Error("控制口应已启动");
  server = result.server;
  if (!server.listening) await once(server, "listening");
  port = (server.address() as AddressInfo).port;
}

function request(method: string, path: string, body?: unknown, token = TOKEN): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        headers: { "Content-Type": "application/json", "X-Control-Token": token },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf-8");
          resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null });
        });
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

describe("控制口：主动发送 / 漏回", () => {
  it("POST /internal/send 把 body 交给回调，原样回传状态码与 JSON", async () => {
    let seen: Record<string, unknown> | null = null;
    await start({
      send: (body) => {
        seen = body;
        return { status: 200, payload: { ok: true, results: [{ to: 2, status: "accepted" }] } };
      },
    });
    const res = await request("POST", "/internal/send", { to: [2], text: "在吗" });
    expect(res.status).toBe(200);
    expect(seen).toEqual({ to: [2], text: "在吗" });
    expect(res.body.results[0].status).toBe("accepted");
  });

  it("GET /internal/missed 透传 hours，缺省 12", async () => {
    const seen: number[] = [];
    await start({
      missed: (h) => {
        seen.push(h);
        return { status: 200, payload: { ok: true, hours: h, items: [] } };
      },
    });
    const six = await request("GET", "/internal/missed?hours=6");
    const def = await request("GET", "/internal/missed");
    expect(seen).toEqual([6, 12]);
    expect(six.body.hours).toBe(6);
    expect(def.body.hours).toBe(12);
  });

  it("POST /internal/answer-missed 校验 limit 1–5", async () => {
    let seen = 0;
    await start({
      answerMissed: (limit) => {
        seen = limit;
        return { status: 200, payload: { ok: true, answered: 0, results: [], skipped: 0 } };
      },
    });
    expect((await request("POST", "/internal/answer-missed", { limit: 3 })).status).toBe(200);
    expect(seen).toBe(3);
    expect((await request("POST", "/internal/answer-missed", { limit: 9 })).status).toBe(400);
  });

  it("没配回调时如实 501，而不是假装成功", async () => {
    await start({});
    expect((await request("POST", "/internal/send", { to: [2], text: "x" })).status).toBe(501);
    expect((await request("GET", "/internal/missed")).status).toBe(501);
    expect((await request("POST", "/internal/answer-missed", { limit: 2 })).status).toBe(501);
  });
});
