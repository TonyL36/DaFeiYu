/**
 * 人设提案流（设计 §5）——面板侧唯一能改人设的入口。
 *
 * - `GET  /api/persona`          人设全文 + 段落结构 + immutable 标记 + 当前版本 + B站副本漂移
 * - `POST /api/persona/propose`  把「意图 + 当前人设」交给模型，只返回结构化 diff，**不落盘**（P5）
 * - `POST /api/persona/apply`    应用 diff（需 sudo）：校验不可变段 + 段落哈希 → 落盘 + 审计 + 新版本
 * - `POST /api/persona/rollback` 回滚到指定版本（需 sudo）
 * - `GET  /api/persona/history`  版本列表
 *
 * 严谨性来自机制而不是提示词：模型只被允许产出结构化 diff（P1），
 * immutable 段在 apply 时二次校验（P2/P3），落盘必须带 sudo 票（P6）。
 */
import type { PanelConfig } from "../config.js";
import { HttpError } from "../errors.js";
import { sendJson } from "../http.js";
import { loopbackFetch } from "../loopback.js";
import { readJsonObject } from "../middleware/limits.js";
import type { AuditLog } from "../store/audit.js";
import {
  applyPersona,
  isImmutableSection,
  normalizeOps,
  parsePersona,
  personaPaths,
  readBiliCopy,
  readHistory,
  readPersonaText,
  rollbackPersona,
  sectionHash,
  validateOps,
  type PersonaHistory,
  type PersonaOp,
} from "../store/persona.js";
import type { Handler } from "./upstream.js";

/** 修改意图的长度上限。 */
export const PERSONA_INTENT_MAX = 500;

/** 结构化查表：面板不依赖 `dafeiyu-qq` 包，模型名在这里固定写死。 */
const MODEL = "dafeiyu";
const ROUTER_PATH = "/v1/chat/completions";
/** 调模型要等真实推理；5s 的默认回环超时会把慢回答误判成「连不上」。 */
export const MODEL_TIMEOUT_MS = 90_000;

export type ChatMessage = { role: "system" | "user" | "assistant"; content: string };
export type AskModel = (messages: ChatMessage[]) => Promise<string>;

/** 默认实现：走回环白名单里的 router（127.0.0.1:8787），与 QQ 侧同一个入口。 */
export function routerModelCall(): AskModel {
  return async (messages) => {
    const response = await loopbackFetch("router", ROUTER_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: MODEL, messages, stream: false, temperature: 0.2 }),
      timeoutMs: MODEL_TIMEOUT_MS,
    }).catch((error: unknown) => {
      throw new HttpError(502, `连不上模型服务（router 8787）：${error instanceof Error ? error.message : String(error)}`);
    });
    if (!response.ok) throw new HttpError(502, `模型服务返回 ${response.status}`);
    const data = response.json as { choices?: Array<{ message?: { content?: string } }> } | undefined;
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== "string" || !content.trim()) throw new HttpError(502, "模型没有返回内容");
    return content;
  };
}

const PROPOSE_SYSTEM = [
  "你在给人设文件做「最小改动」提案。人设是一份 Markdown，由若干 `## 标题` 段落组成。",
  "用户给你一段修改意图，你要产出结构化改动清单，**不要重写整篇**。",
  "只输出一个 JSON 对象，不要代码块、不要解释、不要多余文字：",
  '{"ops":[{"op":"replace","section":"段落标题","before":"该段现在的正文（必须逐字复制）","after":"改后的正文"}],"reason":"一句话说明"}',
  'op 只能是 replace / add / remove；删除用 {"op":"remove","section":"…","before":"…"}；',
  '新增用 {"op":"add","section":"新段落标题","after":"正文"}。',
  "标了 [不可变] 的段落绝对不能出现在 ops 里。",
  "before 必须与给的正文逐字一致，否则会被服务端拒绝。",
].join("\n");

/** 把当前人设按段落铺开给模型，immutable 段显式标注。 */
export function buildProposePrompt(parsed: ReturnType<typeof parsePersona>, intent: string): string {
  const blocks = parsed.sections.map((section, index) => {
    const flag = isImmutableSection(section.title) ? " [不可变]" : "";
    return `#${index + 1} ## ${section.title}${flag}\n${section.body}`;
  });
  return [
    "【当前人设段落】",
    blocks.join("\n\n") || "（当前没有任何 `## ` 段落）",
    "",
    "【修改意图】",
    intent,
  ].join("\n");
}

/** 从模型回答里抠出 JSON 对象（容忍 ```json 围栏与前后废话）；不合法一律 400（P1）。 */
export function parseModelDiff(raw: string): { ops: unknown; reason?: string } {
  const text = raw
    .trim()
    .replace(/^```(?:json)?/i, "")
    .replace(/```\s*$/, "")
    .trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) throw new HttpError(400, "模型没有按要求返回结构化 diff（找不到 JSON 对象）");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    throw new HttpError(400, "模型返回的 JSON 解析失败（不是结构化 diff）");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "模型返回的不是结构化 diff（应为 JSON 对象）");
  }
  const obj = parsed as Record<string, unknown>;
  if (!("ops" in obj)) throw new HttpError(400, "模型返回里没有 ops 字段（不是结构化 diff）");
  return { ops: obj.ops, reason: typeof obj.reason === "string" ? obj.reason : undefined };
}

/** 审计里记的 diff 摘要：只留形状与长度，避免把整篇人设反复写进审计链。 */
export function describeOps(ops: PersonaOp[]): Array<Record<string, unknown>> {
  return ops.map((op) => ({
    op: op.op,
    section: op.section,
    beforeLen: "before" in op ? op.before.length : 0,
    afterLen: "after" in op ? op.after.length : 0,
  }));
}

function historyView(history: PersonaHistory): { current: number; versions: unknown[] } {
  return {
    current: history.current || 1,
    versions: history.versions.map((item) => ({
      version: item.version,
      at: item.at,
      note: item.note,
      sections: item.sections,
      file: item.file,
    })),
  };
}

export interface PersonaRoutes {
  get: Handler;
  propose: Handler;
  apply: Handler;
  rollback: Handler;
  history: Handler;
}

export function personaRoutes(
  config: PanelConfig,
  audit: AuditLog,
  ask: AskModel = routerModelCall(),
): PersonaRoutes {
  async function record(action: string, result: string, before?: unknown, after?: unknown): Promise<void> {
    try {
      await audit.append({
        actor: "owner",
        action,
        target: "config/persona/dafeiyu.persona.md",
        before,
        after,
        result,
      });
    } catch (error) {
      console.error("[panel] 审计写入失败：", error);
    }
  }

  const get: Handler = async (_req, res) => {
    const text = await readPersonaText(config);
    const parsed = parsePersona(text);
    const history = await readHistory(config);
    sendJson(res, 200, {
      ok: true,
      at: new Date().toISOString(),
      file: personaPaths(config).file,
      exists: text.length > 0,
      version: history.current || 1,
      raw: text,
      preamble: parsed.preamble,
      sections: parsed.sections.map((section) => ({
        title: section.title,
        body: section.body,
        immutable: isImmutableSection(section.title),
        hash: sectionHash(section),
      })),
      biliCopy: await readBiliCopy(config, text),
      history: historyView(history),
    });
  };

  const propose: Handler = async (req, res) => {
    const body = await readJsonObject(req, 16 * 1024);
    const unknown = Object.keys(body).filter((key) => key !== "intent");
    if (unknown.length) throw new HttpError(400, `请求体只接受 intent，不认识的字段：${unknown.join(" / ")}`);
    const intent = body.intent;
    if (typeof intent !== "string" || !intent.trim()) throw new HttpError(400, "intent 必须是非空字符串");
    if (intent.length > PERSONA_INTENT_MAX) throw new HttpError(400, `intent 最长 ${PERSONA_INTENT_MAX} 字`);

    const text = await readPersonaText(config);
    const parsed = parsePersona(text);
    const history = await readHistory(config);
    const baseVersion = history.current || 1;

    const answer = await ask([
      { role: "system", content: PROPOSE_SYSTEM },
      { role: "user", content: buildProposePrompt(parsed, intent) },
    ]);
    const { ops: rawOps, reason } = parseModelDiff(answer);
    const ops = normalizeOps(rawOps);

    // P2：触碰 immutable 段不硬失败，而是把提案标成「被拒」并把理由交给用户看。
    let rejected: string | null = null;
    try {
      validateOps(ops, parsed.sections);
    } catch (error) {
      rejected = error instanceof HttpError ? error.message : String(error);
    }

    await record(
      "persona.propose",
      rejected ? `rejected: ${rejected}` : "ok",
      { intent, baseVersion },
      { reason, ops: describeOps(ops) },
    );

    if (rejected) {
      sendJson(res, 200, { ok: false, at: new Date().toISOString(), baseVersion, reason, diff: ops, rejected });
      return;
    }
    // 确认没落盘：propose 路径不写人设文件（P5，单测锁住 mtime）。
    sendJson(res, 200, {
      ok: true,
      at: new Date().toISOString(),
      baseVersion,
      version: baseVersion,
      reason,
      diff: ops,
    });
  };

  const apply: Handler = async (req, res) => {
    const body = await readJsonObject(req, 64 * 1024);
    const unknown = Object.keys(body).filter((key) => key !== "baseVersion" && key !== "ops");
    if (unknown.length) throw new HttpError(400, `请求体只接受 baseVersion / ops，不认识的字段：${unknown.join(" / ")}`);
    const baseVersion = body.baseVersion;
    if (typeof baseVersion !== "number" || !Number.isInteger(baseVersion) || baseVersion < 1) {
      throw new HttpError(400, "baseVersion 必须是正整数");
    }
    const ops = normalizeOps(body.ops);

    const result = await applyPersona(config, { baseVersion, ops });
    const parsed = parsePersona(result.text);
    await record(
      "persona.apply",
      `v${result.version}`,
      { version: result.previous },
      { version: result.version, sections: parsed.sections.length, ops: describeOps(ops) },
    );
    sendJson(res, 200, {
      ok: true,
      at: new Date().toISOString(),
      version: result.version,
      previous: result.previous,
      sections: parsed.sections.map((section) => ({ title: section.title, body: section.body, immutable: isImmutableSection(section.title) })),
      history: historyView(result.history),
    });
  };

  const rollback: Handler = async (req, res) => {
    const body = await readJsonObject(req, 4 * 1024);
    const unknown = Object.keys(body).filter((key) => key !== "toVersion");
    if (unknown.length) throw new HttpError(400, `请求体只接受 toVersion，不认识的字段：${unknown.join(" / ")}`);
    const toVersion = body.toVersion;
    if (typeof toVersion !== "number" || !Number.isInteger(toVersion) || toVersion < 1) {
      throw new HttpError(400, "toVersion 必须是正整数");
    }

    const result = await rollbackPersona(config, toVersion);
    await record(
      "persona.rollback",
      `v${result.version}（回滚到 v${toVersion}）`,
      { version: result.previous },
      { version: result.version, toVersion },
    );
    sendJson(res, 200, {
      ok: true,
      at: new Date().toISOString(),
      version: result.version,
      rolledBackTo: toVersion,
      history: historyView(result.history),
    });
  };

  const history: Handler = async (_req, res) => {
    const current = await readHistory(config);
    sendJson(res, 200, { ok: true, at: new Date().toISOString(), ...historyView(current) });
  };

  return { get, propose, apply, rollback, history };
}
