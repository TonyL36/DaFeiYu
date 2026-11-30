import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PanelConfig } from "../src/config.js";
import { localMonth } from "../src/routes/bili.js";
import { createPanel } from "../src/server.js";
import { AuditLog } from "../src/store/audit.js";

const TOKEN = "routes-token";

let dir: string;
let archiveDir: string;
let logDir: string;
let server: http.Server | null = null;
let port = 0;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dfy-routes-"));
  archiveDir = join(dir, "archive");
  logDir = join(dir, "logs");
  await mkdir(join(archiveDir, "chats", "qq"), { recursive: true });
  await mkdir(logDir, { recursive: true });

  process.env.DAFEIYU_ARCHIVE_DIR = archiveDir;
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
  const panel = createPanel({ config, audit: new AuditLog(config.auditFile) });
  server = panel.server;
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = null;
  delete process.env.DAFEIYU_ARCHIVE_DIR;
  delete process.env.DAFEIYU_QQ_LOG_DIR;
  await rm(dir, { recursive: true, force: true });
});

interface RawResponse {
  status: number;
  body: string;
}

function request(path: string): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "GET",
        headers: { Host: `127.0.0.1:${port}`, "X-Panel-Token": TOKEN },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("归档只读接口", () => {
  it("不带 kind 时列出全部 7 类", async () => {
    const res = await request("/api/archive/list");
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { kinds: { kind: string }[] };
    expect(body.kinds).toHaveLength(7);
  });

  it("列出归档文件", async () => {
    await writeFile(join(archiveDir, "chats", "qq", "2026-11-29.md"), "hello\n", "utf8");
    const res = await request("/api/archive/list?kind=chats_qq");
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { kinds: { files: { name: string }[] }[] };
    expect(body.kinds[0].files.map((f) => f.name)).toContain("2026-11-29.md");
  });

  it("读尾部时逐行脱敏", async () => {
    const file = join(archiveDir, "chats", "qq", "2026-11-29.md");
    await writeFile(file, "第一行\nSESSDATA=abcdef123456\n第三行\n", "utf8");
    const res = await request("/api/archive/tail?kind=chats_qq&file=2026-11-29.md&lines=10");
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { lines: string[] };
    expect(body.lines.join("\n")).not.toContain("abcdef123456");
    expect(body.lines.join("\n")).toContain("[已脱敏]");
  });

  it("未知 kind → 400", async () => {
    expect((await request("/api/archive/tail?kind=whatever&file=2026-11-29.md")).status).toBe(400);
  });

  it("文件名越界 → 400", async () => {
    expect((await request("/api/archive/tail?kind=chats_qq&file=..%2F..%2Fetc%2Fpasswd")).status).toBe(400);
    expect((await request("/api/archive/tail?kind=chats_qq&file=../../secret.md")).status).toBe(400);
  });

  it("扩展名与类型不匹配 → 400", async () => {
    expect((await request("/api/archive/tail?kind=chats_qq&file=2026-11-29.jsonl")).status).toBe(400);
  });

  it("文件不存在 → 404", async () => {
    expect((await request("/api/archive/tail?kind=chats_qq&file=2000-01-01.md")).status).toBe(404);
  });
});

describe("日志只读接口", () => {
  it("只列出 .log 文件", async () => {
    await writeFile(join(logDir, "2026-11-29_14-15-18.342.log"), "a\n", "utf8");
    await writeFile(join(logDir, "ignore.txt"), "b\n", "utf8");
    const res = await request("/api/logs/list");
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { files: { name: string }[] };
    expect(body.files.map((f) => f.name)).toEqual(["2026-11-29_14-15-18.342.log"]);
  });

  it("读日志尾部并脱敏", async () => {
    await writeFile(join(logDir, "app.log"), "BILI_JCT=deadbeefcafe\n正常行\n", "utf8");
    const res = await request("/api/logs/tail?file=app.log&lines=20");
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { lines: string[] };
    expect(body.lines.join("\n")).not.toContain("deadbeefcafe");
  });

  it("非法文件名 → 400", async () => {
    expect((await request("/api/logs/tail?file=..%2F..%2Fsecret.log")).status).toBe(400);
    expect((await request("/api/logs/tail?file=not-a-log")).status).toBe(400);
  });
});

describe("上游只读接口", () => {
  it("QQ 控制口未配置 token → configured:false 而不是伪造在线", async () => {
    const res = await request("/api/qq/state");
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { ok: boolean; reachable: boolean; configured: boolean };
    expect(body.ok).toBe(false);
    expect(body.reachable).toBe(false);
    expect(body.configured).toBe(false);
  });

  it("B 站状态接口始终回 200 且带 reachable 字段", async () => {
    const res = await request("/api/bili/status");
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { reachable: boolean; at: string };
    expect(typeof body.reachable).toBe("boolean");
    expect(typeof body.at).toBe("string");
  });

  it("B 站日报接口始终回 200 且带 reachable 字段", async () => {
    for (const path of ["/api/bili/report", "/api/bili/report?day=2026-11-29"]) {
      const res = await request(path);
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body) as { reachable: boolean; at: string };
      expect(typeof body.reachable).toBe("boolean");
      expect(typeof body.at).toBe("string");
    }
  });
});

describe("它刷过的视频（读插件归档 digest）", () => {
  const month = localMonth();

  async function writeDigest(lines: string[]): Promise<void> {
    const target = join(dir, ".dsh", "bili-duty", "digest");
    await mkdir(target, { recursive: true });
    await writeFile(join(target, `${month}.md`), `${lines.join("\n")}\n`, "utf8");
  }

  it("归档目录都不在 → ok:false 且 reachable:false（如实上报，不造假行）", async () => {
    const res = await request("/api/bili/watched");
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { ok: boolean; reachable: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.reachable).toBe(false);
    expect(body.error).toContain("归档");
  });

  it("归档目录在、当月文件不在 → reachable:true（是「还没跑过」，不是故障）", async () => {
    await mkdir(join(dir, ".dsh", "bili-duty", "digest"), { recursive: true });
    const body = JSON.parse((await request("/api/bili/watched")).body) as { ok: boolean; reachable: boolean };
    expect(body.ok).toBe(false);
    expect(body.reachable).toBe(true);
  });

  it("解析挑中/跳过：标题里的「 · 」不错位，认不出的行丢掉", async () => {
    await writeDigest([
      "# 归档 · 2026-11",
      "",
      `2026-11-29 · BV1Dk1LzfEox · 11月29日俄乌最新：断油 · 抓官 · 普京的年终三件套 · 左岸杂谈 · 挑中（值得看）：信息最密的一条 · https://www.bilibili.com/video/BV1Dk1LzfEox`,
      "2026-11-29 · BV1Rh1VztEGq · 11月29日俄乌、以色列最新进展 · 某某UP · 跳过：无字幕 · https://www.bilibili.com/video/BV1Rh1VztEGq",
      "2026-11-29 · aid153536211（无 BV 号）· 没有 BV 的行 · 福临啊玲 · 跳过",
      "一句不是记录的话",
    ]);
    const res = await request("/api/bili/watched?limit=10");
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as {
      ok: boolean;
      data: {
        month: string;
        total: number;
        rows: { bvid: string; title: string; up: string; picked: boolean; tier: string; why: string; url: string }[];
      };
    };
    expect(body.ok).toBe(true);
    expect(body.data.month).toBe(month);
    expect(body.data.total).toBe(2);
    expect(body.data.rows.find((row) => row.bvid === "BV1Dk1LzfEox")).toMatchObject({
      title: "11月29日俄乌最新：断油 · 抓官 · 普京的年终三件套",
      up: "左岸杂谈",
      picked: true,
      tier: "值得看",
      why: "信息最密的一条",
      url: "https://www.bilibili.com/video/BV1Dk1LzfEox",
    });
    expect(body.data.rows.find((row) => row.bvid === "BV1Rh1VztEGq")).toMatchObject({
      up: "某某UP",
      picked: false,
      tier: "",
      why: "无字幕",
    });

    const paged = JSON.parse((await request("/api/bili/watched?limit=1&offset=1")).body) as {
      data: { total: number; rows: unknown[] };
    };
    expect(paged.data.total).toBe(2);
    expect(paged.data.rows).toHaveLength(1);
  });
});