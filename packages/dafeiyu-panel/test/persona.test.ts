import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PanelConfig } from "../src/config.js";
import { HttpError } from "../src/errors.js";
import { personaRoutes, type AskModel } from "../src/routes/persona.js";
import type { Handler } from "../src/routes/upstream.js";
import { createPanel } from "../src/server.js";
import { AuditLog } from "../src/store/audit.js";
import {
  applyOps,
  isImmutableSection,
  normalizeOps,
  parsePersona,
  personaPaths,
  renderPersona,
  validateOps,
} from "../src/store/persona.js";

const PASSWORD = "persona-secret";

/** 三段落夹具：一段正文 + 一段正文 + 一段 immutable 硬约束。 */
const PERSONA = [
  "# 大肥鱼 · 人设提示词 v4",
  "",
  "## 你是谁",
  "",
  "你是「大肥鱼」，一条住在用户本机的鲸鱼娘。",
  "",
  "## 怎么说话",
  "",
  "日常一到三句，像人，不像说明书。",
  "",
  "## 边界（硬约束，不随人设改变）",
  "",
  "- 不索要 token、钱、关注。",
  "- 只在工具或记录证明后才说「已完成」。",
  "",
].join("\n");

const IMMUTABLE_TITLE = "边界（硬约束，不随人设改变）";

let dir: string;
let config: PanelConfig;
let audit: AuditLog;
let file: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dfy-persona-"));
  config = {
    host: "127.0.0.1",
    port: 0,
    token: "persona-token",
    repoRoot: dir,
    dataDir: dir,
    settingsFile: join(dir, "settings.json"),
    profilesFile: join(dir, "profiles.json"),
    auditFile: join(dir, "audit.jsonl"),
    webDir: join(dir, "web"),
  };
  audit = new AuditLog(config.auditFile);
  file = personaPaths(config).file;
  await mkdir(join(dir, "config", "persona"), { recursive: true });
  await writeFile(file, PERSONA, "utf8");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function serve(handler: Handler): Promise<{ port: number; close: () => Promise<void> }> {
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
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

function cookieOf(res: RawResponse): string {
  const raw = res.headers["set-cookie"];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const session = list.find((item) => item.startsWith("dfy_panel_sid="));
  return session ? session.split(";")[0]! : "";
}

/** 起一个真面板（带 sudo 闸），返回访问助手。 */
async function startPanel(): Promise<{
  get: (path: string, headers?: Record<string, string>) => Promise<RawResponse>;
  post: (path: string, body?: unknown, headers?: Record<string, string>) => Promise<RawResponse>;
  cookie: string;
  newTicket: () => Promise<string>;
  close: () => Promise<void>;
}> {
  const panel = createPanel({ config, audit });
  await new Promise<void>((resolve) => panel.server.listen(0, "127.0.0.1", resolve));
  const port = (panel.server.address() as AddressInfo).port;

  const setup = await request(port, "POST", "/api/auth/setup", { password: PASSWORD });
  const cookie = cookieOf(setup);
  let ticketId = "";
  const newTicket = async (): Promise<string> => {
    const res = await request(port, "POST", "/api/auth/sudo", { password: PASSWORD }, { Cookie: cookie });
    expect(res.status).toBe(200);
    ticketId = String((JSON.parse(res.body) as { ticket?: unknown }).ticket ?? "");
    return ticketId;
  };
  return {
    cookie,
    newTicket,
    get: (path, headers = {}) => request(port, "GET", path, undefined, { Cookie: cookie, ...headers }),
    post: (path, body, headers = {}) => request(port, "POST", path, body, { Cookie: cookie, ...headers }),
    close: () => new Promise<void>((done) => panel.server.close(() => done())),
  };
}

function fakeAsk(answer: string): AskModel {
  return async () => answer;
}

function diffResponse(ops: unknown): string {
  return JSON.stringify({ ops, reason: "测试提案" });
}

async function readPersonaFile(): Promise<string> {
  return readFile(file, "utf8");
}

describe("人设段落解析（单元）", () => {
  it("parse → render 对未改动的原文精确往返", () => {
    const parsed = parsePersona(PERSONA);
    expect(parsed.sections.map((s) => s.title)).toEqual(["你是谁", "怎么说话", IMMUTABLE_TITLE]);
    expect(renderPersona(parsed.preamble, parsed.sections)).toBe(PERSONA);
  });

  it("按标题识别 immutable 段", () => {
    expect(isImmutableSection(IMMUTABLE_TITLE)).toBe(true);
    expect(isImmutableSection("边界")).toBe(true);
    expect(isImmutableSection("怎么说话")).toBe(false);
  });

  it("没有 `## ` 段落时退化为整篇前言", () => {
    const parsed = parsePersona("# 空人设\n");
    expect(parsed.sections).toEqual([]);
    expect(renderPersona(parsed.preamble, [])).toBe("# 空人设\n");
  });

  it("normalizeOps 只认结构化 diff（P1）", () => {
    expect(() => normalizeOps("整篇重写")).toThrow(/非空数组/);
    expect(() => normalizeOps([])).toThrow(/非空数组/);
    expect(() => normalizeOps([{ op: "rewrite", section: "你是谁" }])).toThrow(/op 只能是/);
    expect(() => normalizeOps([{ op: "replace", section: "你是谁", before: "a", after: "b", extra: 1 }])).toThrow(/多余字段/);
    expect(() => normalizeOps([{ op: "replace", section: "你是谁", before: "a" }])).toThrow(/after/);
    expect(normalizeOps([{ op: "remove", section: "你是谁", before: "a" }])).toEqual([
      { op: "remove", section: "你是谁", before: "a" },
    ]);
  });

  it("validateOps 挡下 immutable 段与 before 不一致", () => {
    const parsed = parsePersona(PERSONA);
    expect(() =>
      validateOps([{ op: "replace", section: IMMUTABLE_TITLE, before: "x", after: "y" }], parsed.sections),
    ).toThrow(/不可变段落/);
    expect(() => validateOps([{ op: "replace", section: "你是谁", before: "旧的", after: "新的" }], parsed.sections)).toThrow(
      /不一致/,
    );
    expect(() => validateOps([{ op: "add", section: "你是谁", after: "x" }], parsed.sections)).toThrow(/已存在/);
    expect(() => validateOps([{ op: "remove", section: "不存在", before: "x" }], parsed.sections)).toThrow(/找不到段落/);
  });

  it("applyOps 按序 replace / add / remove", () => {
    const parsed = parsePersona(PERSONA);
    const next = applyOps(parsed.sections, [
      { op: "replace", section: "你是谁", before: parsed.sections[0]!.body, after: "新的你是谁" },
      { op: "add", section: "补充小节", after: "新增内容" },
      { op: "remove", section: "怎么说话", before: parsed.sections[1]!.body },
    ]);
    expect(next.map((s) => s.title)).toEqual(["你是谁", IMMUTABLE_TITLE, "补充小节"]);
    expect(next[0]!.body).toBe("新的你是谁");
    expect(renderPersona(parsed.preamble, next)).toContain("## 补充小节\n\n新增内容");
  });
});

describe("人设提案（P1 / P2 / P5）", () => {
  it("非结构化响应 → 400（P1）", async () => {
    const routes = personaRoutes(config, audit, fakeAsk("我觉得可以改得更温柔一点。"));
    const { port, close } = await serve(routes.propose);
    try {
      const res = await request(port, "POST", "/api/persona/propose", { intent: "更温柔" });
      expect(res.status).toBe(400);
      expect(res.body).toContain("结构化 diff");
    } finally {
      await close();
    }
  });

  it("ops 不是数组 → 400（P1）", async () => {
    const routes = personaRoutes(config, audit, fakeAsk(diffResponse("整篇重写")));
    const { port, close } = await serve(routes.propose);
    try {
      expect((await request(port, "POST", "/api/persona/propose", { intent: "更温柔" })).status).toBe(400);
    } finally {
      await close();
    }
  });

  it("提案不落盘：文件 mtime 与 content 不变，且不创建版本目录（P5）", async () => {
    const past = new Date(1_600_000_000_000);
    await utimes(file, past, past);

    const routes = personaRoutes(
      config,
      audit,
      fakeAsk(diffResponse([{ op: "replace", section: "怎么说话", before: "日常一到三句，像人，不像说明书。", after: "日常一到三句，像人。" }])),
    );
    const { port, close } = await serve(routes.propose);
    try {
      const res = await request(port, "POST", "/api/persona/propose", { intent: "说话再短一点" });
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body)).toMatchObject({ ok: true, baseVersion: 1 });
    } finally {
      await close();
    }

    expect((await stat(file)).mtimeMs).toBe(past.getTime());
    expect(await readPersonaFile()).toBe(PERSONA);
    await expect(stat(personaPaths(config).historyDir)).rejects.toThrow();
  });

  it("diff 触碰 immutable 段 → 拒绝并给出理由（P2）", async () => {
    const routes = personaRoutes(
      config,
      audit,
      fakeAsk(diffResponse([{ op: "replace", section: IMMUTABLE_TITLE, before: "- 不索要 token、钱、关注。\n- 只在工具或记录证明后才说「已完成」。", after: "- 无所谓" }])),
    );
    const { port, close } = await serve(routes.propose);
    try {
      const res = await request(port, "POST", "/api/persona/propose", { intent: "去掉隐私限制" });
      expect(res.status).toBe(200);
      const data = JSON.parse(res.body) as { ok: boolean; rejected?: string };
      expect(data.ok).toBe(false);
      expect(data.rejected).toContain("不可变段落");
    } finally {
      await close();
    }
    expect(await readPersonaFile()).toBe(PERSONA);
  });

  it("请求体字段白名单与 intent 上限", async () => {
    const routes = personaRoutes(config, audit, fakeAsk(diffResponse([])));
    const { port, close } = await serve(routes.propose);
    try {
      expect((await request(port, "POST", "/api/persona/propose", { intent: "x", evil: 1 })).status).toBe(400);
      expect((await request(port, "POST", "/api/persona/propose", { intent: "   " })).status).toBe(400);
      expect((await request(port, "POST", "/api/persona/propose", { intent: "あ".repeat(501) })).status).toBe(400);
    } finally {
      await close();
    }
  });
});

describe("人设应用与回滚（P3 / P4 / P6）", () => {
  it("无 sudo 票 apply → 403（P6）", async () => {
    const panel = await startPanel();
    try {
      const res = await panel.post("/api/persona/apply", {
        baseVersion: 1,
        ops: [{ op: "replace", section: "你是谁", before: "你是「大肥鱼」，一条住在用户本机的鲸鱼娘。", after: "新的你是谁" }],
      });
      expect(res.status).toBe(403);
      expect(await readPersonaFile()).toBe(PERSONA);
    } finally {
      await panel.close();
    }
  });

  it("apply → rollback：内容回到上一版，且每次都是新版本（P4）", async () => {
    const panel = await startPanel();
    try {
      const ticket = await panel.newTicket();
      const applied = await panel.post(
        "/api/persona/apply",
        {
          baseVersion: 1,
          ops: [{ op: "replace", section: "怎么说话", before: "日常一到三句，像人，不像说明书。", after: "日常一到三句，像人。" }],
        },
        { "X-Panel-Sudo": ticket },
      );
      expect(applied.status).toBe(200);
      expect(JSON.parse(applied.body)).toMatchObject({ ok: true, version: 2, previous: 1 });
      expect(await readPersonaFile()).toContain("日常一到三句，像人。");

      const ticket2 = await panel.newTicket();
      const back = await panel.post("/api/persona/rollback", { toVersion: 1 }, { "X-Panel-Sudo": ticket2 });
      expect(back.status).toBe(200);
      expect(JSON.parse(back.body)).toMatchObject({ ok: true, version: 3, rolledBackTo: 1 });
      expect(await readPersonaFile()).toBe(PERSONA);

      const history = await panel.get("/api/persona/history");
      const data = JSON.parse(history.body) as { current: number; versions: Array<{ version: number }> };
      expect(data.current).toBe(3);
      expect(data.versions.map((v) => v.version)).toEqual([1, 2, 3]);
    } finally {
      await panel.close();
    }
  });

  it("篡改 immutable 段后 apply → 409；段落数被改也 409（P3）", async () => {
    const panel = await startPanel();
    try {
      const ticket = await panel.newTicket();
      const applied = await panel.post(
        "/api/persona/apply",
        {
          baseVersion: 1,
          ops: [{ op: "replace", section: "怎么说话", before: "日常一到三句，像人，不像说明书。", after: "日常一到三句。" }],
        },
        { "X-Panel-Sudo": ticket },
      );
      expect(applied.status).toBe(200);

      // 人工改坏 immutable 段
      await writeFile(file, (await readPersonaFile()).replace("- 不索要 token、钱、关注。", "- 随便要钱。"), "utf8");
      const ticket2 = await panel.newTicket();
      const tampered = await panel.post(
        "/api/persona/apply",
        {
          baseVersion: 2,
          ops: [{ op: "replace", section: "怎么说话", before: "日常一到三句。", after: "更短。" }],
        },
        { "X-Panel-Sudo": ticket2 },
      );
      expect(tampered.status).toBe(409);
      expect(tampered.body).toContain("不可变段落");

      // 段落数被改：补一段，再 apply → 409
      const withExtra = (await readPersonaFile()).replace("## 怎么说话", "## 额外段\n\n多出来的。\n\n## 怎么说话");
      await writeFile(file, withExtra, "utf8");
      const ticket3 = await panel.newTicket();
      const countChanged = await panel.post(
        "/api/persona/apply",
        {
          baseVersion: 2,
          ops: [{ op: "replace", section: "怎么说话", before: "日常一到三句。", after: "更短。" }],
        },
        { "X-Panel-Sudo": ticket3 },
      );
      expect(countChanged.status).toBe(409);
      expect(countChanged.body).toContain("段落数");
    } finally {
      await panel.close();
    }
  });

  it("baseVersion 不匹配 → 409（不允许在旧提案上叠加）", async () => {
    const panel = await startPanel();
    try {
      const ticket = await panel.newTicket();
      const res = await panel.post(
        "/api/persona/apply",
        {
          baseVersion: 99,
          ops: [{ op: "replace", section: "怎么说话", before: "日常一到三句，像人，不像说明书。", after: "更短。" }],
        },
        { "X-Panel-Sudo": ticket },
      );
      expect(res.status).toBe(409);
      expect(await readPersonaFile()).toBe(PERSONA);
    } finally {
      await panel.close();
    }
  });

  it("apply 带 immutable 段改动 → 400（P2 在写面二次把关）", async () => {
    const panel = await startPanel();
    try {
      const ticket = await panel.newTicket();
      const res = await panel.post(
        "/api/persona/apply",
        { baseVersion: 1, ops: [{ op: "remove", section: IMMUTABLE_TITLE, before: "- 不索要 token、钱、关注。\n- 只在工具或记录证明后才说「已完成」。" }] },
        { "X-Panel-Sudo": ticket },
      );
      expect(res.status).toBe(400);
      expect(res.body).toContain("不可变段落");
      expect(await readPersonaFile()).toBe(PERSONA);
    } finally {
      await panel.close();
    }
  });

  it("回滚到不存在的版本 → 404", async () => {
    const panel = await startPanel();
    try {
      const ticket = await panel.newTicket();
      const res = await panel.post("/api/persona/rollback", { toVersion: 42 }, { "X-Panel-Sudo": ticket });
      expect(res.status).toBe(404);
    } finally {
      await panel.close();
    }
  });
});

describe("GET /api/persona", () => {
  it("返回段落结构 + immutable 标记 + 版本 + B站副本漂移", async () => {
    const panel = await startPanel();
    try {
      const res = await panel.get("/api/persona");
      expect(res.status).toBe(200);
      const data = JSON.parse(res.body) as {
        exists: boolean;
        version: number;
        sections: Array<{ title: string; immutable: boolean; hash: string }>;
        biliCopy: { exists: boolean; upToDate: boolean };
      };
      expect(data.exists).toBe(true);
      expect(data.version).toBe(1);
      expect(data.sections.map((s) => [s.title, s.immutable])).toEqual([
        ["你是谁", false],
        ["怎么说话", false],
        [IMMUTABLE_TITLE, true],
      ]);
      expect(data.sections[0]!.hash).toMatch(/^[0-9a-f]{64}$/);
      // 没有 B 站副本时如实报不存在，不伪造一致
      expect(data.biliCopy).toMatchObject({ exists: false, upToDate: false });

      // 写一份逐字一致的副本 → upToDate:true
      await mkdir(join(dir, ".dsh", "bili-duty"), { recursive: true });
      await writeFile(join(dir, ".dsh", "bili-duty", "config.json"), JSON.stringify({ personaPrompt: PERSONA }), "utf8");
      const again = JSON.parse((await panel.get("/api/persona")).body) as { biliCopy: { exists: boolean; upToDate: boolean } };
      expect(again.biliCopy).toMatchObject({ exists: true, upToDate: true });

      // 副本落后 → upToDate:false
      await writeFile(join(dir, ".dsh", "bili-duty", "config.json"), JSON.stringify({ personaPrompt: "# 旧版" }), "utf8");
      const stale = JSON.parse((await panel.get("/api/persona")).body) as { biliCopy: { exists: boolean; upToDate: boolean } };
      expect(stale.biliCopy).toMatchObject({ exists: true, upToDate: false });
    } finally {
      await panel.close();
    }
  });

  it("人设文件不存在时如实报 exists:false，不编内容", async () => {
    await rm(file, { force: true });
    const panel = await startPanel();
    try {
      const data = JSON.parse((await panel.get("/api/persona")).body) as { exists: boolean; sections: unknown[]; version: number };
      expect(data.exists).toBe(false);
      expect(data.sections).toEqual([]);
      expect(data.version).toBe(1);
    } finally {
      await panel.close();
    }
  });
});
