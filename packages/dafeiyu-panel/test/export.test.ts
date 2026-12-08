import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  exportFileName,
  exportRoutes,
  renderExportMarkdown,
  redactSnapshot,
  type ExportDocument,
} from "../src/routes/export.js";
import { loadConversation, encodeKey, type ConversationChannel } from "../src/routes/conversations.js";
import type { ReadOnlyPaths } from "../src/paths.js";

let root = "";
let paths: ReadOnlyPaths;

function keyOf(channel: ConversationChannel, key: string): string {
  return join(channel === "wechat" ? paths.wechatMemoryDir : paths.memoryDir, `${encodeKey(key)}.jsonl`);
}

async function writeConversation(
  channel: ConversationChannel,
  key: string,
  messages: { role: "user" | "assistant"; content: string; at: number }[],
  memory: { summary?: string; segments?: string[]; notebook?: string[] } = {},
): Promise<void> {
  const file = keyOf(channel, key);
  await writeFile(file, messages.map((m) => JSON.stringify(m)).join("\n") + "\n", "utf-8");
  const base = file.slice(0, -".jsonl".length);
  if (memory.summary) await writeFile(`${base}.summary.md`, memory.summary, "utf-8");
  if (memory.segments?.length) await writeFile(`${base}.segments.jsonl`, memory.segments.join("\n") + "\n", "utf-8");
  if (memory.notebook?.length) await writeFile(`${base}.notebook.jsonl`, memory.notebook.join("\n") + "\n", "utf-8");
}

function fakeResponse(): { res: never; state: { status: number; headers: Record<string, string>; body: string } } {
  const state = { status: 0, headers: {} as Record<string, string>, body: "" };
  const res = {
    writeHead(status: number, headers: Record<string, string>) {
      state.status = status;
      state.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
      return res;
    },
    end(body?: string) {
      state.body = body ?? "";
    },
  };
  return { res: res as never, state };
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "dafeiyu-export-"));
  paths = {
    archiveDir: join(root, "archive"),
    logDir: join(root, "logs"),
    memoryDir: join(root, "memory", "qq"),
    wechatMemoryDir: join(root, "memory", "wechat"),
    qqBotAccountFile: join(root, "bot.txt"),
  };
  await mkdir(paths.memoryDir, { recursive: true });
  await mkdir(paths.wechatMemoryDir, { recursive: true });
  await writeConversation(
    "qq",
    "10001:20001",
    [
      { role: "user", content: "在吗", at: 1_700_000_000_000 },
      { role: "assistant", content: "在呢，密钥 sk-abcdefghijklmnopqrstuvwx12345678", at: 1_700_000_060_000 },
    ],
    {
      summary: "长期摘要：用户是测试对象。",
      segments: [JSON.stringify({ at: 1, fromAt: 1, toAt: 2, text: "聊了在不在" })],
      notebook: [JSON.stringify({ id: "n1", date: "2026-12-08", text: "记得回访", quote: "在吗", status: "open" })],
    },
  );
  await writeConversation("wechat", "wechat:wxid_self:uwxid_friend", [
    { role: "user", content: "微信消息", at: 1_700_000_120_000 },
  ]);
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("会话导出", () => {
  it("loadConversation 读出逐字 + 摘要 + 分段 + 小本本", async () => {
    const snapshot = await loadConversation(paths, "10001:20001", "qq");
    expect(snapshot?.messages).toHaveLength(2);
    expect(snapshot?.summary).toContain("长期摘要");
    expect(snapshot?.segments).toHaveLength(1);
    expect(snapshot?.notebook).toHaveLength(1);
    expect(snapshot?.displayName).toBeNull();
  });

  it("不存在的会话返回 null", async () => {
    expect(await loadConversation(paths, "10001:99999", "qq")).toBeNull();
  });

  it("redact 会遮蔽密钥，Markdown 含各段", async () => {
    const snapshot = await loadConversation(paths, "10001:20001", "qq");
    const safe = redactSnapshot(snapshot!);
    expect(JSON.stringify(safe)).not.toContain("sk-abcdefghijklmnopqrstuvwx12345678");
    const doc: ExportDocument = {
      generator: "dafeiyu-panel",
      exportedAt: new Date().toISOString(),
      channel: "qq",
      count: 1,
      conversations: [safe],
    };
    const markdown = renderExportMarkdown(doc);
    expect(markdown).toContain("# 大肥鱼 · 聊天记录与记忆导出（QQ）");
    expect(markdown).toContain("长期摘要：用户是测试对象。");
    expect(markdown).toContain("记得回访");
    expect(markdown).toContain("在吗");
    expect(markdown).not.toContain("sk-abcdefghijklmnopqrstuvwx12345678");
  });

  it("单会话路由返回 attachment，JSON 可解析", async () => {
    const routes = exportRoutes(paths);
    const fake = fakeResponse();
    await routes.conversation(
      { url: "/api/export/conversation?channel=qq&key=10001%3A20001&format=json" } as never,
      fake.res,
    );
    expect(fake.state.status).toBe(200);
    expect(fake.state.headers["content-type"]).toContain("application/json");
    expect(fake.state.headers["content-disposition"]).toContain("attachment");
    const parsed = JSON.parse(fake.state.body) as ExportDocument;
    expect(parsed.count).toBe(1);
    expect(parsed.conversations[0]?.key).toBe("10001:20001");
  });

  it("MD 格式返回 text/markdown", async () => {
    const routes = exportRoutes(paths);
    const fake = fakeResponse();
    await routes.conversation(
      { url: "/api/export/conversation?channel=qq&key=10001%3A20001&format=md" } as never,
      fake.res,
    );
    expect(fake.state.status).toBe(200);
    expect(fake.state.headers["content-type"]).toContain("text/markdown");
    expect(fake.state.body).toContain("### 逐字记录");
  });

  it("导出全部（both）包含两个通道的会话", async () => {
    const routes = exportRoutes(paths);
    const fake = fakeResponse();
    await routes.all({ url: "/api/export/all?channel=both&format=json" } as never, fake.res);
    const parsed = JSON.parse(fake.state.body) as ExportDocument;
    expect(parsed.count).toBe(2);
    expect(parsed.conversations.map((c) => c.scope.channel).sort()).toEqual(["qq", "wechat"]);
  });

  it("未知 channel / format 返回 400", async () => {
    const routes = exportRoutes(paths);
    await expect(
      routes.all({ url: "/api/export/all?channel=telegram" } as never, fakeResponse().res),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      routes.all({ url: "/api/export/all?format=xml" } as never, fakeResponse().res),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("文件名是 ASCII 且带通道/时间戳", () => {
    const name = exportFileName("qq", "10001:20001", "json");
    expect(name).toMatch(/^dafeiyu-qq-10001_20001-\d{8}-\d{4}\.json$/);
    expect(exportFileName("both", null, "md")).toMatch(/^dafeiyu-both-all-.*\.md$/);
  });
});
