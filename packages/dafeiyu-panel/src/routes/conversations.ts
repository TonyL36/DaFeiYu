/**
 * 会话与记忆（只读，设计 §3 对话页 / §4.2）。
 *
 * 数据源 = 通道各自的记忆目录：
 *   QQ    `data/memory/qq`      （`packages/dafeiyu-qq/src/{history,memory}.ts`）
 *   微信  `data/memory/wechat`  （`packages/dafeiyu-wechat/src/{history,memory}.ts`，同构）
 *   `<encodeURIComponent(key)>.jsonl`   逐字对话（默认保留 10 天）
 *   `<key>.segments.jsonl`              L1 段摘要（未折叠）
 *   `<key>.summary.md`                  L2 长期摘要（永久）
 *
 * 会话键：
 *   QQ   私聊 `${selfId}:${userId}`（每人一份）；群聊 `${selfId}:g${groupId}`（每群一份）。
 *        旧版遗留的群内单人键 `${selfId}:g${groupId}:u${userId}` 仍可解析查看（已成孤儿）。
 *   微信 私聊 `wechat:${selfWxid}:u${senderWxid}`；群聊 `wechat:${selfWxid}:g${groupId}`。
 *
 * - 只读：不落盘、不审计；
 * - 目录固定由 `paths.memoryDir` / `paths.wechatMemoryDir` 提供（`?channel=wechat` 切微信），
 *   key 必须能映射到目录内的文件，越界一律 404；
 * - **不提供清空记忆**：进程内存里还留着该会话，只删文件不等于「忘掉」，
 *   要等控制口给出入口后再开放（设计 §4.2 的 DELETE 行暂缓）。
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { HttpError } from "../errors.js";
import { sendJson } from "../http.js";
import type { ReadOnlyPaths } from "../paths.js";
import { redact } from "../redact.js";
import { readRelations, relationIndex, type RelationKind } from "../store/relations.js";
import type { Handler } from "./upstream.js";

/** key 的最大长度，避免构造超长文件名。 */
export const CONVERSATION_KEY_MAX = 128;
/** 列表最多回多少个会话（按文件 mtime 倒序）。 */
export const CONVERSATION_LIST_MAX = 200;
/** 微信昵称映射文件名（微信进程 `ContactBook` 落盘，面板只读）。 */
export const WECHAT_CONTACTS_FILE = "contacts.json";

/** `/api/conversations/<key>`；key 里含 `:`，由前端 encodeURIComponent 后再拼。 */
export const CONVERSATION_PATTERN = /^\/api\/conversations\/([^/]+)$/;

/** 与 `packages/dafeiyu-{qq,wechat}/src/history.ts` 的 encodeKey 保持一致（可逆）。 */
export function encodeKey(key: string): string {
  return encodeURIComponent(key);
}

/** 会话所属通道；缺省 QQ（保持旧的 `?channel=` 省略行为）。 */
export type ConversationChannel = "qq" | "wechat";

export interface ConversationScope {
  channel: ConversationChannel;
  /** 自身标识（QQ 号 / wxid）。 */
  selfId: string | null;
  /** 私聊对方 id（QQ 号 / wxid）。 */
  userId: string | null;
  /** 群 id（微信为 `xxx@chatroom`）。 */
  groupId: string | null;
}

/** 会话键 → 展示用作用域（决定语气覆盖该落在 user、group 还是 groupUser）。 */
export function parseKey(key: string): ConversationScope {
  const str = (raw: string | undefined): string | null => (raw ? raw : null);
  // 微信键：`wechat:<selfWxid>:u<senderWxid>` / `wechat:<selfWxid>:g<groupId>`。
  if (key.startsWith("wechat:")) {
    const parts = key.split(":");
    if (parts.length === 3 && parts[2]!.startsWith("u")) {
      return { channel: "wechat", selfId: str(parts[1]), userId: str(parts[2]!.slice(1)), groupId: null };
    }
    if (parts.length === 3 && parts[2]!.startsWith("g")) {
      return { channel: "wechat", selfId: str(parts[1]), userId: null, groupId: str(parts[2]!.slice(1)) };
    }
    return { channel: "wechat", selfId: null, userId: null, groupId: null };
  }
  // QQ 键（数字）。
  const parts = key.split(":");
  if (parts.length === 3 && parts[1]!.startsWith("g") && parts[2]!.startsWith("u")) {
    // 旧版群内单人键（孤儿，仍可查看）。
    return { channel: "qq", selfId: str(parts[0]), groupId: str(parts[1]!.slice(1)), userId: str(parts[2]!.slice(1)) };
  }
  if (parts.length === 2 && parts[1]!.startsWith("g")) {
    // 群聊：每群一份（`selfId:g群号`）。
    return { channel: "qq", selfId: str(parts[0]), groupId: str(parts[1]!.slice(1)), userId: null };
  }
  if (parts.length === 2) return { channel: "qq", selfId: str(parts[0]), userId: str(parts[1]), groupId: null };
  return { channel: "qq", selfId: null, userId: null, groupId: null };
}

/** 取请求查询串里的 `channel`；只认 `wechat`，其余（含缺省）一律 `qq`。 */
function channelOf(req: Parameters<Handler>[0]): ConversationChannel {
  const raw = req.url ?? "";
  const q = raw.indexOf("?");
  if (q === -1) return "qq";
  return new URLSearchParams(raw.slice(q + 1)).get("channel") === "wechat" ? "wechat" : "qq";
}

/** 通道 → 记忆目录。 */
function memoryDirOf(paths: ReadOnlyPaths, channel: ConversationChannel): string {
  return resolve(channel === "wechat" ? paths.wechatMemoryDir : paths.memoryDir);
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

interface NotebookItemView {
  id: string;
  date: string;
  text: string;
  quote: string;
  by?: string;
  status: string;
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

/** 小本本「事」（`<key>.notebook.jsonl`）：带日期/原话/状态，不跟摘要压缩。 */
function parseNotebook(text: string): NotebookItemView[] {
  const out: NotebookItemView[] = [];
  for (const line of text.split("\n")) {
    const raw = line.trim();
    if (!raw) continue;
    try {
      const item = JSON.parse(raw) as Partial<NotebookItemView>;
      if (typeof item.text !== "string" || !item.text.trim()) continue;
      out.push({
        id: typeof item.id === "string" ? item.id : "",
        date: typeof item.date === "string" ? item.date : "",
        text: item.text.trim(),
        quote: typeof item.quote === "string" ? item.quote : "",
        by: typeof item.by === "string" ? item.by : undefined,
        status: item.status === "done" ? "done" : "open",
      });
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
function resolveChatFile(paths: ReadOnlyPaths, key: string, channel: ConversationChannel): string {
  if (!key || key.length > CONVERSATION_KEY_MAX) throw new HttpError(404, "会话不存在");
  const dir = memoryDirOf(paths, channel);
  const file = resolve(dir, `${encodeKey(key)}.jsonl`);
  if (!file.startsWith(dir + sep)) throw new HttpError(404, "会话不存在");
  return file;
}

/**
 * 读微信昵称映射（`data/memory/wechat/contacts.json`）：`id → 昵称`。
 * 坏文件 / 缺失都当空——昵称只是锦上添花，读不到不该影响会话列表。
 */
async function readContactNames(paths: ReadOnlyPaths): Promise<Record<string, string>> {
  const file = join(resolve(paths.wechatMemoryDir), WECHAT_CONTACTS_FILE);
  try {
    const raw = JSON.parse(await readFile(file, "utf-8")) as {
      names?: Record<string, { name?: unknown }>;
    };
    const out: Record<string, string> = {};
    for (const [id, entry] of Object.entries(raw?.names ?? {})) {
      const name = String(entry?.name ?? "").trim();
      if (id && name) out[id] = name;
    }
    return out;
  } catch {
    return {};
  }
}

/** 会话作用域 → 展示名：私聊取对方昵称、群取群名；QQ 或没有映射时返回 null（前端回退到 id）。 */
function displayNameOf(scope: ConversationScope, names: Record<string, string>): string | null {
  if (scope.channel !== "wechat") return null;
  const id = scope.userId ?? scope.groupId;
  if (!id) return null;
  const name = names[id];
  return name && name !== id ? name : null;
}

export interface ConversationRoutes {
  list: Handler;
  detail: Handler;
}

/** 一个会话的完整快照（导出与详情共用；内容未脱敏，调用方负责 redact）。 */
export interface ConversationSnapshot {
  key: string;
  scope: ConversationScope;
  displayName: string | null;
  relation: RelationKind | null;
  relationTitle: string | null;
  personId: string | null;
  messages: ChatMessageView[];
  summary: string;
  segments: MemorySegmentView[];
  notebook: NotebookItemView[];
  updatedAt: string;
}

/** 读取一个会话的逐字 + 记忆；文件不存在返回 null（不抛 404，导出「全部」时跳过即可）。 */
export async function loadConversation(
  paths: ReadOnlyPaths,
  key: string,
  channel: ConversationChannel,
  relationsFile?: string,
): Promise<ConversationSnapshot | null> {
  const file = resolveChatFile(paths, key, channel);
  let text: string;
  try {
    text = await readFile(file, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const dir = memoryDirOf(paths, channel);
  const base = encodeKey(key);
  const segments = parseSegments(await readTextOrEmpty(join(dir, `${base}.segments.jsonl`)));
  const summary = (await readTextOrEmpty(join(dir, `${base}.summary.md`))).trim();
  const notebook = parseNotebook(await readTextOrEmpty(join(dir, `${base}.notebook.jsonl`)));
  const scope = parseKey(key);
  const contactNames = channel === "wechat" ? await readContactNames(paths) : {};
  const relations = relationsFile ? await readRelations(relationsFile) : { version: 2 as const, people: [] };
  const rel = relationFor(relationIndex(relations), key, scope);
  let updatedAt = "";
  try {
    updatedAt = (await stat(file)).mtime.toISOString();
  } catch {
    updatedAt = "";
  }
  return {
    key,
    scope,
    displayName: displayNameOf(scope, contactNames),
    relation: rel?.relation ?? null,
    relationTitle: rel?.title ?? null,
    personId: rel?.personId ?? null,
    messages: parseMessages(text),
    summary,
    segments,
    notebook,
    updatedAt,
  };
}

/** 目录里的会话 key（过滤 L1/L2/小本本，与列表口径一致）。 */
export async function listConversationKeys(
  paths: ReadOnlyPaths,
  channel: ConversationChannel,
): Promise<string[]> {
  const dir = memoryDirOf(paths, channel);
  let names: string[] = [];
  try {
    names = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return [];
  }
  const keys: string[] = [];
  for (const name of names) {
    if (!name.endsWith(".jsonl") || name.endsWith(".segments.jsonl") || name.endsWith(".notebook.jsonl")) {
      continue;
    }
    try {
      keys.push(decodeURIComponent(name.slice(0, -".jsonl".length)));
    } catch {
      /* 坏文件名跳过 */
    }
  }
  return keys;
}

/** 私聊会话才挂「关系」；群聊没有关系这一档。 */
function relationFor(
  index: Record<string, { personId: string; relation: RelationKind; title: string }>,
  key: string,
  scope: ConversationScope,
): { personId: string; relation: RelationKind; title: string } | null {
  if (!scope.userId || scope.groupId) return null;
  return index[key] ?? null;
}

export function conversationRoutes(paths: ReadOnlyPaths, relationsFile?: string): ConversationRoutes {
  const list: Handler = async (req, res) => {
    const channel = channelOf(req);
    const dir = memoryDirOf(paths, channel);
    let names: string[] = [];
    try {
      names = await readdir(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    const entries: {
      key: string;
      scope: ConversationScope;
      displayName: string | null;
      relation: RelationKind | null;
      relationTitle: string | null;
      personId: string | null;
      messages: number;
      summaryChars: number;
      segments: number;
      /** 小本本「事」的条数（0 = 没有）。 */
      notebook: number;
      updatedAt: string;
      size: number;
    }[] = [];
    const contactNames = channel === "wechat" ? await readContactNames(paths) : {};
    const relations = relationsFile ? await readRelations(relationsFile) : { version: 2 as const, people: [] };
    const relIndex = relationIndex(relations);
    for (const name of names) {
      // 逐字文件：`*.jsonl`；排除 L1 摘要（`*.segments.jsonl`）和小本本（`*.notebook.jsonl`）。
      // 小本本不是「会话」，是带日期/原话的记忆条目，单独在详情里按「事」呈现。
      if (
        !name.endsWith(".jsonl") ||
        name.endsWith(".segments.jsonl") ||
        name.endsWith(".notebook.jsonl")
      ) {
        continue;
      }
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
      const notebook = parseNotebook(await readTextOrEmpty(join(dir, `${name.slice(0, -".jsonl".length)}.notebook.jsonl`)));
      const scope = parseKey(key);
      const rel = relationFor(relIndex, key, scope);
      entries.push({
        key,
        scope,
        displayName: displayNameOf(scope, contactNames),
        relation: rel?.relation ?? null,
        relationTitle: rel?.title ?? null,
        personId: rel?.personId ?? null,
        messages: parseMessages(text).length,
        summaryChars: summary.trim().length,
        segments: segments.length,
        notebook: notebook.length,
        updatedAt: info.mtime.toISOString(),
        size: info.size,
      });
    }
    entries.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));

    sendJson(res, 200, {
      ok: true,
      at: new Date().toISOString(),
      channel,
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
    const channel = channelOf(req);
    const key = decodeURIComponent(match[1]!);
    const file = resolveChatFile(paths, key, channel);

    let text: string;
    try {
      text = await readFile(file, "utf-8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new HttpError(404, "会话不存在或已过期");
      throw error;
    }

    const dir = memoryDirOf(paths, channel);
    const base = encodeKey(key);
    const segments = parseSegments(await readTextOrEmpty(join(dir, `${base}.segments.jsonl`)));
    const summary = (await readTextOrEmpty(join(dir, `${base}.summary.md`))).trim();
    const notebook = parseNotebook(await readTextOrEmpty(join(dir, `${base}.notebook.jsonl`)));
    const scope = parseKey(key);
    const contactNames = channel === "wechat" ? await readContactNames(paths) : {};
    const relations = relationsFile ? await readRelations(relationsFile) : { version: 2 as const, people: [] };
    const rel = relationFor(relationIndex(relations), key, scope);

    sendJson(res, 200, {
      ok: true,
      at: new Date().toISOString(),
      channel,
      key,
      scope,
      displayName: displayNameOf(scope, contactNames),
      relation: rel?.relation ?? null,
      relationTitle: rel?.title ?? null,
      personId: rel?.personId ?? null,
      messages: parseMessages(text).map((m) => ({ ...m, content: redact(m.content) })),
      summary: redact(summary),
      segments: segments.map((s) => ({ ...s, text: redact(s.text) })),
      notebook: notebook.map((item) => ({
        ...item,
        text: redact(item.text),
        quote: redact(item.quote),
      })),
    });
  };

  return { list, detail };
}
