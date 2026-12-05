/**
 * 会话级逐字历史（内存 + 逐字落盘）。
 * ============================================================================
 * 与 QQ 侧的 `ConversationStore` 同构：按会话键隔离、逐字落
 * `data/memory/wechat/<encodeKey(key)>.jsonl`、默认保留 10 天，过期删除；
 * 摘要是长期记忆，由 memory.ts 负责，**永久保留**。
 *
 * 与 QQ 侧的两点差异：
 *   1. 对外仍按「一问一答」追加（`append(key, user, answer)`），取回放时转成
 *      `AgentTurn[]`，保持适配器调用不变；
 *   2. 摘要需要带时间戳的原始行，故另开 `messages(key)` 返回 `ChatMessage[]`。
 *
 * 不配 `persist` 时行为与旧版完全一致（纯内存环形，只留最近 N 条）。
 * 落盘失败只降级为「本次不落盘」，绝不影响聊天链路；命中疑似凭证的行不落盘。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentTurn } from "./agent";

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
  /** 写入时间（毫秒）。 */
  at: number;
}

export interface PersistOptions {
  /** 逐字落盘目录，如 `<repo>/data/memory/wechat`。 */
  dir: string;
  /** 逐字保留时长（毫秒），超过即在 get/prune 时清理。默认 10 天。 */
  retentionMs?: number;
}

export interface HistoryStoreOptions {
  /** 每个会话最多回放几条（user + assistant 都算），默认 12。 */
  maxMessages?: number;
  /** 纯内存模式的静默过期时长（毫秒）；0 = 不过期。默认 30 分钟。配了 persist 时改用 retentionMs。 */
  ttlMs?: number;
  /** 可注入时钟，便于测试。 */
  now?: () => number;
  /** 逐字落盘；不配则保持旧版纯内存行为。 */
  persist?: PersistOptions;
}

/** 逐字对话默认保留 10 天（与 QQ 侧口径一致）。 */
export const DEFAULT_RETENTION_MS = 10 * 24 * 60 * 60_000;

/**
 * 会话键 → 文件名安全片段。
 * 键里有 `:`（Windows 文件名非法）且不同键可能归一化成同一替换结果，
 * 所以用 encodeURIComponent 做**可逆**转义，避免不同会话写到同一个文件。
 */
export function encodeKey(key: string): string {
  return encodeURIComponent(key);
}

/** 命中疑似凭证的行不落盘（与 QQ 侧 `archive.isSensitive` 同口径）。 */
const SENSITIVE = /(sessdata|bili_jct|dedeuserid|buvid3|api[_-]?key|authorization\s*[:=]\s*bearer|sk-[A-Za-z0-9]{16,})/i;

export function isSensitive(text: string): boolean {
  return SENSITIVE.test(String(text ?? ""));
}

export class HistoryStore {
  private readonly maxMessages: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly persist?: { dir: string; retentionMs: number };
  private readonly sessions = new Map<string, ChatMessage[]>();
  /** 已从磁盘加载过的键（懒加载，避免启动时扫全部文件）。 */
  private readonly loaded = new Set<string>();

  constructor(options: HistoryStoreOptions = {}) {
    this.maxMessages = Math.max(1, Math.floor(options.maxMessages ?? 12));
    this.ttlMs = options.ttlMs ?? 30 * 60_000;
    this.now = options.now ?? (() => Date.now());
    if (options.persist) {
      this.persist = {
        dir: options.persist.dir,
        retentionMs: options.persist.retentionMs ?? DEFAULT_RETENTION_MS,
      };
    }
  }

  /** 过期时间下界；窗口 <= 0 表示永不过期。 */
  private cutoff(): number {
    const window = this.persist ? this.persist.retentionMs : this.ttlMs;
    return window > 0 ? this.now() - window : Number.NEGATIVE_INFINITY;
  }

  private fileOf(key: string): string {
    return join(this.persist!.dir, `${encodeKey(key)}.jsonl`);
  }

  /** 首次访问某个会话时从磁盘懒加载。 */
  private ensureLoaded(key: string): void {
    if (!this.persist || this.loaded.has(key)) return;
    this.loaded.add(key);
    const file = this.fileOf(key);
    if (!existsSync(file)) return;
    try {
      const list: ChatMessage[] = [];
      for (const line of readFileSync(file, "utf-8").split("\n")) {
        const text = line.trim();
        if (!text) continue;
        // 崩溃残留的半行解析失败即可跳过，不因一行坏数据丢掉整个会话。
        try {
          const m = JSON.parse(text) as Partial<ChatMessage>;
          if (
            (m.role === "user" || m.role === "assistant") &&
            typeof m.content === "string" &&
            typeof m.at === "number"
          ) {
            list.push({ role: m.role, content: m.content, at: m.at });
          }
        } catch {
          /* 跳过坏行 */
        }
      }
      this.sessions.set(key, list);
    } catch {
      /* 读不了就当空会话，不影响聊天 */
    }
  }

  /** 该会话未过期的原始消息（带时间戳，供摘要使用；返回副本）。 */
  messages(key: string): ChatMessage[] {
    this.ensureLoaded(key);
    const list = this.sessions.get(key);
    if (!list) return [];
    const cutoff = this.cutoff();
    const fresh = cutoff === Number.NEGATIVE_INFINITY ? list.slice() : list.filter((m) => m.at >= cutoff);
    if (fresh.length === 0) {
      this.sessions.delete(key);
      return [];
    }
    if (fresh.length !== list.length) this.sessions.set(key, fresh);
    return fresh;
  }

  /** 取该会话用于回放的消息（纯内存模式截到最近 N 条）。 */
  get(key: string): AgentTurn[] {
    const fresh = this.messages(key);
    const limited = this.persist ? fresh : fresh.slice(-this.maxMessages);
    return limited.map((m) => ({ role: m.role, content: m.content }));
  }

  /** 追加一轮问答；纯内存模式下超出上限时丢掉最旧的。 */
  append(key: string, userText: string, answer: string): void {
    const user = String(userText ?? "").trim();
    const assistant = String(answer ?? "").trim();
    if (!user && !assistant) return;
    this.ensureLoaded(key);
    const list = this.sessions.get(key) ?? [];
    const at = this.now();
    const rows: ChatMessage[] = [];
    if (user) rows.push({ role: "user", content: user, at });
    if (assistant) rows.push({ role: "assistant", content: assistant, at });
    list.push(...rows);
    // 落盘模式下由 retention 决定裁剪，内存里保留整个保留窗口，供摘要使用。
    if (!this.persist) {
      while (list.length > this.maxMessages) list.shift();
    }
    this.sessions.set(key, list);
    for (const row of rows) this.persistLine(key, row);
  }

  /** 清空某个会话。同时删掉落盘文件。 */
  clear(key: string): void {
    this.sessions.delete(key);
    this.loaded.add(key);
    if (!this.persist) return;
    try {
      rmSync(this.fileOf(key), { force: true });
    } catch {
      /* 删不掉也无妨，内存已清 */
    }
  }

  /** 当前还在跟踪的会话数（状态输出 / 测试用）。 */
  get size(): number {
    return this.sessions.size;
  }

  /**
   * 清理超过保留窗口的逐字行（启动时 + 每日一次调用）。
   * 返回被删除的行数；不做模型调用。
   */
  prune(): number {
    if (!this.persist) return 0;
    const cutoff = this.cutoff();
    if (cutoff === Number.NEGATIVE_INFINITY) return 0;
    let removed = 0;

    let names: string[];
    try {
      names = readdirSync(this.persist.dir);
    } catch {
      return 0;
    }
    for (const name of names) {
      // ⚠️ 只清**逐字**那一份：`.segments.jsonl`（摘要段）和 `.notebook.jsonl`（小本本）
      //    没有 `at` 字段，会被当成"全部超期"整文件删掉（2026-12-02 实测踩到）✗。
      if (!name.endsWith(".jsonl")) continue;
      if (/\.(segments|notebook)\.jsonl$/.test(name)) continue;
      const file = join(this.persist.dir, name);
      const kept: string[] = [];
      let dropped = 0;
      try {
        for (const line of readFileSync(file, "utf-8").split("\n")) {
          const text = line.trim();
          if (!text) continue;
          let at = Number.NaN;
          try {
            at = Number((JSON.parse(text) as { at?: number }).at);
          } catch {
            at = Number.NaN;
          }
          if (Number.isFinite(at) && at >= cutoff) kept.push(text);
          else dropped++;
        }
      } catch {
        continue;
      }
      if (!dropped) continue;
      removed += dropped;
      try {
        if (kept.length) writeFileSync(file, `${kept.join("\n")}\n`, "utf-8");
        else rmSync(file);
      } catch {
        /* 写不动就留着，下次再清 */
      }
    }

    // 内存缓存按同一窗口裁剪，避免内存里留着已过期的消息。
    for (const [key, list] of this.sessions) {
      const fresh = list.filter((m) => m.at >= cutoff);
      if (fresh.length) this.sessions.set(key, fresh);
      else this.sessions.delete(key);
    }
    return removed;
  }

  /** 追加一行到磁盘；命中凭证模式或写失败时静默跳过。 */
  private persistLine(key: string, message: ChatMessage): void {
    if (!this.persist) return;
    if (isSensitive(message.content)) return;
    try {
      mkdirSync(this.persist.dir, { recursive: true });
      appendFileSync(this.fileOf(key), `${JSON.stringify(message)}\n`, "utf-8");
    } catch {
      /* 落盘失败不影响内存会话 */
    }
  }
}
