/**
 * 小本本（第二层记忆）——「事」这一层。
 * ============================================================================
 * 2026-12-02 凌晨主人定的：记忆分两层，**不能全压**。
 *   · 第一层 = memory.ts 那套摘要链（L1 段 → L2 总摘要）：负责"最近在聊什么"，会压缩；
 *   · 第二层 = 这里的小本本：把**事**单独抽出来 —— 约定、偏好、还没了结的事，
 *     一条一条带着**日期**和**用户原话**存着，了结了就在那条上**打勾**，
 *     **不跟摘要一起被压掉**（摘要压缩只动第一层，这一层只增不改）。✓
 *
 * 存法（都放家目录 data/memory/<端>/ 下）：
 *   · `<key>.notebook.jsonl` —— 权威数据，一行一条（好读、好追加、坏行可跳过）；
 *   · `<key>.notebook.md`    —— 给人看的镜像，每次写入重排一遍（带 [ ]/[x] 勾选框）。
 *
 * 谁往里写：
 *   · **宿主自己抽**：每攒够一批新消息（或说到约定类的话）就调一次模型，抽成条目；
 *   · 主人（或他的 AI）**也可以直接手改那份 md/ jsonl**，下次读取就是最新的 ——
 *     这里**不缓存**，每次都从盘上读，所以两边不会打架。
 *
 * 三条硬约束（与 memory.ts 一致）：
 *   1. **不抛异常**：模型不可用 / 盘写不动 ⇒ 记一行日志、放弃本次抽取，绝不带崩聊天；
 *   2. **不编造**：原话必须是用户真说过的句子；模型返回解析不了就整次放弃，不瞎补；
 *   3. **判重**：同一件事反复说不会刷出一堆重复条目（按归一化文本 + 包含关系去重）。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChatMessage } from "./history";
import { encodeKey } from "./history";

export interface NotebookItem {
  /** 稳定编号，如 `f3`；打勾 / 引用时用它。 */
  id: string;
  /** 记下这件事的日期（YYYY-MM-DD，本地时区）。 */
  date: string;
  /** 事本身，一句话。 */
  text: string;
  /** 用户原话（逐字）。 */
  quote: string;
  /** 这件事是**谁说的**（聊天对象），比如「谨旸」；群聊里可能是「db」这类别人。 */
  by?: string;
  status: "open" | "done";
  /** 了结的日期（YYYY-MM-DD）；open 时没有。 */
  doneDate?: string;
}

export interface NotebookOptions {
  /** 落盘目录，如 `<repo>/data/memory/qq`。 */
  dir: string;
  /** 抽取/判了结用的模型；不给就只做读写（手改也能用）。 */
  summarize?: (prompt: string) => Promise<string>;
  /** 可注入时钟，便于测试。 */
  now?: () => number;
  log?: (message: string) => void;
  /** 关键词触发后，同一会话最快隔多久再抽一次（毫秒），默认 10 分钟。 */
  minGapMs?: number;
  /** 单次最多抽几条，默认 3。 */
  maxFactsPerRun?: number;
}

/** 说到这些词，就值得马上抽一次「事」（不用等攒够 20 条）。 */
export const CAPTURE_HINTS = [
  "记住",
  "记得",
  "别忘",
  "约定",
  "答应",
  "说好",
  "以后",
  "下次",
  "改天",
  "回头",
  "明天",
  "后天",
  "周末",
  "别再",
  "一定要",
  "帮我记",
  "提醒",
  "定个",
  "改主意",
  "改成",
  "偏好",
  "不喜欢",
  "讨厌",
  "喜欢",
  "了结",
  "办完了",
  "搞定了",
];

/** 本地日期 YYYY-MM-DD。 */
export function localDate(at: number): string {
  const d = new Date(at);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 归一化文本：去空白与标点，用来判重 / 判包含。 */
export function normalizeText(text: string): string {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[\s，。、；：！？,.;:!?~～…—\-（）()【】\[\]「」『』"'"'*#@/\\|]/g, "");
}

/** 从模型输出里抠出一段 JSON（容忍 ```json 围栏 / 前后废话）。 */
export function extractJson(raw: string): unknown {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const body = fenced ? fenced[1] : text;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(body.slice(start, end + 1));
  } catch {
    return null;
  }
}

/** 抽取提示词：只要「事」，原话必须逐字，不许编。 */
export function buildFactsPrompt(messages: ChatMessage[], open: NotebookItem[], maxFacts = 3): string {
  const lines = messages
    .map((m) => `${m.role === "user" ? "用户" : "大肥鱼"}：${m.content}`)
    .join("\n");
  const openText = open.length
    ? open.map((it) => `- id=${it.id} · ${it.text}`).join("\n")
    : "（目前没有未了结的事）";
  return (
    "下面是一段聊天记录，和一份「还没了结的事」清单。请只做两件事：\n" +
    "1) 从这段聊天里找出**新的事**：用户交代要记住的、定下的约定、明确的偏好、还没办完的事；\n" +
    "   不要收寒暄、不要收用户随口的一句情绪、不要收已经在清单里的。\n" +
    `   最多 ${maxFacts} 条；每条给一句话的「事」，外加**原话**（必须逐字照抄聊天里的句子，不许润色、不许编）；\n` +
    "   如果这段里有**多个说话人**（群聊 / 转述别人），在「by」里写明**这件事是谁说的**（昵称或简称），\n" +
    "   比如主人说的是「谨旸」、别人说的是「db」；只有一个人时 by 可以留空。\n" +
    "2) 看清单里有没有**已经被了结**的（当事人说办完了 / 不用了 / 取消 / 改主意不这样了）：有就列它的 id。\n" +
    '只输出 JSON，不要解释，格式：{"facts":[{"text":"一句话的事","quote":"原话","by":"谁说的"}],"done":["id1"]}\n' +
    "没有新的就 facts 为空数组；没有了结的就 done 为空数组。\n\n" +
    "===== 未了结的事 =====\n" +
    openText +
    "\n\n===== 聊天记录 =====\n" +
    lines
  );
}

interface CaptureMark {
  at: number;
}

export class NotebookStore {
  private readonly dir: string;
  private readonly summarize?: (prompt: string) => Promise<string>;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly minGapMs: number;
  private readonly maxFactsPerRun: number;
  /** 同一会话的抽取串行化，避免两次触发互相覆盖。 */
  private readonly inFlight = new Set<string>();
  /** 上次关键词抽取时间（只在内存里；重启后允许再抽一次，无害）。 */
  private readonly lastCapture = new Map<string, CaptureMark>();

  constructor(options: NotebookOptions) {
    this.dir = options.dir;
    this.summarize = options.summarize;
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? ((message: string) => console.log(message));
    this.minGapMs = Math.max(0, options.minGapMs ?? 10 * 60_000);
    this.maxFactsPerRun = Math.max(1, options.maxFactsPerRun ?? 3);
  }

  private jsonlFile(key: string): string {
    return join(this.dir, `${encodeKey(key)}.notebook.jsonl`);
  }

  private mdFile(key: string): string {
    return join(this.dir, `${encodeKey(key)}.notebook.md`);
  }

  /** 读该会话的小本本（坏行跳过，不因为一行坏数据丢掉全部）。 */
  items(key: string): NotebookItem[] {
    try {
      const file = this.jsonlFile(key);
      if (!existsSync(file)) return [];
      const out: NotebookItem[] = [];
      for (const line of readFileSync(file, "utf-8").split("\n")) {
        const text = line.trim();
        if (!text) continue;
        try {
          const raw = JSON.parse(text) as Partial<NotebookItem>;
          if (!raw || typeof raw.text !== "string" || !raw.text.trim()) continue;
          out.push({
            id: typeof raw.id === "string" && raw.id ? raw.id : `f${out.length + 1}`,
            date: typeof raw.date === "string" && raw.date ? raw.date : localDate(this.now()),
            text: raw.text.trim(),
            quote: typeof raw.quote === "string" ? raw.quote.trim() : "",
            by: typeof raw.by === "string" && raw.by.trim() ? raw.by.trim() : undefined,
            status: raw.status === "done" ? "done" : "open",
            doneDate: typeof raw.doneDate === "string" && raw.doneDate ? raw.doneDate : undefined,
          });
        } catch {
          /* 跳过坏行 */
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  /** 未了结的事（TODO 清单）。 */
  open(key: string): NotebookItem[] {
    return this.items(key).filter((it) => it.status === "open");
  }

  /** 注入给模型看的那段文本；没有内容返回空串。 */
  text(key: string): string {
    const all = this.items(key);
    if (!all.length) return "";
    const open = all.filter((it) => it.status === "open").slice(-40);
    // 最近 30 天里了结的，也留着给模型看（避免"打勾就等于忘掉"）。
    const cutoff = localDate(this.now() - 30 * 24 * 60 * 60_000);
    const done = all
      .filter((it) => it.status === "done" && (it.doneDate ?? it.date) >= cutoff)
      .slice(-10);
    const parts: string[] = [];
    if (open.length) {
      parts.push(
        "【小本本 · 未了结的事】（带日期和原话，了结了会打勾；别当摘要复述）\n" +
          open
            .map(
              (it) =>
                `- ${it.date} · ${it.text}` +
                (it.quote ? ` ｜原话「${it.quote}」` : "") +
                (it.by ? ` ｜来自「${it.by}」` : ""),
            )
            .join("\n"),
      );
    }
    if (done.length) {
      parts.push(
        "【小本本 · 最近了结】\n" +
          done
            .map(
              (it) =>
                `- [x] ${it.date} · ${it.text}` +
                (it.quote ? ` ｜原话「${it.quote}」` : "") +
                (it.by ? ` ｜来自「${it.by}」` : "") +
                ` ｜了结 ${it.doneDate ?? ""}`,
            )
            .join("\n"),
      );
    }
    // 更早的事这里只给个入口：主人问「上月说过啥」时可以顺着这份文件往下翻，不必全塞进上下文。
    parts.push(`（完整小本本：${this.mdFile(key)}）`);
    return parts.join("\n\n");
  }

  has(key: string): boolean {
    return this.items(key).length > 0;
  }

  /** 追加一条「事」；重复的（归一化文本相同或互相包含）不追加。返回新条目或 null。 */
  append(
    key: string,
    input: { text: string; quote?: string; date?: string; id?: string; by?: string },
  ): NotebookItem | null {
    const text = String(input.text ?? "").trim();
    if (!text) return null;
    const existing = this.items(key);
    const norm = normalizeText(text);
    if (!norm) return null;
    for (const it of existing) {
      const other = normalizeText(it.text);
      if (!other) continue;
      if (other === norm) return null;
      // 一件事换了个说法：一条包含另一条且本来就不短 ⇒ 当同一件
      if (Math.min(other.length, norm.length) >= 6 && (other.includes(norm) || norm.includes(other))) return null;
    }
    const nextId =
      input.id ??
      `f${existing.reduce((max, it) => Math.max(max, Number(String(it.id).replace(/^f/, "")) || 0), 0) + 1}`;
    const item: NotebookItem = {
      id: nextId,
      date: input.date ?? localDate(this.now()),
      text,
      quote: String(input.quote ?? "").trim(),
      by: String(input.by ?? "").trim() || undefined,
      status: "open",
    };
    try {
      mkdirSync(this.dir, { recursive: true });
      appendFileSync(this.jsonlFile(key), `${JSON.stringify(item)}\n`, "utf-8");
      this.renderMarkdown(key);
      return item;
    } catch (err) {
      this.log(`[notebook] 写入失败（会话 ${key}）：${(err as Error).message}`);
      return null;
    }
  }

  /** 给某条打勾（了结）。找不到或已经打过就返回 false。 */
  complete(key: string, id: string, when?: string): boolean {
    const all = this.items(key);
    const idx = all.findIndex((it) => it.id === id);
    if (idx < 0 || all[idx].status === "done") return false;
    all[idx] = { ...all[idx], status: "done", doneDate: when ?? localDate(this.now()) };
    return this.rewrite(key, all);
  }

  /** 删掉某条（记错对象了 / 撤销时用）。找不到返回 false。 */
  remove(key: string, id: string): boolean {
    const all = this.items(key);
    const idx = all.findIndex((it) => it.id === id);
    if (idx < 0) return false;
    all.splice(idx, 1);
    return this.rewrite(key, all);
  }

  /** 按 id 改文字 / 原话 / 谁说的（用户纠正时用）。 */
  update(key: string, id: string, patch: { text?: string; quote?: string; by?: string }): boolean {
    const all = this.items(key);
    const idx = all.findIndex((it) => it.id === id);
    if (idx < 0) return false;
    all[idx] = {
      ...all[idx],
      text: patch.text?.trim() || all[idx].text,
      quote: patch.quote?.trim() || all[idx].quote,
      by: patch.by?.trim() || all[idx].by,
    };
    return this.rewrite(key, all);
  }

  /** 用新消息抽一次「事」。关键词触发时才跑（force 可跳过这个闸）。 */
  async maybeExtract(key: string, messages: ChatMessage[], options: { force?: boolean } = {}): Promise<boolean> {
    if (!this.summarize || this.inFlight.has(key)) return false;
    const recent = messages.slice(-8);
    if (!recent.length) return false;

    if (!options.force) {
      const lastUser = [...recent].reverse().find((m) => m.role === "user")?.content ?? "";
      const hit = CAPTURE_HINTS.some((w) => lastUser.includes(w));
      if (!hit) return false;
      const last = this.lastCapture.get(key)?.at ?? 0;
      if (this.now() - last < this.minGapMs) return false;
    }

    this.inFlight.add(key);
    try {
      const prompt = buildFactsPrompt(recent, this.open(key), this.maxFactsPerRun);
      const raw = await this.summarize(prompt);
      const parsed = extractJson(raw) as { facts?: unknown; done?: unknown } | null;
      if (!parsed || typeof parsed !== "object") return false;

      let changed = false;
      const facts = Array.isArray(parsed.facts) ? parsed.facts : [];
      for (const f of facts.slice(0, this.maxFactsPerRun)) {
        const item = f as { text?: unknown; quote?: unknown; by?: unknown };
        const text = String(item?.text ?? "").trim();
        if (!text || text.length > 120) continue;
        if (this.append(key, { text, quote: String(item?.quote ?? "").trim(), by: String(item?.by ?? "").trim() }))
          changed = true;
      }
      const done = Array.isArray(parsed.done) ? parsed.done : [];
      for (const rawId of done) {
        const id = String(rawId ?? "").replace(/^id=/, "").trim();
        if (id && this.complete(key, id)) changed = true;
      }
      this.lastCapture.set(key, { at: this.now() });
      return changed;
    } catch (err) {
      this.log(`[notebook] 抽取失败（会话 ${key}），本次跳过：${(err as Error).message}`);
      return false;
    } finally {
      this.inFlight.delete(key);
    }
  }

  /** 清空某会话的小本本（面板清空记忆用）。 */
  reset(key: string): void {
    try {
      for (const f of [this.jsonlFile(key), this.mdFile(key)]) {
        if (existsSync(f)) writeFileSync(f, "", "utf-8");
      }
    } catch {
      /* 清不掉也无妨，下次写会覆盖 */
    }
  }

  /** 整份重写（打勾 / 改字之后调用；坏行会在这一步被清掉）。 */
  private rewrite(key: string, items: NotebookItem[]): boolean {
    try {
      mkdirSync(this.dir, { recursive: true });
      writeFileSync(
        this.jsonlFile(key),
        items.map((it) => JSON.stringify(it)).join("\n") + (items.length ? "\n" : ""),
        "utf-8",
      );
      this.renderMarkdown(key);
      return true;
    } catch (err) {
      this.log(`[notebook] 重写失败（会话 ${key}）：${(err as Error).message}`);
      return false;
    }
  }

  /** 把人看的镜像那份重排一遍（失败不影响权威数据）。 */
  private renderMarkdown(key: string): void {
    try {
      const all = this.items(key);
      const open = all.filter((it) => it.status === "open");
      const done = all.filter((it) => it.status === "done");
      const lines = [
        "# 小本本 · 事（第二层记忆：带日期和原话，不随摘要压缩）",
        "",
        `更新：${localDate(this.now())}　未了结 ${open.length} 条　已了结 ${done.length} 条`,
        "",
        "## 还没了结",
        "",
        ...(open.length
          ? open.map(
              (it) =>
                `- [ ] ${it.date} · ${it.text}` +
                (it.quote ? ` ｜原话「${it.quote}」` : "") +
                (it.by ? ` ｜来自「${it.by}」` : "") +
                `  (#${it.id})`,
            )
          : ["（空）"]),
        "",
        "## 已经了结",
        "",
        ...(done.length
          ? done.map(
              (it) =>
                `- [x] ${it.date} · ${it.text}` +
                (it.quote ? ` ｜原话「${it.quote}」` : "") +
                (it.by ? ` ｜来自「${it.by}」` : "") +
                ` ｜了结 ${it.doneDate ?? ""}  (#${it.id})`,
            )
          : ["（空）"]),
        "",
      ];
      mkdirSync(this.dir, { recursive: true });
      writeFileSync(this.mdFile(key), lines.join("\n"), "utf-8");
    } catch {
      /* 镜像写不动就算了，权威数据还在 */
    }
  }
}