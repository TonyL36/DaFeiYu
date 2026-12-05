/**
 * 昵称 ↔ id 映射（持久保留）。
 * ============================================================================
 * 微信会话键里带的是 wxid / 群 id（`xxx@chatroom`），面板直接显示就是一串「神奇代码」。
 * 这里把「id → 昵称」的映射落盘到 `data/memory/wechat/contacts.json`，面板只读它来给人看。
 *
 * 两个来源，读时**优先落库的 senderName、缺失时回退 sidecar 昵称映射**：
 *   - `message`：随消息推来的 `senderName`（私聊是备注/昵称，群是群昵称），最贴上下文；
 *   - `sidecar`：从 sidecar `/sessions` 拿到的会话名（好友备注 / 群名），覆盖没聊过消息的对象。
 *
 * 保留策略：id 是键、永远不动；昵称只是值，改备注 / 对方改昵称时刷新值即可，
 * 不会因改名而丢历史，也不会把两个不同的人混成一个。
 * 落盘失败只降级为「本次不落盘」，绝不影响聊天链路。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type ContactSource = "message" | "sidecar";

interface ContactEntry {
  name: string;
  source: ContactSource;
  /** 写入时间（毫秒）。 */
  at: number;
}

interface ContactsFile {
  version: 1;
  updatedAt: string;
  names: Record<string, ContactEntry>;
}

export const CONTACTS_FILE = "contacts.json";

export interface ContactBookOptions {
  /** 落盘目录，通常是 `data/memory/wechat`（与会话逐字同目录）。 */
  dir: string;
  now?: () => number;
  log?: (message: string) => void;
}

function normalizeName(value: unknown): string {
  return String(value ?? "").trim();
}

export class ContactBook {
  private readonly file: string;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private entries: Record<string, ContactEntry> = {};

  constructor(options: ContactBookOptions) {
    this.file = join(options.dir, CONTACTS_FILE);
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? (() => {});
    this.load();
  }

  /** 从磁盘读一次；坏文件当空处理，不抛。 */
  private load(): void {
    if (!existsSync(this.file)) return;
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as Partial<ContactsFile>;
      const names = raw && typeof raw.names === "object" && raw.names ? raw.names : {};
      const out: Record<string, ContactEntry> = {};
      for (const [id, value] of Object.entries(names as Record<string, unknown>)) {
        const key = normalizeName(id);
        if (!key || !value || typeof value !== "object") continue;
        const entry = value as Partial<ContactEntry>;
        const name = normalizeName(entry.name);
        if (!name) continue;
        out[key] = {
          name,
          source: entry.source === "message" ? "message" : "sidecar",
          at: Number.isFinite(entry.at) ? Number(entry.at) : 0,
        };
      }
      this.entries = out;
    } catch (err) {
      this.log(`[dafeiyu-wechat] 昵称映射读取失败，按空处理：${(err as Error).message}`);
      this.entries = {};
    }
  }

  /**
   * 写一个 id→昵称 映射。
   * 规则：`message` 源永远覆盖（最贴上下文）；`sidecar` 源只在「没有记录」或「已有记录也是
   * sidecar」时写入，不覆盖消息里带到的名字。名字没变化时直接返回 false（不触盘）。
   */
  remember(id: string, name: string, source: ContactSource): boolean {
    const key = normalizeName(id);
    const value = normalizeName(name);
    // 名字等于 id（sidecar 常拿 wxid 兜底）时没有信息量，不记。
    if (!key || !value || value === key) return false;
    const prev = this.entries[key];
    if (source === "sidecar" && prev && prev.source === "message") return false;
    if (prev && prev.name === value && prev.source === source) return false;
    this.entries[key] = { name: value, source, at: this.now() };
    this.persist();
    return true;
  }

  /** 合并一批 sidecar 来源的昵称；返回新写入 / 更新的条数。 */
  rememberMany(map: Record<string, string>): number {
    let changed = 0;
    for (const [id, name] of Object.entries(map)) {
      if (this.remember(id, name, "sidecar")) changed++;
    }
    return changed;
  }

  /** 解析某个 id 的展示名：优先 message，其次 sidecar，缺失返回空串。 */
  resolve(id: string): string {
    const key = normalizeName(id);
    if (!key) return "";
    return this.entries[key]?.name ?? "";
  }

  /** 当前全部映射的只读快照（id → 展示名）。 */
  snapshot(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [id, entry] of Object.entries(this.entries)) out[id] = entry.name;
    return out;
  }

  get size(): number {
    return Object.keys(this.entries).length;
  }

  get path(): string {
    return this.file;
  }

  /** 原子写：先写临时文件再 rename，避免面板读到半截内容。 */
  private persist(): void {
    const payload: ContactsFile = {
      version: 1,
      updatedAt: new Date(this.now()).toISOString(),
      names: this.entries,
    };
    const body = JSON.stringify(payload, null, 2);
    const tmp = `${this.file}.tmp`;
    try {
      mkdirSync(join(this.file, ".."), { recursive: true });
      writeFileSync(tmp, body, "utf8");
      renameSync(tmp, this.file);
    } catch (err) {
      this.log(`[dafeiyu-wechat] 昵称映射落盘失败：${(err as Error).message}`);
    }
  }
}
