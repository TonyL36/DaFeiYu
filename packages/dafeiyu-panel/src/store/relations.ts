/**
 * 关系画像（「人」维度，不是「会话」维度）。
 *
 * 用户 2026-12-04 的追加要求：
 *   - 同一个人可能同时出现在 QQ 和微信（例：QQ 1919… 和微信里问社保的是同一位母亲），
 *     所以关系要能跨通道合并到一个「人」上；
 *   - 面板里要留修改空间：用户可以写自己的描述（title/note），AI 再润色一版（summary）；
 *   - 润色像人设提案：AI 只出提案，用户对比后采纳；每次采纳/回滚都留版本，可回退；
 *   - **关系画像绝不进入对话 / 提示词 / 聊天记录**（聊天通道不读这个文件，有静态守卫）。
 *
 * 硬约束：
 *   - 落盘 `data/panel/relations.json`，文件名固定，不接受路径参数；
 *   - 只接受私聊会话键；群聊不能挂关系；
 *   - 坏文件按空表读取；写盘原子。
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { HttpError } from "../errors.js";

export const RELATION_KINDS = [
  "family",
  "relative",
  "friend",
  "classmate",
  "junior",
  "colleague",
  "mentor",
  "client",
  "online",
  "ambiguous",
  "acquaintance",
  "business",
] as const;
export type RelationKind = (typeof RELATION_KINDS)[number];

export const RELATION_LABELS: Record<RelationKind, string> = {
  family: "家人",
  relative: "亲戚",
  friend: "朋友",
  classmate: "同学",
  junior: "学弟/学妹",
  colleague: "同事",
  mentor: "老师/长辈",
  client: "客户/业务",
  online: "网友",
  ambiguous: "说不清/待定",
  acquaintance: "半熟人",
  business: "办事对象",
};

export const TITLE_MAX = 40;
export const NOTE_MAX = 2_000;
export const SUMMARY_MAX = 4_000;
/** 关系补充标签：用来装「学妹」「喜欢」这类单一下拉放不下的细分。 */
export const TAGS_MAX = 8;
export const TAG_MAX = 16;
/** 每个人最多保留多少条历史快照（防止文件无限长）。 */
export const HISTORY_MAX = 30;

export interface RelationSnapshot {
  version: number;
  at: string;
  relation: RelationKind;
  title: string;
  note: string;
  summary: string;
  tags: string[];
  /** user=用户手改；ai-apply=采纳 AI 润色；rollback=回滚；migrate=旧数据迁移。 */
  source: "user" | "ai-apply" | "rollback" | "migrate" | "link" | "unlink";
}

export interface RelationPerson {
  /** 稳定 id（一个人跨通道只有一份）。 */
  id: string;
  relation: RelationKind;
  /** 显示名 / 称呼（用户可写，如「谨旸的母亲」）。 */
  title: string;
  /** 用户原始描述（可口语、可含糊，AI 会润色）。 */
  note: string;
  /** AI 润色后的画像（用户对比后采纳；采纳前不影响 note）。 */
  summary: string;
  /** 补充标签：学妹 / 喜欢 / 社团 …（可空；不参与聊天文本）。 */
  tags: string[];
  /** 归属这个人的私聊会话键（QQ / 微信可混合）。 */
  channels: string[];
  currentVersion: number;
  updatedAt: string;
  history: RelationSnapshot[];
}

export interface RelationsFile {
  version: 2;
  people: RelationPerson[];
}

/** 旧版 v1：`{ "10001:20001": { relation, updatedAt } }`。 */
type LegacyRelations = Record<string, { relation: RelationKind; updatedAt?: string }>;

export const RELATION_FILE_VERSION = 2;

const PRIVATE_KEY =
  /^(?:\d{1,20}:\d{1,20}|wechat:[A-Za-z0-9_@.\-]{1,64}:u[A-Za-z0-9_@.\-]{1,64})$/;

export function isRelationKind(value: unknown): value is RelationKind {
  return typeof value === "string" && (RELATION_KINDS as readonly string[]).includes(value);
}

export function normalizeRelationKind(value: unknown): RelationKind {
  if (!isRelationKind(value)) throw new HttpError(400, `关系只能是：${RELATION_KINDS.join(" / ")}`);
  return value;
}

export function normalizeRelationKey(value: unknown): string {
  if (typeof value !== "string" || !PRIVATE_KEY.test(value) || value.includes("@chatroom")) {
    throw new HttpError(400, "只能给私聊会话设置关系（QQ 键 self:user；微信键 wechat:self:u对方）");
  }
  return value;
}

const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

function normalizeText(value: unknown, max: number, label: string): string {
  if (value === undefined) return "";
  if (typeof value !== "string") throw new HttpError(400, `${label} 必须是字符串`);
  return value.replace(CONTROL_CHARS, "").trim().slice(0, max);
}

function newPersonId(): string {
  return `p_${randomBytes(6).toString("hex")}`;
}

/** 旧数据迁移用：按会话键生成稳定的 person id，避免每次读都换 id。 */
function legacyPersonId(key: string): string {
  return `p_${createHash("sha1").update(key).digest("hex").slice(0, 12)}`;
}

function normalizeTags(value: unknown): string[] {
  if (value === undefined) return [];
  const list = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[,，、\s]+/)
      : null;
  if (!list) throw new HttpError(400, "tags 必须是字符串数组");
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== "string") continue;
    const tag = item.replace(CONTROL_CHARS, "").trim().slice(0, TAG_MAX);
    if (tag && !out.includes(tag)) out.push(tag);
    if (out.length >= TAGS_MAX) break;
  }
  return out;
}

function snapshotOf(person: RelationPerson, version: number, source: RelationSnapshot["source"]): RelationSnapshot {
  return {
    version,
    at: new Date().toISOString(),
    relation: person.relation,
    title: person.title,
    note: person.note,
    summary: person.summary,
    tags: [...person.tags],
    source,
  };
}

function normalizePerson(value: unknown, index: number): RelationPerson | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const id = typeof raw.id === "string" && /^p_[a-z0-9]{6,32}$/.test(raw.id) ? raw.id : `p_bad${index}x`;
  if (!isRelationKind(raw.relation)) return null;
  const channels = Array.isArray(raw.channels)
    ? [...new Set(raw.channels.filter((key): key is string => typeof key === "string" && PRIVATE_KEY.test(key) && !key.includes("@chatroom")))]
    : [];
  if (!channels.length) return null;
  try {
    const title = normalizeText(raw.title, TITLE_MAX, "title");
    const note = normalizeText(raw.note, NOTE_MAX, "note");
    const summary = normalizeText(raw.summary, SUMMARY_MAX, "summary");
    const tags = normalizeTags(raw.tags);
    const historyRaw = Array.isArray(raw.history) ? raw.history : [];
    const history: RelationSnapshot[] = [];
    for (const item of historyRaw.slice(-HISTORY_MAX)) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const c = item as Record<string, unknown>;
      if (!isRelationKind(c.relation)) continue;
      history.push({
        version: Number(c.version) || 0,
        at: typeof c.at === "string" ? c.at : "",
        relation: c.relation,
        title: normalizeText(c.title, TITLE_MAX, "title"),
        note: normalizeText(c.note, NOTE_MAX, "note"),
        summary: normalizeText(c.summary, SUMMARY_MAX, "summary"),
        tags: normalizeTags(c.tags),
        source: typeof c.source === "string" ? (c.source as RelationSnapshot["source"]) : "user",
      });
    }
    const currentVersion = Number(raw.currentVersion) || Math.max(1, history.at(-1)?.version ?? 1);
    const person: RelationPerson = {
      id,
      relation: raw.relation,
      title,
      note,
      summary,
      tags,
      channels,
      currentVersion,
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
      history,
    };
    if (!history.length) person.history = [snapshotOf(person, person.currentVersion, "migrate")];
    return person;
  } catch {
    return null;
  }
}

function migrateLegacy(legacy: LegacyRelations): RelationsFile {
  const people: RelationPerson[] = [];
  for (const [key, value] of Object.entries(legacy)) {
    if (!PRIVATE_KEY.test(key) || key.includes("@chatroom") || !isRelationKind(value?.relation)) continue;
    const person: RelationPerson = {
      id: legacyPersonId(key),
      relation: value.relation,
      title: "",
      note: "",
      summary: "",
      tags: [],
      channels: [key],
      currentVersion: 1,
      updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : "",
      history: [],
    };
    person.history = [snapshotOf(person, 1, "migrate")];
    people.push(person);
  }
  return { version: 2, people };
}

export async function readRelations(file: string): Promise<RelationsFile> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 2, people: [] };
    throw error;
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { version: 2, people: [] };
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return { version: 2, people: [] };

  const obj = data as Record<string, unknown>;
  if (Array.isArray(obj.people)) {
    const people: RelationPerson[] = [];
    for (const [index, item] of obj.people.entries()) {
      const person = normalizePerson(item, index);
      if (person) people.push(person);
    }
    // 同一个会话键不允许挂在两个人上：后来的优先。
    const seen = new Set<string>();
    for (const person of people) {
      person.channels = person.channels.filter((key) => (seen.has(key) ? false : (seen.add(key), true)));
    }
    return { version: 2, people: people.filter((person) => person.channels.length > 0) };
  }
  return migrateLegacy(obj as LegacyRelations);
}

export async function writeRelations(file: string, data: RelationsFile): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  await rename(tmp, file);
}

export function personOfKey(data: RelationsFile, key: string): RelationPerson | undefined {
  return data.people.find((person) => person.channels.includes(key));
}

/** 会话键 → 关系（给会话列表/详情合并展示用）。 */
export function relationIndex(data: RelationsFile): Record<string, { personId: string; relation: RelationKind; title: string }> {
  const out: Record<string, { personId: string; relation: RelationKind; title: string }> = {};
  for (const person of data.people) {
    for (const key of person.channels) {
      out[key] = { personId: person.id, relation: person.relation, title: person.title };
    }
  }
  return out;
}

export interface SavePersonInput {
  personId?: string | null;
  channel?: string;
  relation: RelationKind;
  title?: string;
  note?: string;
  tags?: string[];
  /** 用户手改时的乐观锁：必须等于当前版本。 */
  baseVersion?: number;
}

/** 新建 / 修改一个人的画像（用户手改，source=user）。 */
export async function savePerson(file: string, input: SavePersonInput): Promise<RelationPerson> {
  const data = await readRelations(file);
  const relation = normalizeRelationKind(input.relation);
  const title = normalizeText(input.title, TITLE_MAX, "title");
  const note = normalizeText(input.note, NOTE_MAX, "note");
  const tags = normalizeTags(input.tags);

  let person: RelationPerson | undefined;
  if (input.personId) {
    person = data.people.find((item) => item.id === input.personId);
    if (!person) throw new HttpError(404, `没有这个画像：${input.personId}`);
    if (input.baseVersion !== undefined && input.baseVersion !== person.currentVersion) {
      throw new HttpError(409, `画像已在别处改动（当前 v${person.currentVersion}），请刷新后再改`);
    }
    person.relation = relation;
    person.title = title;
    person.note = note;
    person.tags = tags;
    person.currentVersion += 1;
    person.updatedAt = new Date().toISOString();
    person.history.push(snapshotOf(person, person.currentVersion, "user"));
  } else {
    if (!input.channel) throw new HttpError(400, "新建画像要提供 channel（会话键）");
    const channel = normalizeRelationKey(input.channel);
    const existing = personOfKey(data, channel);
    if (existing) throw new HttpError(409, "这个会话已经挂在一个人上了，请直接编辑那个人");
    person = {
      id: newPersonId(),
      relation,
      title,
      note,
      summary: "",
      tags,
      channels: [channel],
      currentVersion: 1,
      updatedAt: new Date().toISOString(),
      history: [],
    };
    person.history.push(snapshotOf(person, 1, "user"));
    data.people.push(person);
  }

  person.history = person.history.slice(-HISTORY_MAX);
  await writeRelations(file, data);
  return person;
}

/** 采纳 AI 润色（source=ai-apply）。 */
export async function applyProposal(
  file: string,
  input: { personId: string; baseVersion: number; title: string; summary: string },
): Promise<RelationPerson> {
  const data = await readRelations(file);
  const person = data.people.find((item) => item.id === input.personId);
  if (!person) throw new HttpError(404, `没有这个画像：${input.personId}`);
  if (input.baseVersion !== person.currentVersion) {
    throw new HttpError(409, `画像已在别处改动（当前 v${person.currentVersion}），请刷新后再采纳`);
  }
  person.title = normalizeText(input.title, TITLE_MAX, "title");
  person.summary = normalizeText(input.summary, SUMMARY_MAX, "summary");
  person.currentVersion += 1;
  person.updatedAt = new Date().toISOString();
  person.history.push(snapshotOf(person, person.currentVersion, "ai-apply"));
  person.history = person.history.slice(-HISTORY_MAX);
  await writeRelations(file, data);
  return person;
}

/** 回滚到某个历史版本；回滚本身也写成一个新版本。 */
export async function rollbackPerson(file: string, input: { personId: string; version: number }): Promise<RelationPerson> {
  const data = await readRelations(file);
  const person = data.people.find((item) => item.id === input.personId);
  if (!person) throw new HttpError(404, `没有这个画像：${input.personId}`);
  const snapshot = person.history.find((item) => item.version === input.version);
  if (!snapshot) throw new HttpError(404, `没有 v${input.version} 这个版本`);
  person.relation = snapshot.relation;
  person.title = snapshot.title;
  person.note = snapshot.note;
  person.summary = snapshot.summary;
  person.tags = [...snapshot.tags];
  person.currentVersion += 1;
  person.updatedAt = new Date().toISOString();
  person.history.push(snapshotOf(person, person.currentVersion, "rollback"));
  person.history = person.history.slice(-HISTORY_MAX);
  await writeRelations(file, data);
  return person;
}

/** 把某个会话挂到已有画像上（用于「这个人已经在另一个通道有画像」）。 */
export async function attachChannel(file: string, input: { personId: string; channel: string }): Promise<RelationPerson> {
  const channel = normalizeRelationKey(input.channel);
  const data = await readRelations(file);
  const person = data.people.find((item) => item.id === input.personId);
  if (!person) throw new HttpError(404, `没有这个画像：${input.personId}`);
  if (personOfKey(data, channel)) throw new HttpError(409, "这个会话已经挂在一个人上了");
  person.channels.push(channel);
  person.updatedAt = new Date().toISOString();
  person.history.push(snapshotOf(person, person.currentVersion, "link"));
  person.history = person.history.slice(-HISTORY_MAX);
  await writeRelations(file, data);
  return person;
}

/** 把 from 这个人合并进 to（同一个人跨 QQ / 微信）。 */
export async function linkPersons(
  file: string,
  input: { fromPersonId: string; toPersonId: string },
): Promise<RelationPerson> {
  if (input.fromPersonId === input.toPersonId) throw new HttpError(400, "不能合并到自己");
  const data = await readRelations(file);
  const from = data.people.find((item) => item.id === input.fromPersonId);
  const to = data.people.find((item) => item.id === input.toPersonId);
  if (!from || !to) throw new HttpError(404, "要合并的画像不存在");
  to.channels = [...new Set([...to.channels, ...from.channels])];
  to.updatedAt = new Date().toISOString();
  to.history.push(snapshotOf(to, to.currentVersion, "link"));
  to.history = to.history.slice(-HISTORY_MAX);
  data.people = data.people.filter((item) => item.id !== from.id);
  await writeRelations(file, data);
  return to;
}

/** 把某个会话从一个人身上拆出去（新画像沿用关系类型，描述清空）。 */
export async function unlinkChannel(file: string, input: { personId: string; channel: string }): Promise<RelationPerson> {
  const channel = normalizeRelationKey(input.channel);
  const data = await readRelations(file);
  const person = data.people.find((item) => item.id === input.personId);
  if (!person) throw new HttpError(404, `没有这个画像：${input.personId}`);
  if (!person.channels.includes(channel)) throw new HttpError(400, "这个会话不在这份画像里");
  if (person.channels.length <= 1) throw new HttpError(400, "画像只剩一个会话，拆出去就没有会话了");
  person.channels = person.channels.filter((item) => item !== channel);
  person.updatedAt = new Date().toISOString();
  person.history.push(snapshotOf(person, person.currentVersion, "unlink"));

  const fresh: RelationPerson = {
    id: newPersonId(),
    relation: person.relation,
    title: "",
    note: "",
    summary: "",
    tags: [],
    channels: [channel],
    currentVersion: 1,
    updatedAt: new Date().toISOString(),
    history: [],
  };
  fresh.history = [snapshotOf(fresh, 1, "unlink")];
  data.people.push(fresh);
  await writeRelations(file, data);
  return fresh;
}
