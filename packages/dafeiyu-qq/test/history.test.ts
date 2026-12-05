import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConversationStore, DEFAULT_RETENTION_MS, encodeKey } from "../src/history";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dafeiyu-history-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function lines(key: string): string[] {
  const file = join(dir, `${encodeKey(key)}.jsonl`);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf-8").trim().split("\n").filter(Boolean);
}

describe("ConversationStore 纯内存（未配 persist）", () => {
  it("超过上限时丢掉最旧的，保持旧行为", () => {
    const store = new ConversationStore({ maxMessages: 3 });
    for (let i = 1; i <= 5; i++) store.append("k", "user", `第${i}句`);
    expect(store.get("k").map((m) => m.content)).toEqual(["第3句", "第4句", "第5句"]);
  });

  it("按 ttlMs 过期，过期的会话查不到", () => {
    let t = 1_000_000;
    const store = new ConversationStore({ ttlMs: 1000, now: () => t });
    store.append("k", "user", "在吗");
    expect(store.get("k")).toHaveLength(1);
    t += 1500;
    expect(store.get("k")).toEqual([]);
  });

  it("不同会话键互不串味", () => {
    const store = new ConversationStore();
    store.append("1:2", "user", "我是甲");
    store.append("1:3", "user", "我是乙");
    expect(store.get("1:2").map((m) => m.content)).toEqual(["我是甲"]);
    expect(store.get("1:3").map((m) => m.content)).toEqual(["我是乙"]);
  });
});

describe("ConversationStore 落盘", () => {
  it("逐字落 jsonl，重启（新实例）后仍能读到", () => {
    const first = new ConversationStore({ persist: { dir } });
    first.append("10001:20001", "user", "我在打歧路旅人");
    first.append("10001:20001", "assistant", "打到哪一章了");

    expect(lines("10001:20001")).toHaveLength(2);

    const second = new ConversationStore({ persist: { dir } });
    expect(second.get("10001:20001").map((m) => m.content)).toEqual(["我在打歧路旅人", "打到哪一章了"]);
  });

  it("落盘模式保留整个保留窗口，不按 maxMessages 裁剪", () => {
    const store = new ConversationStore({ maxMessages: 2, persist: { dir } });
    for (let i = 1; i <= 5; i++) store.append("k", "user", `第${i}句`);
    expect(store.get("k")).toHaveLength(5);
  });

  it("只会话键在该保留窗口内的消息会被读出（逐字落盘分享 retentionMs）", () => {
    let t = 10 * DEFAULT_RETENTION_MS;
    const store = new ConversationStore({ persist: { dir }, now: () => t });
    store.append("k", "user", "久远的话");
    t += DEFAULT_RETENTION_MS + 1;
    store.append("k", "user", "刚说的话");
    expect(store.get("k").map((m) => m.content)).toEqual(["刚说的话"]);
  });

  it("命中凭证模式的行不落盘，但内存里仍然可用", () => {
    const store = new ConversationStore({ persist: { dir } });
    store.append("k", "user", "我的 key 是 sk-abcdefghijklmnop1234");
    store.append("k", "user", "普通的一句");

    const dumped = lines("k").join("\n");
    expect(dumped).not.toContain("sk-");
    expect(dumped).toContain("普通的一句");
    expect(store.get("k")).toHaveLength(2);
  });

  it("reset 同时清内存与落盘文件", () => {
    const store = new ConversationStore({ persist: { dir } });
    store.append("k", "user", "删掉我");
    expect(lines("k")).toHaveLength(1);
    store.reset("k");
    expect(store.get("k")).toEqual([]);
    expect(lines("k")).toHaveLength(0);
  });

  it("prune 删掉超过保留窗口的行并返回条数", () => {
    let t = 10 * DEFAULT_RETENTION_MS;
    const store = new ConversationStore({ persist: { dir }, now: () => t });
    store.append("k", "user", "很久以前");
    t += DEFAULT_RETENTION_MS + 1000;
    store.append("k", "user", "刚刚");

    expect(store.prune()).toBe(1);
    expect(lines("k")).toHaveLength(1);
    expect(lines("k")[0]).toContain("刚刚");
  });

  it("坏行只跳过自己，不丢掉整个会话", () => {
    const file = join(dir, `${encodeKey("k")}.jsonl`);
    const good = JSON.stringify({ role: "user", content: "好行", at: Date.now() });
    writeFileSync(file, `{半截 json\n${good}\n`, "utf-8");
    const store = new ConversationStore({ persist: { dir } });
    expect(store.get("k").map((m) => m.content)).toEqual(["好行"]);
  });

  it("prune 不碰小本本 / 摘要段的 jsonl（它们没有 at 字段，别被当超期删掉）", () => {
    const book = join(dir, `${encodeKey("k")}.notebook.jsonl`);
    const segs = join(dir, `${encodeKey("k")}.segments.jsonl`);
    writeFileSync(book, `${JSON.stringify({ id: "f1", date: "2026-12-02", text: "事", quote: "", status: "open" })}\n`, "utf-8");
    writeFileSync(segs, `${JSON.stringify({ at: 1, fromAt: 1, toAt: 1, text: "段" })}\n`, "utf-8");

    const store = new ConversationStore({ persist: { dir } });
    expect(store.prune()).toBe(0);
    expect(existsSync(book)).toBe(true);
    expect(existsSync(segs)).toBe(true);
  });
});

describe("encodeKey", () => {
  it("语义不同的会话键不会归一化成同一个文件名", () => {
    expect(encodeKey("1:2")).not.toBe(encodeKey("1/2"));
    expect(encodeKey("10001:g1:u2")).not.toBe(encodeKey("10001:g1u2"));
  });

  it("键里的路径分隔符被转义，不会写到目录外", () => {
    expect(encodeKey("a/b")).not.toContain("/");
    expect(encodeKey("a\\b")).not.toContain("\\");
  });
});
