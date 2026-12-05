import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NotebookStore, buildFactsPrompt, localDate, normalizeText, extractJson } from "../src/notebook";
import type { ChatMessage } from "../src/history";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dafeiyu-notebook-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const at = (iso: string) => new Date(iso).getTime();

function user(content: string, time = at("2026-12-02T10:00:00+08:00")): ChatMessage {
  return { role: "user", content, at: time };
}

describe("小本本 · 存与打勾", () => {
  it("追加一条带日期和原话的事，落 jsonl + 人看的 md", () => {
    const book = new NotebookStore({ dir, now: () => at("2026-12-02T10:00:00+08:00") });
    const item = book.append("k", { text: "周六上午陪主人看KPL决赛", quote: "周六上午陪我看决赛" });
    expect(item?.id).toBe("f1");
    expect(item?.date).toBe("2026-12-02");

    const again = book.append("k", { text: "周日晚把日报改成薄版", quote: "以后日报写薄版就行" });
    expect(again?.id).toBe("f2");
    expect(book.open("k")).toHaveLength(2);

    const jsonl = readFileSync(join(dir, `${encodeURIComponent("k")}.notebook.jsonl`), "utf-8");
    expect(jsonl).toContain("周六上午陪主人看KPL决赛");
    const md = readFileSync(join(dir, `${encodeURIComponent("k")}.notebook.md`), "utf-8");
    expect(md).toContain("- [ ] 2026-12-02 · 周六上午陪主人看KPL决赛");
    expect(md).toContain("原话「周六上午陪我看决赛」");
  });

  it("判重：同一件事换个说法不会记两条", () => {
    const book = new NotebookStore({ dir });
    expect(book.append("k", { text: "把日报改成薄版" })).not.toBeNull();
    expect(book.append("k", { text: "把日报改成薄版。" })).toBeNull();
    // 包含关系的换说法也当同一件（「日报改成薄版」被上一条包住）
    expect(book.append("k", { text: "日报改成薄版" })).toBeNull();
    expect(book.open("k")).toHaveLength(1);
  });

  it("打勾之后不再出现在未了结里，text() 也不再注入（不做长期记忆）", () => {
    const book = new NotebookStore({
      dir,
      now: () => at("2026-12-03T09:00:00+08:00"),
    });
    book.append("k", { text: "帮主人查KPL冬转公告", quote: "帮我盯一下冬转公告" });
    expect(book.complete("k", "f1")).toBe(true);
    expect(book.open("k")).toHaveLength(0);

    // 已了结只留在 jsonl / md 里供回看，不再进上下文（省提示词）。
    expect(book.text("k")).toBe("");
    const md = readFileSync(join(dir, `${encodeURIComponent("k")}.notebook.md`), "utf-8");
    expect(md).toContain("[x]");
    expect(md).toContain("了结 2026-12-03");
    // 同一 id 再打一次勾是空操作
    expect(book.complete("k", "f1")).toBe(false);
  });

  it("没有内容时 text() 返回空串", () => {
    const book = new NotebookStore({ dir });
    expect(book.text("k")).toBe("");
    expect(book.has("k")).toBe(false);
  });

  it("记下谁说的（by），注入和 md 都带出来", () => {
    const book = new NotebookStore({ dir });
    book.append("k", { text: "钎城外号是金蛋蛋蛋chance，出处豆瓣", quote: "db 说的是豆瓣", by: "db" });
    expect(book.text("k")).toContain("来自「db」");
    const md = readFileSync(join(dir, `${encodeURIComponent("k")}.notebook.md`), "utf-8");
    expect(md).toContain("｜来自「db」");
  });

  it("坏行跳过，不丢整份", () => {
    const book = new NotebookStore({ dir });
    book.append("k", { text: "有效条目" });
    const file = join(dir, `${encodeURIComponent("k")}.notebook.jsonl`);
    const raw = readFileSync(file, "utf-8");
    // 手动插一行坏数据（模拟崩溃残留）
    require("node:fs").appendFileSync(file, "{坏行\n");
    expect(raw).toContain("有效条目");
    expect(book.items("k")).toHaveLength(1);
  });
});

describe("小本本 · 从聊天里抽「事」", () => {
  it("命中约定类关键词时会调模型抽取并落条目", async () => {
    const prompts: string[] = [];
    const book = new NotebookStore({
      dir,
      summarize: async (p: string) => {
        prompts.push(p);
        return JSON.stringify({
          facts: [{ text: "主人要我以后日报写薄版", quote: "以后日报写薄版就行" }],
          done: [],
        });
      },
    });
    const ok = await book.maybeExtract("k", [user("以后日报写薄版就行")]);
    expect(ok).toBe(true);
    expect(prompts[0]).toContain("以后日报写薄版就行");
    expect(book.open("k")[0].text).toBe("主人要我以后日报写薄版");
  });

  it("没命中关键词就不调模型（省钱）", async () => {
    let calls = 0;
    const book = new NotebookStore({
      dir,
      summarize: async () => {
        calls++;
        return '{"facts":[],"done":[]}';
      },
    });
    const ok = await book.maybeExtract("k", [user("今天天气不错")]);
    expect(ok).toBe(false);
    expect(calls).toBe(0);
  });

  it("force 可以跳过关键词闸", async () => {
    let calls = 0;
    const book = new NotebookStore({
      dir,
      summarize: async () => {
        calls++;
        return '{"facts":[{"text":"一件事","quote":"一句话"}],"done":[]}';
      },
    });
    expect(await book.maybeExtract("k", [user("随便聊聊")], { force: true })).toBe(true);
    expect(calls).toBe(1);
  });

  it("模型返回里带了已了结的 id 就打勾", async () => {
    const book = new NotebookStore({
      dir,
      summarize: async () => JSON.stringify({ facts: [], done: ["f1"] }),
    });
    book.append("k", { text: "帮他查冬转公告" });
    expect(await book.maybeExtract("k", [user("公告我看到了，不用查了，记住别重复问")], { force: true })).toBe(
      true,
    );
    expect(book.open("k")).toHaveLength(0);
  });

  it("模型返回不是 JSON 时整次放弃，不瞎记", async () => {
    const book = new NotebookStore({ dir, summarize: async () => "好的，我记住了" });
    const ok = await book.maybeExtract("k", [user("记住这个")], { force: true });
    expect(ok).toBe(false);
    expect(book.items("k")).toHaveLength(0);
  });

  it("模型挂了也不抛异常", async () => {
    const logs: string[] = [];
    const book = new NotebookStore({
      dir,
      summarize: async () => {
        throw new Error("模型挂了");
      },
      log: (m) => logs.push(m),
    });
    await expect(book.maybeExtract("k", [user("记住这个")], { force: true })).resolves.toBe(false);
    expect(logs.join("\n")).toContain("抽取失败");
  });

  it("两次抽取之间去抖（10 分钟内不重复花模型钱）", async () => {
    let calls = 0;
    const book = new NotebookStore({
      dir,
      summarize: async () => {
        calls++;
        return '{"facts":[],"done":[]}';
      },
    });
    await book.maybeExtract("k", [user("记住第一件")]);
    await book.maybeExtract("k", [user("记住第二件")]);
    expect(calls).toBe(1);
  });
});

describe("提示词与工具函数", () => {
  it("buildFactsPrompt 带上原话要求、未了结清单与聊天记录", () => {
    const prompt = buildFactsPrompt(
      [user("以后日报写薄版")],
      [{ id: "f1", date: "2026-12-01", text: "帮他查公告", quote: "", status: "open" }],
    );
    expect(prompt).toContain("逐字照抄");
    expect(prompt).toContain("id=f1");
    expect(prompt).toContain("以后日报写薄版");
  });

  it("extractJson 容忍 ```json 围栏和前后废话", () => {
    expect(extractJson('```json\n{"facts":[],"done":[]}\n```')).toEqual({ facts: [], done: [] });
    expect(extractJson('结果如下：{"facts":[]} 收工')).toEqual({ facts: [] });
    expect(extractJson("没有 JSON")).toBeNull();
  });

  it("normalizeText 忽略标点空白", () => {
    expect(normalizeText("日报，改成 薄版！")).toBe(normalizeText("日报改成薄版"));
  });

  it("localDate 用本地时区的日期", () => {
    expect(localDate(at("2026-12-02T00:30:00+08:00"))).toBe("2026-12-02");
  });
});

describe("和 MemoryStore 的衔接（两层一起注入）", () => {
  it("text() 里小本本排在摘要前面，两条链互不覆盖", async () => {
    const { MemoryStore } = await import("../src/memory");
    const store = new MemoryStore({
      dir,
      summarize: async (p: string) => (p.includes("小本本") || p.includes("未了结的事") ? '{"facts":[{"text":"事A","quote":"原话A"}],"done":[]}' : "摘要B"),
      l1Every: 1,
      l2AfterSegments: 99,
      now: () => at("2026-12-02T10:00:00+08:00"),
    });
    await store.maybeSummarize("k", [user("记住：以后日报写薄版")]);
    const text = store.text("k");
    expect(text).toContain("【小本本 · 未了结的事】");
    expect(text).toContain("事A");
    expect(text).toContain("【近期摘要】");
    expect(text.indexOf("【小本本")).toBeLessThan(text.indexOf("【近期摘要】"));
    expect(existsSync(join(dir, `${encodeURIComponent("k")}.notebook.jsonl`))).toBe(true);
  });
});