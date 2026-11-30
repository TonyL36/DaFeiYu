/**
 * 会话与记忆（只读，设计 §3 对话页 / §4.2）。
 *
 * 数据源 = QQ 进程落盘的记忆目录 `data/memory/qq`（`packages/dafeiyu-qq/src/{history,memory}.ts`）：
 *   `<encodeURIComponent(key)>.jsonl`   逐字对话（默认保留 10 天）
 *   `<key>.segments.jsonl`              L1 段摘要（未折叠）
 *   `<key>.summary.md`                  L2 长期摘要（永久）
 *
 * 会话键沿用 QQ 侧约定：私聊 `${selfId}:${userId}`（每人一份）；
 * 群聊 `${selfId}:g${groupId}`（每群一份，群里所有人共享一段记忆）。
 * 旧版本遗留的群内单人键 `${selfId}:g${groupId}:u${userId}` 仍可解析查看（已成孤儿）。
 *
 * - 只读：不落盘、不审计；
 * - 目录固定由 `paths.memoryDir` 提供，key 必须能映射到目录内的文件，越界一律 404；
 * - **不提供清空记忆**：QQ 进程内存里还留着该会话，只删文件不等于「忘掉」，
 *   要等 QQ 控制口给出入口后再开放（设计 §4.2 的 DELETE 行暂缓）。
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { HttpError } from "../errors.js";
import { sendJson } from "../http.js";
import type { ReadOnlyPaths } from "../paths.js";
import { redact } from "../redact.js";
import type { Handler } from "./upstream.js";

/** key 的最大长度，避免构造超长文件名。 */
export const CONVERSATION_KEY_MAX = 128;
/** 列表最多回多少个会话（按文件 mtime 倒序）。 */
export const CONVERSATION_LIST_MAX = 200;

/** `/api/conversations/<key>`；key 里含 `:`，由前端 encodeURIComponent 后再拼。 */
export const CONVERSATION_PATTERN = /^\/api\/conversations\/([^/]+)$/;

/** 与 `packages/dafeiyu-qq/src/history.ts` 的 encodeKey 保持一致（可逆）。 */
export function encodeKey(key: string): string {
  return encodeURIComponent(key);
}

export interface ConversationScope {
  selfId: number | null;
  userId: number | null;
  groupId: number | null;
}

/** 会话键 → 展示用作用域（决定语气覆盖该落在 user、group 还是 groupUser）。 */
export function parseKey(key: string): ConversationScope {
  const parts = key.split(":");
  const num = (raw: string | undefined): number | null => {
    const value = Number(raw);
    return Number.isInteger(value) && value > 0 ? value : null;
  };
  if (parts.length === 3 && parts[1]!.startsWith("g") && parts[2]!.startsWith("u")) {
    // 旧版群内单人键（孤儿，仍可查看）。
    return { selfId: num(parts[0]), groupId: num(parts[1]!.slice(1)), userId: num(parts[2]!.slice(1)) };
  }
  if (parts.length === 2 && parts[1]!.startsWith("g")) {
    // 群聊：每群一份（`selfId:g群号`）。
    return { selfId: num(parts[0]), groupId: num(parts[1]!.slice(1)), userId: null };
  }
  if (parts.length === 2) return { selfId: num(parts[0]), userId: num(parts[1]), groupId: null };
  return { selfId: null, userId: null, groupId: null };
}

interface ChatMessageView {
  role: "user" | "assistant";
  content: string;
  at: number;
}

interface MemorySegmentView {
  at: number;
  fromAt: number;
  toAt: number;
  text: string;
}

/** 逐字文件解析：与 QQ 侧同样「跳过坏行」，一行坏数据不拖垮整个会话。 */
function parseMessages(text: string): ChatMessageView[] {
  const out: ChatMessageView[] = [];
  for (const line of text.split("\n")) {
    const raw = line.trim();
    if (!raw) continue;
    try {
      const m = JSON.parse(raw) as Partial<ChatMessageView>;
      if ((m.role === "user" || m.role === "assistant") && typeof m.content === "string" && typeof m.at === "number") {
        out.push({ role: m.role, content: m.content, at: m.at });
      }
    } catch {
      /* 跳过坏行 */
    }
  }
  return out;
}

function parseSegments(text: string): MemorySegmentView[] {
  const out: MemorySegmentView[] = [];
  for (const line of text.split("\n")) {
    const raw = line.trim();
    if (!raw) continue;
    try {
      const seg = JSON.parse(raw) as Partial<MemorySegmentView>;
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
}

async function readTextOrEmpty(file: string): Promise<string> {
  try {
    return await readFile(file, "utf-8");
  } catch {
    return "";
  }
}

/** 「key → 目录内绝对路径」，任何越界都 404（key 来自 URL，不信任）。 */
function resolveChatFile(paths: ReadOnlyPaths, key: string): string {
  if (!key || key.length > CONVERSATION_KEY_MAX) throw new HttpError(404, "会话不存在");
  const dir = resolve(paths.memoryDir);
  const file = resolve(dir, `${encodeKey(key)}.jsonl`);
  if (!file.startsWith(dir + sep)) throw new HttpError(404, "会话不存在");
  return file;
}

export interface ConversationRoutes {
  list: Handler;
  detail: Handler;
}

export function conversationRoutes(paths: ReadOnlyPaths): ConversationRoutes {
  const list: Handler = async (_req, res) => {
    const dir = resolve(paths.memoryDir);
    let names: string[] = [];
    try {
      names = await readdir(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    const entries: {
      key: string;
      scope: ConversationScope;
      messages: number;
      summaryChars: number;
      segments: number;
      updatedAt: string;
      size: number;
    }[] = [];
    for (const name of names) {
      // 逐字文件：`*.jsonl`，但排除 `*.segments.jsonl`（那是 L1 摘要）。
      if (!name.endsWith(".jsonl") || name.endsWith(".segments.jsonl")) continue;
      const key = decodeURIComponent(name.slice(0, -".jsonl".length));
      const file = join(dir, name);
      let info;
      try {
        info = await stat(file);
      } catch {
        continue;
      }
      const text = await readTextOrEmpty(file);
      const segments = parseSegments(await readTextOrEmpty(join(dir, `${name.slice(0, -".jsonl".length)}.segments.jsonl`)));
      const summary = await readTextOrEmpty(join(dir, `${name.slice(0, -".jsonl".length)}.summary.md`));
      entries.push({
        key,
        scope: parseKey(key),
        messages: parseMessages(text).length,
        summaryChars: summary.trim().length,
        segments: segments.length,
        updatedAt: info.mtime.toISOString(),
        size: info.size,
      });
    }
    entries.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));

    sendJson(res, 200, {
      ok: true,
      at: new Date().toISOString(),
      dir,
      truncated: entries.length > CONVERSATION_LIST_MAX,
      conversations: entries.slice(0, CONVERSATION_LIST_MAX),
    });
  };

  const detail: Handler = async (req, res) => {
    const raw = req.url ?? "/";
    const index = raw.indexOf("?");
    const pathname = index === -1 ? raw : raw.slice(0, index);
    const match = CONVERSATION_PATTERN.exec(pathname);
    if (!match) throw new HttpError(404, "会话不存在");
    const key = decodeURIComponent(match[1]!);
    const file = resolveChatFile(paths, key);

    let text: string;
    try {
      text = await readFile(file, "utf-8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new HttpError(404, "会话不存在或已过期");
      throw error;
    }

    const base = encodeKey(key);
    const segments = parseSegments(await readTextOrEmpty(join(resolve(paths.memoryDir), `${base}.segments.jsonl`)));
    const summary = (await readTextOrEmpty(join(resolve(paths.memoryDir), `${base}.summary.md`))).trim();

    sendJson(res, 200, {
      ok: true,
      at: new Date().toISOString(),
      key,
      scope: parseKey(key),
      messages: parseMessages(text).map((m) => ({ ...m, content: redact(m.content) })),
      summary: redact(summary),
      segments: segments.map((s) => ({ ...s, text: redact(s.text) })),
    });
  };

  return { list, detail };
}
