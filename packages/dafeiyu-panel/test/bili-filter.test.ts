import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PanelConfig } from "../src/config.js";
import { HttpError } from "../src/errors.js";
import { biliFilterRoutes } from "../src/routes/bili-filter.js";
import type { Handler } from "../src/routes/upstream.js";
import { AuditLog } from "../src/store/audit.js";

let dir: string;
let config: PanelConfig;
let audit: AuditLog;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dfy-bili-filter-"));
  audit = new AuditLog(join(dir, "audit.jsonl"));
  config = {
    host: "127.0.0.1",
    port: 0,
    token: "t",
    repoRoot: dir,
    dataDir: dir,
    settingsFile: join(dir, "settings.json"),
    profilesFile: join(dir, "profiles.json"),
    auditFile: join(dir, "audit.jsonl"),
    webDir: join(dir, "web"),
  };
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function serve(handler: Handler): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    handler(req, res).catch((error: unknown) => {
      const status = error instanceof HttpError ? error.status : 500;
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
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

function call(port: number, method: string, body?: unknown): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/",
        method,
        headers: {
          Host: `127.0.0.1:${port}`,
          "Content-Type": "application/json",
          ...(payload ? { "Content-Length": Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        let text = "";
        res.on("data", (chunk) => { text += String(chunk); });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(text || "{}") }));
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe("B站低价值筛选配置", () => {
  it("读回默认值，写面只接受白名单字段并落盘", async () => {
    const routes = biliFilterRoutes(config, audit);
    const read = await serve(routes.read);
    const write = await serve(routes.write);
    try {
      const before = await call(read.port, "GET");
      expect(before.status).toBe(200);
      expect(before.json.config).toMatchObject({ filterEnabled: true, minPlay: 1000, minComments: 10, dropMode: "either", deepMinPlay: 1000 });

      const bad = await call(write.port, "POST", { keywords: ["KPL"] });
      expect(bad.status).toBe(400);

      const saved = await call(write.port, "POST", { minPlay: 50, dropMode: "either", filterEnabled: false });
      expect(saved.status).toBe(200);
      expect(saved.json.config).toMatchObject({ minPlay: 50, dropMode: "either", filterEnabled: false });

      const raw = JSON.parse(await readFile(join(dir, ".dsh", "bili-duty", "config.json"), "utf-8"));
      expect(raw).toMatchObject({ minPlay: 50, dropMode: "either", filterEnabled: false });
      expect(raw.keywords).toBeUndefined();
    } finally {
      await read.close();
      await write.close();
    }
  });
});
