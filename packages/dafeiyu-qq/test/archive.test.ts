import { afterEach, describe, it, expect } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Archive, isSensitive } from "../src/archive";

/** 每个用例写到独立临时目录，结束后清理，绝不碰真实归档根。 */
const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "dafeiyu-archive-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

const fixed = () => new Date("2026-11-28T08:05:00");

describe("Archive", () => {
  it("writes chat lines into chats/<channel>/<date>.md", () => {
    const root = tmp();
    const a = new Archive({ root, now: fixed });
    expect(a.appendChat("qq", "user", "2281612947", "你好")).toBe(true);
    expect(a.appendChat("qq", "assistant", "2281612947", "在，说吧")).toBe(true);
    const text = readFileSync(join(root, "chats", "qq", "2026-11-28.md"), "utf-8");
    expect(text).toContain("2281612947：你好");
    expect(text).toContain("大肥鱼：在，说吧");
  });

  it("writes deliveries as jsonl and keeps accepted ≠ sent", () => {
    const root = tmp();
    const a = new Archive({ root, now: fixed });
    expect(a.recordDelivery({ channel: "qq", to: "2281612947", kind: "日报", status: "accepted" })).toBe(true);
    const line = readFileSync(join(root, "deliveries", "2026-11-28.jsonl"), "utf-8").trim();
    const rec = JSON.parse(line) as { status: string; to: string; kind: string };
    expect(rec.status).toBe("accepted");
    expect(rec.to).toBe("2281612947");
    expect(rec.kind).toBe("日报");
  });

  it("writes push bodies and search sources", () => {
    const root = tmp();
    const a = new Archive({ root, now: fixed });
    expect(a.appendPush("bilibili", "今天的日报正文")).toBe(true);
    expect(a.recordSource({ kind: "search", url: "https://example.com/a", title: "示例" })).toBe(true);
    expect(readFileSync(join(root, "pushes", "bilibili", "2026-11-28.md"), "utf-8")).toContain("今天的日报正文");
    const src = JSON.parse(readFileSync(join(root, "sources", "2026-11-28.jsonl"), "utf-8").trim());
    expect(src.url).toBe("https://example.com/a");
  });

  it("refuses to persist credentials", () => {
    const root = tmp();
    const a = new Archive({ root, now: fixed });
    expect(a.appendChat("bilibili", "user", "u", "SESSDATA=abc123")).toBe(false);
    expect(a.recordDelivery({ channel: "qq", to: "1", kind: "私信", status: "sent", detail: "sk-abcdef0123456789" })).toBe(false);
    expect(existsSync(join(root, "chats", "bilibili", "2026-11-28.md"))).toBe(false);
  });

  it("ignores empty bodies", () => {
    const root = tmp();
    const a = new Archive({ root, now: fixed });
    expect(a.appendChat("qq", "user", "u", "   ")).toBe(false);
    expect(a.appendPush("qq", "")).toBe(false);
    expect(a.snapshotReport("  ")).toBe(false);
  });

  it("snapshots reports by overwriting the latest copy", () => {
    const root = tmp();
    const a = new Archive({ root, now: fixed });
    a.snapshotReport("v1");
    a.snapshotReport("v2");
    expect(readFileSync(join(root, "reports", "bilibili", "2026-11-28.md"), "utf-8")).toBe("v2");
  });

  it("flags sensitive text", () => {
    expect(isSensitive("bili_jct=deadbeef")).toBe(true);
    expect(isSensitive("普通聊天内容")).toBe(false);
  });
});
