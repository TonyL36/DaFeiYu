/**
 * 长期记忆与总结（分级压缩）。
 * ============================================================================
 * 与 `packages/dafeiyu-qq/src/memory.ts` 同构，差异只有落盘目录（`data/memory/wechat`）。
 *
 * 逐字对话由 history.ts 按保留窗口（默认 10 天）清理；**摘要永久保留**（设计 §6.1）。
 * 摘要过长时再压一层，避免无限膨胀：
 *
 *   L1 段摘要：新增逐字达到阈值 → 压成一段「事实/偏好」摘要 → <key>.segments.jsonl
 *   L2 会话摘要：L1 段数达到阈值 → 把「已有 L2 + 全部 L1」压成新的 L2 → <key>.summary.md
 *
 * 注入顺序（设计 §6.4）：人设 + 语气 → **本文件的 L2 + 未折叠的 L1** → 最近逐字 → 本轮。
 *
 * 三条硬约束：
 *   1. **不抛异常**：任何失败（模型不可用 / 磁盘写不动）只记一行日志并放弃本次压缩，
 *      绝不把聊天链路带崩；下一次有新消息时会重试（覆盖点按时间戳推进，不丢消息）。
 *   2. **不写语气模仿**：摘要只写事实与偏好，避免把「傲娇语气」压进长期记忆后跑偏（R-8）。
 *   3. **覆盖点按时间戳**：裁剪逐字不会让摘要重复或漏压。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChatMessage } from "./history";
import { encodeKey } from "./history";
import { NotebookStore } from "./notebook";

export interface MemorySegment {
  /** 生成时间（毫秒）。 */
  at: number;
  /** 本段覆盖的最早 / 最新逐字时间（毫秒）。 */
  fromAt: number;
  toAt: number;
  /** 摘要正文。 */
  text: string;
}

export interface MemoryStoreOptions {
  /** 落盘目录，如 `<repo>/data/memory/wechat`。 */
  dir: string;
  /** 生成摘要的函数；注入便于测试。默认走 dafeiyu-router 的 chat 类模型。 */
  summarize?: (prompt: string) => Promise<string>;
  /** 多少条新增逐字触发一次 L1，默认 20。 */
  l1Every?: number;
  /** 多少段 L1 触发一次 L2，默认 4。 */
  l2AfterSegments?: number;
  /** 可注入时钟，便于测试。 */
  now?: () => number;
  log?: (message: string) => void;
  /**
   * 第二层记忆（小本本：事）。不给就按 dir + summarize 自动建一份；
   * 传 `false` 可以关掉（测试里只测摘要链时用）。
   */
  notebook?: NotebookStore | false;
}

interface IndexEntry {
  /** 覆盖点：该时间（含）之前的逐字已进入 L1。 */
  lastFoldedAt: number;
  updatedAt: number;
}

const DEFAULT_L1_EVERY = 20;
const DEFAULT_L2_AFTER = 4;

/** 生成摘要用的提示词。刻意只问事实与偏好，不要语气模仿。 */
export function buildL1Prompt(messages: ChatMessage[]): string {
  const lines = messages
    .map((m) => `${m.role === "user" ? "用户" : "大肥鱼"}：${m.content}`)
    .join("\n");
  return (
    "下面是一段人与「大肥鱼」的聊天记录。请把它压缩成**不超过 120 字**的中文摘要，只写：\n" +
    "1) 用户提到的事实（身份、处境、在做什么）；\n" +
    "2) 用户的偏好与明确要求；\n" +
    "3) 尚未了结的事情。\n" +
    "不要写语气、不要模仿口吻、不要输出列表符号、不要编造没出现的信息。直接输出摘要正文。\n\n" +
    lines
  );
}

export function buildL2Prompt(previous: string, segments: MemorySegment[]): string {
  const body = segments.map((s) => s.text).join("\n");
  const head = previous.trim() ? `已有长期摘要：\n${previous.trim()}\n\n` : "";
  return (
    head +
    "下面是同一个人与「大肥鱼」的若干段历史摘要。请合并成**不超过 200 字**的中文长期摘要：\n" +
    "只保留仍然有效的事实与偏好，去掉重复与过期内容；不要写语气、不要输出列表符号、不要编造。直接输出正文。\n\n" +
    body
  );
}

/** 默认摘要器：走 dafeiyu-router 的 chat 类模型（L1/免费档）。 */
export function routerSummarizer(routerUrl: string): (prompt: string) => Promise<string> {
  return async (prompt: string): Promise<string> => {
    const resp = await fetch(`${routerUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "dafeiyu",
        messages: [{ role: "user", content: prompt }],
        stream: false,
      }),
    });
    if (!resp.ok) throw new Error(`summarizer returned ${resp.status}`);
    const data = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const text = String(data.choices?.[0]?.message?.content ?? "").trim();
    if (!text) throw new Error("summarizer returned empty content");
    return text;
  };
}

export class MemoryStore {
  private readonly dir: string;
  private readonly summarize?: (prompt: string) => Promise<string>;
  private readonly l1Every: number;
  private readonly l2AfterSegments: number;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  /** 第二层记忆：「事」的小本本（不随摘要压缩）。 */
  private readonly notebook?: NotebookStore;
  /** 同一会话的压缩串行化，避免两次触发互相覆盖。 */
  private readonly inFlight = new Set<string>();

  constructor(options: MemoryStoreOptions) {
    this.dir = options.dir;
    this.summarize = options.summarize;
    this.l1Every = Math.max(1, options.l1Every ?? DEFAULT_L1_EVERY);
    this.l2AfterSegments = Math.max(1, options.l2AfterSegments ?? DEFAULT_L2_AFTER);
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? ((message: string) => console.log(message));
    if (options.notebook === false) {
      this.notebook = undefined;
    } else if (options.notebook) {
      this.notebook = options.notebook;
    } else {
      this.notebook = new NotebookStore({
        dir: options.dir,
        summarize: options.summarize,
        now: this.now,
        log: this.log,
      });
    }
  }

  private segmentsFile(key: string): string {
    return join(this.dir, `${encodeKey(key)}.segments.jsonl`);
  }

  private summaryFile(key: string): string {
    return join(this.dir, `${encodeKey(key)}.summary.md`);
  }

  private indexFile(): string {
    return join(this.dir, "index.json");
  }

  /** 读该会话的 L2 摘要（不存在返回空串）。 */
  summary(key: string): string {
    try {
      const file = this.summaryFile(key);
      if (!existsSync(file)) return "";
      return readFileSync(file, "utf-8").trim();
    } catch {
      return "";
    }
  }

  /** 读该会话未折叠的 L1 段。 */
  segments(key: string): MemorySegment[] {
    try {
      const file = this.segmentsFile(key);
      if (!existsSync(file)) return [];
      const out: MemorySegment[] = [];
      for (const line of readFileSync(file, "utf-8").split("\n")) {
        const text = line.trim();
        if (!text) continue;
        try {
          const seg = JSON.parse(text) as Partial<MemorySegment>;
          if (typeof seg.text === "string" && seg.text.trim()) {
            out.push({
              at: Number(seg.at) || 0,
              fromAt: Number(seg.fromAt) || 0,
              toAt: Number(seg.toAt) || 0,
              text: seg.text.trim(),
            });
          }
        } catch {
          /* 跳过坏行 */
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  /** 注入用的长期记忆文本（小本本 + L2 + 未折叠 L1）；没有则返回空串。 */
  text(key: string): string {
    const parts: string[] = [];
    const book = this.notebook?.text(key) ?? "";
    if (book) parts.push(book);
    const l2 = this.summary(key);
    if (l2) parts.push(`【长期摘要】\n${l2}`);
    const segs = this.segments(key);
    if (segs.length) parts.push(`【近期摘要】\n${segs.map((s) => s.text).join("\n")}`);
    return parts.join("\n\n");
  }

  /** 是否有任何长期记忆（面板/状态展示用）。 */
  has(key: string): boolean {
    return (
      this.summary(key) !== "" || this.segments(key).length > 0 || Boolean(this.notebook?.has(key))
    );
  }

  /**
   * 按需生成摘要。无新增 / 未达阈值 / 失败时直接返回，不抛错。
   * 返回本次是否新写了摘要。
   *
   * 顺带（第二层）：每回被调用都先看一眼「事」——说到约定类的话就立刻抽一次小本本
   * （关键词闸 + 10 分钟去抖在 NotebookStore 里；不命中的话这里几乎零开销）。
   */
  async maybeSummarize(key: string, messages: ChatMessage[]): Promise<boolean> {
    if (this.notebook) {
      try {
        await this.notebook.maybeExtract(key, messages);
      } catch {
        /* 小本本失败不影响摘要链 */
      }
    }
    if (!this.summarize || this.inFlight.has(key)) return false;

    const pending = messages.filter((m) => m.at > this.indexOf(key).lastFoldedAt);
    if (pending.length < this.l1Every) return false;
    if (this.inFlight.has(key)) return false;

    this.inFlight.add(key);
    try {
      const l1 = await this.run(buildL1Prompt(pending));
      if (!l1) return false;
      this.appendSegment(key, {
        at: this.now(),
        fromAt: pending[0].at,
        toAt: pending[pending.length - 1].at,
        text: l1,
      });
      this.writeIndex(key, { lastFoldedAt: pending[pending.length - 1].at, updatedAt: this.now() });

      const segs = this.segments(key);
      if (segs.length >= this.l2AfterSegments) {
        const l2 = await this.run(buildL2Prompt(this.summary(key), segs));
        if (l2) {
          this.writeText(this.summaryFile(key), l2);
          this.writeText(this.segmentsFile(key), "");
        }
      }
      return true;
    } catch (err) {
      this.log(`[memory] 摘要失败（会话 ${key}），本次跳过：${(err as Error).message}`);
      return false;
    } finally {
      this.inFlight.delete(key);
    }
  }

  /** 清空该会话的长期记忆（面板清空记忆用）；逐字由 history.reset 清。 */
  reset(key: string): void {
    this.writeText(this.summaryFile(key), "");
    this.writeText(this.segmentsFile(key), "");
    this.writeIndex(key, { lastFoldedAt: 0, updatedAt: this.now() });
    this.notebook?.reset(key);
  }

  private async run(prompt: string): Promise<string | null> {
    if (!this.summarize) return null;
    const text = String((await this.summarize(prompt)) ?? "").trim();
    return text || null;
  }

  private appendSegment(key: string, segment: MemorySegment): void {
    try {
      mkdirSync(this.dir, { recursive: true });
      appendFileSync(this.segmentsFile(key), `${JSON.stringify(segment)}\n`, "utf-8");
    } catch {
      /* 写不动就放弃本次压缩 */
    }
  }

  /** 覆盖写文本；空串表示删除内容（保留空文件，读取时视作无）。 */
  private writeText(file: string, text: string): void {
    try {
      mkdirSync(this.dir, { recursive: true });
      writeFileSync(file, text, "utf-8");
    } catch {
      /* 写不动就放弃 */
    }
  }

  private readIndex(): Record<string, IndexEntry> {
    try {
      const file = this.indexFile();
      if (!existsSync(file)) return {};
      const parsed = JSON.parse(readFileSync(file, "utf-8")) as Record<string, IndexEntry>;
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  private indexOf(key: string): IndexEntry {
    return this.readIndex()[key] ?? { lastFoldedAt: 0, updatedAt: 0 };
  }

  private writeIndex(key: string, entry: IndexEntry): void {
    try {
      mkdirSync(this.dir, { recursive: true });
      const index = this.readIndex();
      index[key] = entry;
      writeFileSync(this.indexFile(), JSON.stringify(index, null, 2), "utf-8");
    } catch {
      /* 写不动下次重算，最坏重复压缩一次 */
    }
  }
}
