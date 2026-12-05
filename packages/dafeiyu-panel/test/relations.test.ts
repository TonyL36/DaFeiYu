import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { REPO_ROOT, type PanelConfig } from "../src/config.js";
import { createPanel } from "../src/server.js";
import { relationRoutes, parseProposal } from "../src/routes/relations.js";
import { AuditLog } from "../src/store/audit.js";
import {
  applyProposal,
  linkPersons,
  normalizeRelationKey,
  normalizeRelationKind,
  readRelations,
  relationIndex,
  rollbackPerson,
  savePerson,
  unlinkChannel,
} from "../src/store/relations.js";

const TOKEN = "relations-token";
const PASSWORD = "relations-panel-secret";

let dir: string;
let config: PanelConfig;
let server: http.Server | null = null;
let port = 0;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dfy-relations-"));
  config = {
    host: "127.0.0.1",
    port: 0,
    token: TOKEN,
    repoRoot: dir,
    dataDir: dir,
    settingsFile: join(dir, "settings.json"),
    profilesFile: join(dir, "profiles.json"),
    relationsFile: join(dir, "relations.json"),
    auditFile: join(dir, "audit.jsonl"),
    webDir: join(dir, "web"),
  };
  await mkdir(join(dir, "data", "memory", "qq"), { recursive: true });
  await mkdir(join(dir, "data", "memory", "wechat"), { recursive: true });
});

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = null;
  await rm(dir, { recursive: true, force: true });
});

interface RawResponse {
  status: number;
  body: string;
}

function request(
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<RawResponse> {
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
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function start(): Promise<void> {
  const panel = createPanel({ config, audit: new AuditLog(config.auditFile) });
  server = panel.server;
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
}

async function sudoHeaders(auth: Record<string, string>): Promise<Record<string, string>> {
  const issued = await request("/api/auth/sudo", {
    method: "POST",
    headers: auth,
    body: { password: PASSWORD },
  });
  expect(issued.status).toBe(200);
  return { ...auth, "X-Panel-Sudo": (JSON.parse(issued.body) as { ticket: string }).ticket };
}

async function seedConversations(): Promise<void> {
  const qqDir = join(dir, "data", "memory", "qq");
  await writeFile(
    join(qqDir, `${encodeURIComponent("10001:20001")}.jsonl`),
    `${JSON.stringify({ role: "user", content: "在吗", at: 1 })}\n`,
    "utf8",
  );
  await writeFile(
    join(qqDir, `${encodeURIComponent("10001:20001")}.notebook.jsonl`),
    `${JSON.stringify({ id: "f1", date: "2026-12-05", text: "答应帮对方看社保材料", quote: "帮我看下材料", by: "用户", status: "open" })}\n`,
    "utf8",
  );
  await writeFile(
    join(qqDir, `${encodeURIComponent("10001:g30001")}.jsonl`),
    `${JSON.stringify({ role: "user", content: "群消息", at: 2 })}\n`,
    "utf8",
  );
  const wechatDir = join(dir, "data", "memory", "wechat");
  await writeFile(
    join(wechatDir, `${encodeURIComponent("wechat:wxid_self:uwxid_friend")}.jsonl`),
    `${JSON.stringify({ role: "user", content: "喂", at: 3 })}\n`,
    "utf8",
  );
}

describe("关系存储（按人，不按会话）", () => {
  it("文件不存在时返回空表", async () => {
    expect(await readRelations(join(dir, "nope.json"))).toEqual({ version: 2, people: [] });
  });

  it("新建 → 同一人挂两个通道 → 会话索引", async () => {
    const file = join(dir, "relations.json");
    const person = await savePerson(file, {
      channel: "10001:20001",
      relation: "family",
      title: "母亲",
      note: "谨旸的母亲，成都",
      tags: ["家人", "成都"],
    });
    expect(person.currentVersion).toBe(1);
    expect(person.tags).toEqual(["家人", "成都"]);
    expect(person.channels).toEqual(["10001:20001"]);

    const data = await readRelations(file);
    expect(relationIndex(data)["10001:20001"]).toMatchObject({ personId: person.id, relation: "family" });

    // 再开一个微信会话，合并到同一个人
    const wechat = await savePerson(file, {
      channel: "wechat:wxid_self:uwxid_mother",
      relation: "family",
      title: "母亲",
      note: "微信上问社保的那位",
    });
    await linkPersons(file, { fromPersonId: wechat.id, toPersonId: person.id });
    const merged = (await readRelations(file)).people.find((item) => item.id === person.id);
    expect(merged?.channels).toEqual(["10001:20001", "wechat:wxid_self:uwxid_mother"]);
    expect((await readRelations(file)).people).toHaveLength(1);
  });

  it("用户手改带版本锁；AI 采纳再回滚", async () => {
    const file = join(dir, "relations.json");
    const person = await savePerson(file, {
      channel: "10001:20001",
      relation: "acquaintance",
      title: "",
      note: "用户原话",
    });
    const v2 = await savePerson(file, {
      personId: person.id,
      relation: "family",
      title: "母亲",
      note: "用户修改后的描述",
      baseVersion: person.currentVersion,
    });
    expect(v2.currentVersion).toBe(2);
    await expect(
      savePerson(file, { personId: person.id, relation: "friend", title: "x", note: "y", baseVersion: 1 }),
    ).rejects.toThrow();

    const v3 = await applyProposal(file, {
      personId: person.id,
      baseVersion: v2.currentVersion,
      title: "谨旸的母亲",
      summary: "成都，50 岁，办事谨慎；关注社保/房贷/证件。",
    });
    expect(v3.currentVersion).toBe(3);
    expect(v3.summary).toContain("成都");

    const back = await rollbackPerson(file, { personId: person.id, version: 2 });
    expect(back.currentVersion).toBe(4);
    expect(back.title).toBe("母亲");
    expect(back.summary).toBe("");
  });

  it("拆出会话后新画像沿用关系类型", async () => {
    const file = join(dir, "relations.json");
    const person = await savePerson(file, {
      channel: "10001:20001",
      relation: "family",
      title: "母亲",
      note: "",
    });
    const wechat = await savePerson(file, { channel: "wechat:wxid_self:uwxid_mother", relation: "family" });
    const merged = await linkPersons(file, { fromPersonId: wechat.id, toPersonId: person.id });
    const fresh = await unlinkChannel(file, { personId: merged.id, channel: "wechat:wxid_self:uwxid_mother" });
    expect(fresh.relation).toBe("family");
    expect(fresh.title).toBe("");
    const data = await readRelations(file);
    expect(data.people).toHaveLength(2);
  });

  it("旧版 v1 文件读取时迁移成按人结构", async () => {
    const file = join(dir, "relations.json");
    await writeFile(
      file,
      JSON.stringify({ "10001:20001": { relation: "friend", updatedAt: "2026-12-04T00:00:00.000Z" } }),
      "utf8",
    );
    const data = await readRelations(file);
    expect(data.version).toBe(2);
    expect(data.people).toHaveLength(1);
    expect(data.people[0]?.channels).toEqual(["10001:20001"]);
  });

  it("私聊键校验；群聊 / 乱码拒绝", () => {
    expect(normalizeRelationKey("10001:20001")).toBe("10001:20001");
    expect(() => normalizeRelationKey("10001:g30001")).toThrow();
    expect(() => normalizeRelationKey("wechat:wxid_self:g123@chatroom")).toThrow();
    expect(normalizeRelationKind("family")).toBe("family");
    expect(() => normalizeRelationKind("owner")).toThrow();
  });
});

describe("AI 润色提案解析", () => {
  it("解析 JSON 输出", () => {
    const p = parseProposal('{"title":"母亲","summary":"成都，50岁。","questions":["是否退休？"]}');
    expect(p).toEqual({ title: "母亲", summary: "成都，50岁。", questions: ["是否退休？"] });
  });

  it("模型没给 JSON 时退回纯文本", () => {
    const p = parseProposal("这是润色后的画像。");
    expect(p.summary).toBe("这是润色后的画像。");
    expect(p.title).toBe("");
  });
});

describe("关系 API（十道闸 + 面板读写）", () => {
  it("读要令牌；写要 sudo；保存/合并/回滚都落审计；会话列表能读到关系", async () => {
    await seedConversations();
    await start();
    const auth = { "X-Panel-Token": TOKEN };

    expect((await request("/api/relations")).status).toBe(401);
    const before = await request("/api/relations", { headers: auth });
    expect(before.status).toBe(200);
    expect((JSON.parse(before.body) as { people: unknown[] }).people).toEqual([]);

    await request("/api/auth/setup", { method: "POST", headers: auth, body: { password: PASSWORD } });

    // 没有 sudo 票 → 403
    expect(
      (
        await request("/api/relations/save", {
          method: "POST",
          headers: auth,
          body: { channel: "10001:20001", relation: "family", title: "母亲", note: "成都" },
        })
      ).status,
    ).toBe(403);

    const saved = await request("/api/relations/save", {
      method: "POST",
      headers: await sudoHeaders(auth),
      body: { channel: "10001:20001", relation: "junior", title: "学妹", note: "喜欢，但说不清", tags: ["学妹", "喜欢"] },
    });
    expect(saved.status).toBe(200);
    const person = (JSON.parse(saved.body) as { person: { id: string; currentVersion: number; tags: string[] } }).person;
    expect(person.id).toMatch(/^p_/);
    expect(person.tags).toEqual(["学妹", "喜欢"]);

    // 关系导出：人物背景 memo + 默认语气（聊天侧只读这两样，不读 relations.json）
    const memoFile = join(dir, "data", "memory", "profiles", `${encodeURIComponent("10001:20001")}.md`);
    expect(await readFile(memoFile, "utf8")).toContain("喜欢，但说不清");
    const styleDefaults = JSON.parse(await readFile(join(dir, "style-defaults.json"), "utf8")) as Record<
      string,
      { preset: string }
    >;
    expect(styleDefaults["user:20001"]?.preset).toBeTruthy();

    // 小本本不是会话：列表里不能出现 `.notebook` 键；详情里按「事」返回
    const list = await request("/api/conversations?channel=qq", { headers: auth });
    const entries = (JSON.parse(list.body) as {
      conversations: { key: string; relation: string | null; relationTitle: string | null; personId: string | null }[];
    }).conversations;
    expect(entries.some((entry) => entry.key.includes(".notebook"))).toBe(false);
    expect(entries.find((entry) => entry.key === "10001:20001")).toMatchObject({
      relation: "junior",
      relationTitle: "学妹",
      personId: person.id,
    });
    expect(entries.find((entry) => entry.key === "10001:g30001")?.relation).toBeNull();

    const detail = await request(`/api/conversations/${encodeURIComponent("10001:20001")}?channel=qq`, {
      headers: auth,
    });
    expect(detail.status).toBe(200);
    const detailBody = JSON.parse(detail.body) as {
      personId: string | null;
      notebook: { text: string; status: string }[];
    };
    expect(detailBody.personId).toBe(person.id);
    expect(detailBody.notebook).toHaveLength(1);
    expect(detailBody.notebook[0]?.text).toContain("社保材料");

    // 群聊键不接受
    const groupWrite = await request("/api/relations/save", {
      method: "POST",
      headers: await sudoHeaders(auth),
      body: { channel: "10001:g30001", relation: "friend" },
    });
    expect(groupWrite.status).toBe(400);

    // 微信会话再建一个人，然后合并
    const wechatSave = await request("/api/relations/save", {
      method: "POST",
      headers: await sudoHeaders(auth),
      body: { channel: "wechat:wxid_self:uwxid_friend", relation: "family", title: "母亲" },
    });
    const wechatPerson = (JSON.parse(wechatSave.body) as { person: { id: string } }).person;
    const linked = await request("/api/relations/link", {
      method: "POST",
      headers: await sudoHeaders(auth),
      body: { fromPersonId: wechatPerson.id, toPersonId: person.id },
    });
    expect(linked.status).toBe(200);
    expect((JSON.parse(linked.body) as { person: { channels: string[] } }).person.channels).toHaveLength(2);

    // 回滚到 v1
    const rolled = await request("/api/relations/rollback", {
      method: "POST",
      headers: await sudoHeaders(auth),
      body: { personId: person.id, version: 1 },
    });
    expect(rolled.status).toBe(200);
    expect((JSON.parse(rolled.body) as { person: { currentVersion: number } }).person.currentVersion).toBe(2);
  }, 20_000);

  it("AI 提案路由只返回提案、不落盘；采纳后才写版本", async () => {
    const file = join(dir, "relations.json");
    const person = await savePerson(file, {
      channel: "10001:20001",
      relation: "family",
      title: "",
      note: "我妈，成都，最近在弄社保",
    });
    const calls: string[] = [];
    const routes = relationRoutes(config, new AuditLog(config.auditFile), async (messages) => {
      calls.push(messages.map((m) => m.content).join("\n"));
      return '{"title":"母亲","summary":"谨旸的母亲，成都；近期在办社保。","questions":["是否已退休？"]}';
    });
    const { port: p, close } = await serve(routes.propose);
    try {
      const res = await requestAt(p, "POST", "/p", { personId: person.id, labels: ["QQ <QQ号>"] });
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body) as {
        baseVersion: number;
        proposal: { title: string; summary: string; questions: string[] };
      };
      expect(body.baseVersion).toBe(1);
      expect(body.proposal.title).toBe("母亲");
      expect(body.proposal.questions).toHaveLength(1);
      expect(calls[0]).toContain("QQ <QQ号>");
    } finally {
      await close();
    }
    // propose 不落盘
    const after = await readRelations(file);
    expect(after.people[0]?.summary).toBe("");
  });

  it("应用提案需要 sudo，版本对不上 409", async () => {
    await start();
    const auth = { "X-Panel-Token": TOKEN };
    await request("/api/auth/setup", { method: "POST", headers: auth, body: { password: PASSWORD } });
    const saved = await request("/api/relations/save", {
      method: "POST",
      headers: await sudoHeaders(auth),
      body: { channel: "10001:20001", relation: "family", title: "母亲", note: "成都" },
    });
    const person = (JSON.parse(saved.body) as { person: { id: string } }).person;
    expect(
      (
        await request("/api/relations/apply", {
          method: "POST",
          headers: auth,
          body: { personId: person.id, baseVersion: 1, title: "母亲", summary: "成都" },
        })
      ).status,
    ).toBe(403);
    const applied = await request("/api/relations/apply", {
      method: "POST",
      headers: await sudoHeaders(auth),
      body: { personId: person.id, baseVersion: 1, title: "母亲", summary: "成都，关注社保" },
    });
    expect(applied.status).toBe(200);
    const stale = await request("/api/relations/apply", {
      method: "POST",
      headers: await sudoHeaders(auth),
      body: { personId: person.id, baseVersion: 1, title: "母亲", summary: "再改" },
    });
    expect(stale.status).toBe(409);
  }, 20_000);
});

describe("关系不进入对话（静态守卫）", () => {
  it("QQ / 微信通道源码不读取关系存储", async () => {
    const scan = async (root: string): Promise<string[]> => {
      const hits: string[] = [];
      for (const entry of await readdir(root, { withFileTypes: true })) {
        const full = join(root, entry.name);
        if (entry.isDirectory()) {
          hits.push(...(await scan(full)));
          continue;
        }
        if (!/\.(ts|js)$/.test(entry.name)) continue;
        const text = await readFile(full, "utf8");
        if (/relations\.json|store\/relations|RELATION_KINDS|relation\.update/.test(text)) {
          hits.push(full);
        }
      }
      return hits;
    };
    const qq = await scan(join(REPO_ROOT, "packages", "dafeiyu-qq", "src"));
    const wechat = await scan(join(REPO_ROOT, "packages", "dafeiyu-wechat", "src"));
    expect([...qq, ...wechat]).toEqual([]);
  });
});

/* ---------- 小工具：给注入 fake model 的路由单独起服务 ---------- */

async function serve(handler: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>): Promise<{ port: number; close: () => Promise<void> }> {
  const local = http.createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", resolve));
  const p = (local.address() as AddressInfo).port;
  return {
    port: p,
    close: () => new Promise<void>((resolve) => local.close(() => resolve())),
  };
}

function requestAt(portValue: number, method: string, path: string, body?: unknown): Promise<RawResponse> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: portValue,
        path,
        method,
        headers: {
          Host: `127.0.0.1:${portValue}`,
          ...(payload ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(payload)) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}
