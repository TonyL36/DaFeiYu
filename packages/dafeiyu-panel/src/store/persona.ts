/**
 * 人设真源与版本控制（设计 §5）。
 *
 * 硬约束（对应设计 §5.3 的 P1–P6）：
 *   - P1：改动只能以结构化 diff（`{op, section, before, after}`）表达，见 `normalizeOps`；
 *   - P2：`IMMUTABLE` 段落（「边界」这类硬约束）永远不可改，见 `isImmutableSection`；
 *   - P3：apply 前校验段落数 + immutable 段哈希，文件被人工改过就 409，见 `applyPersona`；
 *   - P4：每次 apply / rollback 都留版本快照，可回滚，见 `snapshot` / `rollbackPersona`；
 *   - P5：AI 永不直接写文件——提案走 `routes/persona.ts`，本文件只在 apply/rollback 里落盘；
 *   - P6：apply / rollback 在 `server.ts` 里挂了 sudo 闸。
 *
 * 真源只有一份：`config/persona/dafeiyu.persona.md`。B 站值班插件里那份 `personaPrompt`
 * 是**副本**，本文件只负责如实报告它是否落后（不自动同步，避免两处互相覆盖）。
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { PanelConfig } from "../config.js";
import { HttpError } from "../errors.js";

/** 单段正文上限（够写一大段规则，又不至于把请求体撑爆）。 */
export const PERSONA_BODY_MAX = 8_000;
/** 段落标题上限。 */
export const PERSONA_TITLE_MAX = 60;
/** 一次 apply 最多几处改动。 */
export const PERSONA_OPS_MAX = 20;

/**
 * immutable 段的识别规则。
 * 「边界（硬约束，不随人设改变）」在标题里已经把「不随人设改变」写死了，这里按标题匹配。
 */
const IMMUTABLE_PATTERNS = [/硬约束/, /边界/];

export function isImmutableSection(title: string): boolean {
  return IMMUTABLE_PATTERNS.some((pattern) => pattern.test(title));
}

export interface PersonaSection {
  title: string;
  body: string;
}

export interface ParsedPersona {
  /** 第一个 `## ` 之前的全部内容（含 `# 标题`），渲染时保持原样。 */
  preamble: string;
  sections: PersonaSection[];
}

/** 段落指纹：标题 + 正文。immutable 段的这个值进版本清单，用来查人工改动。 */
export function sectionHash(section: PersonaSection): string {
  return createHash("sha256").update(`${section.title}\n${section.body}`).digest("hex");
}

function textHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

const HEADING = /^##\s+(.*)$/;

/** 把整篇人设切成「前言 + 段落列表」。没有 `## ` 段落时退化为整篇前言。 */
export function parsePersona(text: string): ParsedPersona {
  const lines = text.split("\n");
  const heads: number[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (HEADING.test(lines[i] ?? "")) heads.push(i);
  }
  if (heads.length === 0) return { preamble: text.replace(/\s+$/, ""), sections: [] };

  const preamble = lines.slice(0, heads[0]).join("\n").replace(/\s+$/, "");
  const sections: PersonaSection[] = [];
  for (let i = 0; i < heads.length; i += 1) {
    const at = heads[i]!;
    const end = i + 1 < heads.length ? heads[i + 1]! : lines.length;
    const title = HEADING.exec(lines[at] ?? "")?.[1]?.trim() ?? "";
    const body = lines
      .slice(at + 1, end)
      .join("\n")
      .replace(/^\n+/, "")
      .replace(/\s+$/, "");
    sections.push({ title, body });
  }
  return { preamble, sections };
}

/** parsePersona 的逆运算；对未改动的原文精确往返（单测锁住）。 */
export function renderPersona(preamble: string, sections: PersonaSection[]): string {
  const head = preamble.replace(/\s+$/, "");
  const body = sections.map((section) => `## ${section.title}\n\n${section.body}`).join("\n\n");
  if (!head) return body ? `${body}\n` : "";
  if (!body) return `${head}\n`;
  return `${head}\n\n${body}\n`;
}

export type PersonaOp =
  | { op: "replace"; section: string; before: string; after: string }
  | { op: "add"; section: string; after: string }
  | { op: "remove"; section: string; before: string };

const OP_KEYS: Record<PersonaOp["op"], readonly string[]> = {
  replace: ["op", "section", "before", "after"],
  add: ["op", "section", "after"],
  remove: ["op", "section", "before"],
};

function requireText(name: string, value: unknown, max: number, index: number): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new HttpError(400, `第 ${index} 条 diff 的 ${name} 必须是非空字符串`);
  }
  if (value.length > max) throw new HttpError(400, `第 ${index} 条 diff 的 ${name} 超过 ${max} 字`);
  return value;
}

/**
 * 严格校验模型给出的 diff（P1）：op 白名单、逐条字段白名单、长度上限。
 * 任何自由文本形态（整篇重写、解释性回答）都会在这里被挡下。
 */
export function normalizeOps(input: unknown): PersonaOp[] {
  if (!Array.isArray(input) || input.length === 0) throw new HttpError(400, "diff 必须是非空数组");
  if (input.length > PERSONA_OPS_MAX) throw new HttpError(400, `一次最多改 ${PERSONA_OPS_MAX} 处`);

  return input.map((raw, i) => {
    const index = i + 1;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new HttpError(400, `第 ${index} 条 diff 不是对象`);
    }
    const item = raw as Record<string, unknown>;
    const op = String(item.op ?? "");
    const allowed = OP_KEYS[op as PersonaOp["op"]];
    if (!allowed) throw new HttpError(400, `第 ${index} 条 diff 的 op 只能是 replace / add / remove`);
    const extra = Object.keys(item).filter((key) => !allowed.includes(key));
    if (extra.length) throw new HttpError(400, `第 ${index} 条 diff 出现多余字段：${extra.join(" / ")}`);

    const section = requireText("section", item.section, PERSONA_TITLE_MAX, index);
    if (op === "add") return { op, section, after: requireText("after", item.after, PERSONA_BODY_MAX, index) };
    if (op === "remove") return { op, section, before: requireText("before", item.before, PERSONA_BODY_MAX, index) };
    return {
      op: "replace",
      section,
      before: requireText("before", item.before, PERSONA_BODY_MAX, index),
      after: requireText("after", item.after, PERSONA_BODY_MAX, index),
    };
  });
}

/**
 * 校验 diff 能不能落到这份人设上（P2 + P3 的段落一致性部分）：
 *   - 触碰 immutable 段 → 400（拒绝并给出理由）；
 *   - `before` 与当前正文不一致 → 409（文件在提案之后被动过）。
 */
export function validateOps(ops: PersonaOp[], sections: PersonaSection[]): void {
  const byTitle = new Map(sections.map((section) => [section.title, section]));
  for (const op of ops) {
    if (isImmutableSection(op.section)) {
      throw new HttpError(400, `「${op.section}」是不可变段落（硬约束），人设提案不能改动它`);
    }
    if (op.op === "add") {
      if (byTitle.has(op.section)) throw new HttpError(409, `段落「${op.section}」已存在，不能 add`);
      continue;
    }
    const current = byTitle.get(op.section);
    if (!current) throw new HttpError(409, `找不到段落「${op.section}」（标题被改过？）`);
    if (current.body !== op.before) {
      throw new HttpError(409, `段落「${op.section}」的当前正文与提案里的 before 不一致（文件被改过），请重新提提案`);
    }
  }
}

/** 依次套用 diff；调用前必须已过 `validateOps`。 */
export function applyOps(sections: PersonaSection[], ops: PersonaOp[]): PersonaSection[] {
  const out = sections.map((section) => ({ ...section }));
  for (const op of ops) {
    if (op.op === "add") {
      out.push({ title: op.section, body: op.after });
      continue;
    }
    const index = out.findIndex((section) => section.title === op.section);
    if (op.op === "replace") out[index] = { title: op.section, body: op.after };
    else out.splice(index, 1);
  }
  return out;
}

export interface PersonaManifest {
  /** 段落数。 */
  sections: number;
  /** immutable 标题 → 指纹。 */
  immutable: Record<string, string>;
  /** 整篇指纹。 */
  hash: string;
}

export function manifestOf(text: string): PersonaManifest {
  const { sections } = parsePersona(text);
  const immutable: Record<string, string> = {};
  for (const section of sections) {
    if (isImmutableSection(section.title)) immutable[section.title] = sectionHash(section);
  }
  return { sections: sections.length, immutable, hash: textHash(text) };
}

export interface PersonaVersion extends PersonaManifest {
  version: number;
  at: string;
  note: string;
  /** 快照文件名（history 目录内）。 */
  file: string;
}

export interface PersonaHistory {
  /** 当前版本号；0 表示还没建立基线。 */
  current: number;
  versions: PersonaVersion[];
}

export function personaPaths(config: PanelConfig): { file: string; historyDir: string; indexFile: string } {
  const dir = resolve(config.repoRoot, "config", "persona");
  const historyDir = join(dir, "history");
  return { file: join(dir, "dafeiyu.persona.md"), historyDir, indexFile: join(historyDir, "index.json") };
}

/** B 站值班副本（`.dsh/bili-duty/config.json` 的 `personaPrompt`）的对照结果。 */
export function biliCopyPath(config: PanelConfig): string {
  return resolve(config.repoRoot, ".dsh", "bili-duty", "config.json");
}

async function writeAtomic(file: string, content: string): Promise<void> {
  await mkdir(resolve(file, ".."), { recursive: true });
  const tmp = `${file}.tmp`;
  await writeFile(tmp, content, "utf8");
  await rename(tmp, file);
}

/** 读人设真源；文件不存在返回空串（如实上报 `exists:false`，不伪造成有内容）。 */
export async function readPersonaText(config: PanelConfig): Promise<string> {
  try {
    return await readFile(personaPaths(config).file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

/** 读版本索引；索引损坏时如实抛错（不静默丢弃回滚能力）。 */
export async function readHistory(config: PanelConfig): Promise<PersonaHistory> {
  const { indexFile } = personaPaths(config);
  let raw: string;
  try {
    raw = await readFile(indexFile, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { current: 0, versions: [] };
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(500, `人设版本索引损坏：${indexFile}`);
  }
  const data = parsed as Partial<PersonaHistory> | null;
  if (!data || typeof data !== "object" || !Array.isArray(data.versions)) {
    throw new HttpError(500, `人设版本索引形状不对：${indexFile}`);
  }
  return { current: Number(data.current) || 0, versions: data.versions as PersonaVersion[] };
}

/** 把一段人设固化成版本快照，返回该版本的清单。 */
async function snapshot(
  config: PanelConfig,
  version: number,
  text: string,
  note: string,
): Promise<PersonaVersion> {
  const { historyDir } = personaPaths(config);
  const file = `v${String(version).padStart(4, "0")}.md`;
  await mkdir(historyDir, { recursive: true });
  await writeFile(join(historyDir, file), text, "utf8");
  return { version, at: new Date().toISOString(), note, file, ...manifestOf(text) };
}

/** 首次触碰版本时，把当前文件固化成 v1 基线（只写 history/，不碰人设文件本身）。 */
export async function ensureBaseline(config: PanelConfig, text: string): Promise<PersonaHistory> {
  const history = await readHistory(config);
  if (history.current > 0) return history;
  const baseline = await snapshot(config, 1, text, "baseline（首次建立版本）");
  const next: PersonaHistory = { current: 1, versions: [baseline] };
  await writeAtomic(personaPaths(config).indexFile, JSON.stringify(next, null, 2) + "\n");
  return next;
}

export interface PersonaChangeResult {
  version: number;
  previous: number;
  text: string;
  history: PersonaHistory;
}

/**
 * 应用一份 diff（P3/P4/P5）。
 * `baseVersion` 必须等于当前版本，否则 409——避免「在旧提案上叠加」。
 */
export async function applyPersona(
  config: PanelConfig,
  input: { baseVersion: number; ops: PersonaOp[] },
): Promise<PersonaChangeResult> {
  const text = await readPersonaText(config);
  let history = await readHistory(config);
  if (history.current === 0) history = await ensureBaseline(config, text);

  if (input.baseVersion !== history.current) {
    throw new HttpError(409, `人设已在别处改动（当前 v${history.current}），请刷新后重新提提案`);
  }

  // P3：段落数与 immutable 段指纹都得跟上一版对得上，说明文件没被人工改过。
  const base = history.versions.find((item) => item.version === history.current);
  const current = manifestOf(text);
  if (base) {
    if (base.sections !== current.sections) {
      throw new HttpError(409, `人设段落数已被改动（记录 ${base.sections} → 现在 ${current.sections}），请先人工确认`);
    }
    const tampered = Object.keys(base.immutable).filter((title) => base.immutable[title] !== current.immutable[title]);
    if (tampered.length) throw new HttpError(409, `不可变段落被改动过：${tampered.join(" / ")}`);
  }

  const parsed = parsePersona(text);
  validateOps(input.ops, parsed.sections);
  const nextText = renderPersona(parsed.preamble, applyOps(parsed.sections, input.ops));

  await writeAtomic(personaPaths(config).file, nextText);
  const version = history.current + 1;
  const meta = await snapshot(config, version, nextText, `apply ${input.ops.length} 处改动`);
  const next: PersonaHistory = { current: version, versions: [...history.versions, meta] };
  await writeAtomic(personaPaths(config).indexFile, JSON.stringify(next, null, 2) + "\n");
  return { version, previous: version - 1, text: nextText, history: next };
}

/** 回滚到某个历史版本（P4）。回滚本身也产生一个新版本，历史只增不改。 */
export async function rollbackPersona(config: PanelConfig, toVersion: number): Promise<PersonaChangeResult> {
  const text = await readPersonaText(config);
  let history = await readHistory(config);
  if (history.current === 0) history = await ensureBaseline(config, text);

  const target = history.versions.find((item) => item.version === toVersion);
  if (!target) throw new HttpError(404, `没有 v${toVersion} 这个版本`);

  const { historyDir } = personaPaths(config);
  let restored: string;
  try {
    restored = await readFile(join(historyDir, target.file), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new HttpError(409, `v${toVersion} 的快照文件不在（${target.file}），无法回滚`);
    }
    throw error;
  }

  await writeAtomic(personaPaths(config).file, restored);
  const version = history.current + 1;
  const meta = await snapshot(config, version, restored, `rollback 到 v${toVersion}`);
  const next: PersonaHistory = { current: version, versions: [...history.versions, meta] };
  await writeAtomic(personaPaths(config).indexFile, JSON.stringify(next, null, 2) + "\n");
  return { version, previous: version - 1, text: restored, history: next };
}

export interface BiliCopyStatus {
  path: string;
  /** 副本里有没有 personaPrompt。 */
  exists: boolean;
  /** 副本内容与真源是否逐字一致。 */
  upToDate: boolean;
}

/** 只读对照 B 站值班副本，不自动同步（R-5：定义真源 + 提示漂移）。 */
export async function readBiliCopy(config: PanelConfig, personaText: string): Promise<BiliCopyStatus> {
  const path = biliCopyPath(config);
  try {
    const data = JSON.parse(await readFile(path, "utf8")) as { personaPrompt?: unknown };
    const prompt = data.personaPrompt;
    if (typeof prompt !== "string" || !prompt.trim()) return { path, exists: false, upToDate: false };
    return { path, exists: true, upToDate: textHash(prompt) === textHash(personaText) };
  } catch {
    // 文件缺失 / 不是 JSON / 没有该字段，统一按「副本不存在」如实上报。
    return { path, exists: false, upToDate: false };
  }
}
