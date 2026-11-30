import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore, buildL1Prompt } from "../src/memory";
import type { ChatMessage } from "../src/history";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dafeiyu-memory-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** 造 count 条逐字，内容按时间戳唯一（便于断言「只压了新内容」）。 */
function msgs(count: number, startAt = 1000, step = 10): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (let i = 0; i < count; i++) {
    const at = startAt + i * step;
    out.push({ role: i % 2 === 0 ? "user" : "assistant", content: `m${at}`, at });
  }
  return out;
}

describe("buildL1Prompt", () => {
  it("带上对话内容，并要求只写事实、不模仿语气", () => {
    const prompt = buildL1Prompt([{ role: "user", content: "我在打歧路旅人", at: 1 }]);
    expect(prompt).toContain("我在打歧路旅人");
    expect(prompt).toContain("不要写语气");
  });
});

describe("MemoryStore 触发阈值", () => {
  it("没注入摘要器时直接跳过", async () => {
    const store = new MemoryStore({ dir });
    expect(await store.maybeSummarize("k", msgs(50))).toBe(false);
    expect(store.has("k")).toBe(false);
  });

  it("新增逐字未达阈值时不生成摘要", async () => {
    const store = new MemoryStore({ dir, summarize: async () => "摘要", l1Every: 5 });
    expect(await store.maybeSummarize("k", msgs(4))).toBe(false);
    expect(store.segments("k")).toHaveLength(0);
  });

  it("达到阈值时压出一段 L1，覆盖点落到最后一条逐字", async () => {
    const store = new MemoryStore({ dir, summarize: async () => "用户在做 A", l1Every: 3 });
    expect(await store.maybeSummarize("k", msgs(3, 1000, 10))).toBe(true);
    const segs = store.segments("k");
    expect(segs).toHaveLength(1);
    expect(segs[0].text).toBe("用户在做 A");
    expect(segs[0].fromAt).toBe(1000);
    expect(segs[0].toAt).toBe(1020);
  });

  it("覆盖点之后只压新逐字，不重复压旧内容", async () => {
    const prompts: string[] = [];
    const summarize = async (p: string): Promise<string> => {
      prompts.push(p);
      return "段";
    };
    const store = new MemoryStore({ dir, summarize, l1Every: 2, l2AfterSegments: 99 });
    const first = msgs(2, 1000, 10);
    await store.maybeSummarize("k", first);
    await store.maybeSummarize("k", [...first, ...msgs(2, 2000, 10)]);

    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("m2000");
    expect(prompts[1]).toContain("m2010");
    expect(prompts[1]).not.toContain("m1000");
  });
});

describe("MemoryStore 分级压缩", () => {
  it("段数达到阈值时合并成 L2 并清空段", async () => {
    let calls = 0;
    const store = new MemoryStore({
      dir,
      summarize: async () => `摘要${++calls}`,
      l1Every: 1,
      l2AfterSegments: 2,
    });
    await store.maybeSummarize("k", [{ role: "user", content: "a", at: 1 }]);
    expect(store.segments("k")).toHaveLength(1);
    await store.maybeSummarize("k", [{ role: "user", content: "b", at: 2 }]);

    expect(store.segments("k")).toHaveLength(0);
    expect(store.summary("k")).toBe("摘要3");
  });

  it("text() 先给长期摘要，再给近期摘要", async () => {
    const store = new MemoryStore({
      dir,
      summarize: async () => "事实X",
      l1Every: 1,
      l2AfterSegments: 99,
    });
    await store.maybeSummarize("k", [{ role: "user", content: "a", at: 1 }]);
    const text = store.text("k");
    expect(text).toContain("【近期摘要】");
    expect(text).toContain("事实X");
    expect(text).not.toContain("【长期摘要】");
  });

  it("已有 L2 时 text() 长期摘要排在前面", async () => {
    const store = new MemoryStore({
      dir,
      summarize: async () => "长摘要",
      l1Every: 1,
      l2AfterSegments: 1,
    });
    await store.maybeSummarize("k", [{ role: "user", content: "a", at: 1 }]);
    expect(store.text("k").startsWith("【长期摘要】")).toBe(true);
  });
});

describe("MemoryStore 容错", () => {
  it("摘要失败不抛异常，也不写入任何内容", async () => {
    const logs: string[] = [];
    const store = new MemoryStore({
      dir,
      summarize: async () => {
        throw new Error("模型挂了");
      },
      l1Every: 1,
      log: (m) => logs.push(m),
    });
    await expect(store.maybeSummarize("k", [{ role: "user", content: "a", at: 1 }])).resolves.toBe(false);
    expect(store.segments("k")).toHaveLength(0);
    expect(store.has("k")).toBe(false);
    expect(logs.join("\n")).toContain("摘要失败");
  });

  it("同一会话并发触发只压一次", async () => {
    let calls = 0;
    let release: (value: string) => void = () => {};
    const gate = new Promise<string>((resolve) => {
      release = resolve;
    });
    const store = new MemoryStore({
      dir,
      summarize: async () => {
        calls++;
        return gate;
      },
      l1Every: 1,
    });
    const message: ChatMessage[] = [{ role: "user", content: "a", at: 1 }];
    const first = store.maybeSummarize("k", message);
    const second = store.maybeSummarize("k", message);
    release("段");
    const [r1, r2] = await Promise.all([first, second]);

    expect(calls).toBe(1);
    expect(r1).toBe(true);
    expect(r2).toBe(false);
  });

  it("reset 清掉长期与近期摘要", async () => {
    const store = new MemoryStore({
      dir,
      summarize: async () => "事实",
      l1Every: 1,
      l2AfterSegments: 99,
    });
    await store.maybeSummarize("k", [{ role: "user", content: "a", at: 1 }]);
    expect(store.has("k")).toBe(true);

    store.reset("k");
    expect(store.has("k")).toBe(false);
    expect(store.text("k")).toBe("");
  });
});
