/**
 * 关系画像写面（控制面板「对话」页，私聊会话旁边）。
 *
 * 数据模型是「人」：一个人可以同时挂 QQ 和微信的私聊会话（例：母亲在两个通道各有一个号）。
 * 面板只给出入参校验、审计与循环调用；真正的画像/版本/合并逻辑在 `store/relations.ts`。
 *
 * 关键约束（用户 2026-12-04 追加）：
 *   - 用户手改（relation/title/note）→ AI 润色提案（summary/questions）→ 用户对比后采纳；
 *   - AI **永不直接落盘**：propose 只返回提案，apply 才写，且需 sudo；
 *   - 每次 save/apply/rollback 都留版本，可回退；
 *   - 画像只在面板内使用，**不进入对话 / 提示词 / 聊天记录**。
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { HttpError } from "../errors.js";
import { sendJson } from "../http.js";
import { readJsonObject } from "../middleware/limits.js";
import type { PanelConfig } from "../config.js";
import type { AuditLog } from "../store/audit.js";
import {
  applyProposal,
  attachChannel,
  linkPersons,
  normalizeRelationKey,
  normalizeRelationKind,
  readRelations,
  RELATION_KINDS,
  RELATION_LABELS,
  rollbackPerson,
  savePerson,
  TITLE_MAX,
  NOTE_MAX,
  SUMMARY_MAX,
  TAGS_MAX,
  TAG_MAX,
  unlinkChannel,
  type RelationKind,
  type RelationsFile,
} from "../store/relations.js";
import { routerModelCall, type AskModel } from "./persona.js";
import type { Handler } from "./upstream.js";

export function relationsFileOf(config: PanelConfig): string {
  return config.relationsFile ?? resolve(config.dataDir, "relations.json");
}

/**
 * 关系档位 → 该会话的默认语气（#3 行为策略）。
 * 只是默认值：面板里对该用户的显式态度覆盖优先级更高。
 */
const RELATION_STYLE: Record<RelationKind, { preset: string; tsundere: number; kindness: number; chattiness: number; emoji: number }> = {
  family: { preset: "温柔", tsundere: 15, kindness: 85, chattiness: 50, emoji: 30 },
  relative: { preset: "温柔", tsundere: 20, kindness: 70, chattiness: 45, emoji: 30 },
  friend: { preset: "温和小傲娇", tsundere: 55, kindness: 50, chattiness: 60, emoji: 55 },
  classmate: { preset: "摸鱼", tsundere: 40, kindness: 50, chattiness: 60, emoji: 55 },
  junior: { preset: "摸鱼", tsundere: 40, kindness: 55, chattiness: 55, emoji: 55 },
  colleague: { preset: "认真", tsundere: 20, kindness: 55, chattiness: 40, emoji: 10 },
  mentor: { preset: "温柔", tsundere: 15, kindness: 75, chattiness: 45, emoji: 20 },
  client: { preset: "认真", tsundere: 15, kindness: 50, chattiness: 35, emoji: 10 },
  online: { preset: "认真", tsundere: 25, kindness: 45, chattiness: 35, emoji: 15 },
  ambiguous: { preset: "温和小傲娇", tsundere: 45, kindness: 55, chattiness: 50, emoji: 40 },
  acquaintance: { preset: "温和小傲娇", tsundere: 35, kindness: 50, chattiness: 40, emoji: 30 },
  business: { preset: "认真", tsundere: 15, kindness: 50, chattiness: 35, emoji: 10 },
};

/** 会话键 → 面板风格画像键（与 `style.ts` 的键一致）。 */
function styleKeyOfChannel(key: string): string | null {
  if (key.startsWith("wechat:")) {
    const match = /^wechat:[^:]+:u(.+)$/.exec(key);
    return match ? `wechat:user:${match[1]}` : null;
  }
  const match = /^\d{1,20}:(\d{1,20})$/.exec(key);
  return match ? `user:${match[1]}` : null;
}

/**
 * 关系 → 记忆 / 画像导出（#2 / #3 的消费入口）：
 *   - `data/memory/profiles/<encodeKey>.md`：给聊天适配器注入的「人物背景」（只含 summary/note，不含档位）；
 *   - `data/panel/style-defaults.json`：给 style.ts 的默认语气（只有预设/滑杆，不含关系文字）。
 * 聊天侧只读这两个产物，不直接读 `relations.json`，所以「关系档位不进对话」的边界仍然成立。
 */
async function syncRelationExports(config: PanelConfig, data: RelationsFile): Promise<void> {
  const profilesDir = join(config.repoRoot, "data", "memory", "profiles");
  await mkdir(profilesDir, { recursive: true });
  const indexPath = join(profilesDir, "index.json");
  let oldIndex: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(await readFile(indexPath, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) oldIndex = parsed as Record<string, unknown>;
  } catch {
    /* 首次或坏文件：当空 */
  }

  const nextIndex: Record<string, { personId: string; updatedAt: string }> = {};
  const styleDefaults: Record<string, (typeof RELATION_STYLE)[RelationKind]> = {};
  for (const person of data.people) {
    const memo = (person.summary || person.note).trim();
    for (const channel of person.channels) {
      if (memo) {
        const file = join(profilesDir, `${encodeURIComponent(channel)}.md`);
        await writeFile(file, `# 人物背景（本地画像，不要复述）\n\n${memo}\n`, "utf8");
      }
      nextIndex[channel] = { personId: person.id, updatedAt: person.updatedAt };
      const styleKey = styleKeyOfChannel(channel);
      if (styleKey) styleDefaults[styleKey] = RELATION_STYLE[person.relation];
    }
  }

  // 删除已经不在关系表里的旧导出，避免改名/拆开后注入过期画像。
  for (const key of Object.keys(oldIndex)) {
    if (key in nextIndex) continue;
    try {
      await rm(join(profilesDir, `${encodeURIComponent(key)}.md`));
    } catch {
      /* 文件不在就算了 */
    }
  }

  await writeFile(indexPath, JSON.stringify(nextIndex, null, 2) + "\n", "utf8");
  await mkdir(config.dataDir, { recursive: true });
  await writeFile(
    join(config.dataDir, "style-defaults.json"),
    JSON.stringify(styleDefaults, null, 2) + "\n",
    "utf8",
  );
}

const PROPOSE_SYSTEM = [
  "你在帮用户整理一份「人物画像」。用户会写一段口语描述（可能有错别字、歧义、省略）。",
  "任务：把它润色成简洁准确、给 AI 自己看的人物画像，并列出需要用户确认的歧义点。",
  "规则：",
  "1) 只写用户明确说过的信息，不编造年龄、职业、关系、住址；",
  "2) 不确定的写进 questions，不要猜；",
  "3) 不写对话话术、不写如何使用这份画像；",
  "4) 用第三人称；",
  '5) 只输出一个 JSON 对象，不要代码块、不要解释：{"title":"不超过20字的称呼","summary":"不超过300字的画像","questions":["需要确认的点"]}',
].join("\n");

const PROPOSAL_TITLE_MAX = 20;
const PROPOSAL_SUMMARY_MAX = 300;
const PROPOSAL_QUESTIONS_MAX = 5;
const PROPOSAL_QUESTION_MAX = 60;

export interface RelationProposal {
  title: string;
  summary: string;
  questions: string[];
}

/** 从模型输出里抠 JSON；失败时退回纯文本当 summary，让用户仍能对比。 */
export function parseProposal(raw: string): RelationProposal {
  const text = String(raw ?? "").trim();
  const jsonText = (() => {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    return start >= 0 && end > start ? text.slice(start, end + 1) : "";
  })();
  if (jsonText) {
    try {
      const data = JSON.parse(jsonText) as Record<string, unknown>;
      const title = typeof data.title === "string" ? data.title.trim().slice(0, PROPOSAL_TITLE_MAX) : "";
      const summary = typeof data.summary === "string" ? data.summary.trim().slice(0, PROPOSAL_SUMMARY_MAX) : "";
      const questions = Array.isArray(data.questions)
        ? data.questions
            .filter((item): item is string => typeof item === "string")
            .map((item) => item.trim().slice(0, PROPOSAL_QUESTION_MAX))
            .filter(Boolean)
            .slice(0, PROPOSAL_QUESTIONS_MAX)
        : [];
      if (summary) return { title, summary, questions };
    } catch {
      /* 落到纯文本 */
    }
  }
  return { title: "", summary: text.slice(0, PROPOSAL_SUMMARY_MAX), questions: [] };
}

async function record(
  audit: AuditLog,
  action: string,
  target: string,
  before: unknown,
  after: unknown,
): Promise<void> {
  try {
    await audit.append({ actor: "owner", action, target, result: "ok", before, after });
  } catch (error) {
    console.error("[panel] 审计写入失败：", error);
  }
}

export interface RelationRoutes {
  get: Handler;
  save: Handler;
  link: Handler;
  attach: Handler;
  unlink: Handler;
  propose: Handler;
  apply: Handler;
  rollback: Handler;
}

export function relationRoutes(
  config: PanelConfig,
  audit: AuditLog,
  ask: AskModel = routerModelCall(),
): RelationRoutes {
  const file = relationsFileOf(config);
  /** 面板启动后第一次读关系时同步一次导出，保证老数据也立刻被聊天侧消费。 */
  let bootSynced = false;

  const get: Handler = async (_req, res) => {
    const data = await readRelations(file);
    if (!bootSynced) {
      bootSynced = true;
      try {
        await syncRelationExports(config, data);
      } catch (error) {
        console.error("[panel] 关系导出失败：", error);
      }
    }
    const keyToPerson: Record<string, { personId: string; relation: RelationKind; title: string }> = {};
    for (const person of data.people) {
      for (const key of person.channels) {
        keyToPerson[key] = { personId: person.id, relation: person.relation, title: person.title };
      }
    }
    sendJson(res, 200, {
      ok: true,
      at: new Date().toISOString(),
      file,
      kinds: RELATION_KINDS,
      labels: RELATION_LABELS,
      limits: { title: TITLE_MAX, note: NOTE_MAX, summary: SUMMARY_MAX, tags: TAGS_MAX, tag: TAG_MAX },
      people: data.people,
      keyToPerson,
    });
  };

  const save: Handler = async (req, res) => {
    const body = await readJsonObject(req);
    const before = await readRelations(file);
    const person = await savePerson(file, {
      personId: typeof body.personId === "string" ? body.personId : null,
      channel: typeof body.channel === "string" ? normalizeRelationKey(body.channel) : undefined,
      relation: normalizeRelationKind(body.relation),
      title: typeof body.title === "string" ? body.title : undefined,
      note: typeof body.note === "string" ? body.note : undefined,
      tags: Array.isArray(body.tags) ? (body.tags as string[]) : undefined,
      baseVersion: typeof body.baseVersion === "number" ? body.baseVersion : undefined,
    });
    await record(audit, "relation.save", person.id, before, person);
    await syncRelationExports(config, await readRelations(file));
    sendJson(res, 200, { ok: true, at: new Date().toISOString(), person });
  };

  const link: Handler = async (req, res) => {
    const body = await readJsonObject(req);
    const fromPersonId = typeof body.fromPersonId === "string" ? body.fromPersonId : "";
    const toPersonId = typeof body.toPersonId === "string" ? body.toPersonId : "";
    if (!fromPersonId || !toPersonId) throw new HttpError(400, "需要 fromPersonId 和 toPersonId");
    const before = await readRelations(file);
    const person = await linkPersons(file, { fromPersonId, toPersonId });
    await record(audit, "relation.link", `${fromPersonId} -> ${toPersonId}`, before, person);
    await syncRelationExports(config, await readRelations(file));
    sendJson(res, 200, { ok: true, at: new Date().toISOString(), person });
  };

  const attach: Handler = async (req, res) => {
    const body = await readJsonObject(req);
    const personId = typeof body.personId === "string" ? body.personId : "";
    if (!personId) throw new HttpError(400, "缺少 personId");
    const channel = normalizeRelationKey(body.channel);
    const before = await readRelations(file);
    const person = await attachChannel(file, { personId, channel });
    await record(audit, "relation.attach", `${personId} <- ${channel}`, before, person);
    await syncRelationExports(config, await readRelations(file));
    sendJson(res, 200, { ok: true, at: new Date().toISOString(), person });
  };

  const unlink: Handler = async (req, res) => {
    const body = await readJsonObject(req);
    const personId = typeof body.personId === "string" ? body.personId : "";
    const channel = normalizeRelationKey(body.channel);
    if (!personId) throw new HttpError(400, "缺少 personId");
    const before = await readRelations(file);
    const person = await unlinkChannel(file, { personId, channel });
    await record(audit, "relation.unlink", `${personId} <- ${channel}`, before, person);
    await syncRelationExports(config, await readRelations(file));
    sendJson(res, 200, { ok: true, at: new Date().toISOString(), person });
  };

  const propose: Handler = async (req, res) => {
    const body = await readJsonObject(req, 16 * 1024);
    const personId = typeof body.personId === "string" ? body.personId : "";
    if (!personId) throw new HttpError(400, "缺少 personId");
    const data = (await readRelations(file)) as RelationsFile;
    const person = data.people.find((item) => item.id === personId);
    if (!person) throw new HttpError(404, `没有这个画像：${personId}`);
    const labels = Array.isArray(body.labels)
      ? body.labels.filter((item): item is string => typeof item === "string").slice(0, 10)
      : [];
    const user = [
      `关系档位：${RELATION_LABELS[person.relation]}`,
      `当前称呼：${person.title || "（未写）"}`,
      `补充标签：${person.tags.length ? person.tags.join(" / ") : "（无）"}`,
      `用户原始描述：${person.note || "（未写）"}`,
      labels.length ? `出现在：${labels.join("；")}` : "",
      "请按规则输出 JSON。",
    ]
      .filter(Boolean)
      .join("\n");
    const answer = await ask([
      { role: "system", content: PROPOSE_SYSTEM },
      { role: "user", content: user },
    ]);
    const proposal = parseProposal(answer);
    await record(audit, "relation.propose", personId, { baseVersion: person.currentVersion }, { proposal });
    sendJson(res, 200, {
      ok: true,
      at: new Date().toISOString(),
      personId,
      baseVersion: person.currentVersion,
      proposal,
    });
  };

  const apply: Handler = async (req, res) => {
    const body = await readJsonObject(req);
    const personId = typeof body.personId === "string" ? body.personId : "";
    const baseVersion = Number(body.baseVersion);
    if (!personId || !Number.isInteger(baseVersion)) throw new HttpError(400, "需要 personId 和 baseVersion");
    const before = await readRelations(file);
    const person = await applyProposal(file, {
      personId,
      baseVersion,
      title: typeof body.title === "string" ? body.title : "",
      summary: typeof body.summary === "string" ? body.summary : "",
    });
    await record(audit, "relation.apply", personId, before, person);
    await syncRelationExports(config, await readRelations(file));
    sendJson(res, 200, { ok: true, at: new Date().toISOString(), person });
  };

  const rollback: Handler = async (req, res) => {
    const body = await readJsonObject(req);
    const personId = typeof body.personId === "string" ? body.personId : "";
    const version = Number(body.version);
    if (!personId || !Number.isInteger(version)) throw new HttpError(400, "需要 personId 和 version");
    const before = await readRelations(file);
    const person = await rollbackPerson(file, { personId, version });
    await record(audit, "relation.rollback", `${personId} -> v${version}`, before, person);
    await syncRelationExports(config, await readRelations(file));
    sendJson(res, 200, { ok: true, at: new Date().toISOString(), person });
  };

  return { get, save, link, attach, unlink, propose, apply, rollback };
}
