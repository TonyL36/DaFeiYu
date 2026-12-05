/**
 * QQ 发消息与漏回消息（面板「账号」页发消息卡、「对话」页漏回消息区）。
 *
 *   GET  /api/qq/contacts        只读：记忆目录里出现过的私聊 QQ 号 + 控制口的主人号
 *   POST /api/qq/send            受控动作：代理控制口 POST /internal/send（需 sudo）
 *   GET  /api/qq/missed          只读：代理控制口 GET /internal/missed（默认 12 小时）
 *   POST /api/qq/answer-missed   受控动作：代理控制口 POST /internal/answer-missed（需 sudo）
 *
 * 约定：
 * - 控制口需要 DAFEIYU_QQ_CONTROL_TOKEN；面板侧没配时如实返回 configured:false，
 *   不伪造在线、也不发任何请求（联系人仍按磁盘上的记忆文件如实列出）；
 * - 收件人由面板校验成 1–20 个正整数 QQ 号后原样交给控制口，面板不自己决定给谁发；
 * - 审计只记收件人、成败与上游状态，**不记正文**；
 * - 上游返回的 JSON 原样回传（含 4xx/5xx 状态码）；上游不可达时降级成
 *   `{ ok:false, reachable:false, ... }`，不把「连不上」冒充成面板内部 500。
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { HttpError } from "../errors.js";
import { queryOf, sendJson } from "../http.js";
import { readJsonObject } from "../middleware/limits.js";
import type { ReadOnlyPaths } from "../paths.js";
import type { AuditLog } from "../store/audit.js";
import { qqControlToken } from "./qq.js";
import { readUpstream, type Handler, type UpstreamResult } from "./upstream.js";

/** QQ 控制口路径（与 `packages/dafeiyu-qq/src/control.ts` 对齐）。 */
export const QQ_STATE_PATH = "/internal/state";
export const QQ_SEND_PATH = "/internal/send";
export const QQ_MISSED_PATH = "/internal/missed";
export const QQ_ANSWER_MISSED_PATH = "/internal/answer-missed";

/** 与 QQ 控制口对齐的正文上限。 */
export const QQ_SEND_TEXT_MAX = 2_000;
/** 一次最多发给多少个收件人（多选 + 手动输入的合并上限）。 */
export const QQ_SEND_RECIPIENTS_MAX = 20;
/** 漏回查询窗口：默认 12 小时，1–72 小时内可调。 */
export const QQ_MISSED_HOURS_DEFAULT = 12;
export const QQ_MISSED_HOURS_MIN = 1;
export const QQ_MISSED_HOURS_MAX = 72;
/** 补答每次最多几条（控制口会按自己的策略再收敛）。 */
export const QQ_ANSWER_LIMIT_DEFAULT = 2;
export const QQ_ANSWER_LIMIT_MIN = 1;
export const QQ_ANSWER_LIMIT_MAX = 5;

const NOT_CONFIGURED = "面板未配置 DAFEIYU_QQ_CONTROL_TOKEN，无法访问 QQ 控制口";

/** `selfId:uid` 形态的私聊会话键（`g` 开头的群会话与 `u` 开头的旧键天然不匹配）。 */
const PRIVATE_KEY = /^(\d{1,20}):(\d{1,20})$/;

export interface QQContactView {
  uid: number;
  /** 目前记忆文件里没有昵称，取不到就留 null，前端回退显示 QQ 号。 */
  label: string | null;
}

type Probe = (
  target: "qq",
  path: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<UpstreamResult>;

export interface QQMessageRoutes {
  contacts: Handler;
  send: Handler;
  missed: Handler;
  answerMissed: Handler;
}

async function record(audit: AuditLog, action: string, target: string, result: string): Promise<void> {
  try {
    await audit.append({ actor: "owner", action, target, result });
  } catch (error) {
    console.error("[panel] 审计写入失败：", error);
  }
}

/** 失败摘要：只写可达性与上游状态码，不写正文、不把上游 error 原文塞进审计。 */
function failureSummary(result: UpstreamResult): string {
  return `failed reachable=${result.reachable} upstream=${result.upstreamStatus ?? "-"}`;
}

/**
 * 上游 JSON 原样回传，保留 4xx/5xx 状态码（`routes/upstream.ts::replyUpstream` 固定 200，
 * 这里不能复用）。上游不可达时回到面板自己的告警信封，由前端按 configured/reachable 渲染。
 */
function replyWithUpstream(res: Parameters<Handler>[1], result: UpstreamResult): void {
  if (!result.reachable) {
    sendJson(res, 200, {
      ok: false,
      reachable: false,
      error: result.error ?? "QQ 控制口不可达",
      at: result.at,
    });
    return;
  }
  sendJson(res, result.upstreamStatus ?? 200, result.data ?? { ok: result.ok });
}

/** 读机器人自身 QQ 号（`data/qq/bot-account.txt`）；读不到 / 格式不对返回空串（按不限定 selfId 处理）。 */
async function readBotAccount(file: string): Promise<string> {
  try {
    const text = (await readFile(file, "utf-8")).trim();
    return /^\d{1,20}$/.test(text) ? text : "";
  } catch {
    return "";
  }
}

/**
 * 记忆目录里的私聊键 → QQ 号。
 * 文件名可能是 `selfId:uid.jsonl`（部分平台允许冒号），也可能是 encodeURIComponent 后的
 * `selfId%3Auid.jsonl`；两种都解。群聊 / 旧群内单人键 / `*.notebook.jsonl` 一律跳过。
 */
function privateUidOf(fileName: string, selfId: string): number | null {
  if (!fileName.toLowerCase().endsWith(".jsonl")) return null;
  let base: string;
  try {
    base = decodeURIComponent(fileName.slice(0, -".jsonl".length));
  } catch {
    return null;
  }
  const match = PRIVATE_KEY.exec(base);
  if (!match) return null;
  if (selfId && match[1] !== selfId) return null;
  const uid = Number(match[2]);
  return Number.isInteger(uid) && uid > 0 ? uid : null;
}

/** 收件人归一化：单个正整数或正整数数组 → 去重后的正整数数组（1–20 个）。 */
function normalizeRecipients(raw: unknown): number[] {
  const list = typeof raw === "number" ? [raw] : Array.isArray(raw) ? raw : null;
  if (!list) throw new HttpError(400, "to 必须是 QQ 号（正整数）或正整数数组");
  if (!list.length) throw new HttpError(400, "to 不能为空：至少填一个收件人");
  const out: number[] = [];
  for (const item of list) {
    if (typeof item !== "number" || !Number.isInteger(item) || item <= 0 || item > Number.MAX_SAFE_INTEGER) {
      throw new HttpError(400, "to 里的每一项都必须是正整数 QQ 号");
    }
    if (!out.includes(item)) out.push(item);
  }
  if (out.length > QQ_SEND_RECIPIENTS_MAX) {
    throw new HttpError(400, `收件人最多 ${QQ_SEND_RECIPIENTS_MAX} 个`);
  }
  return out;
}

/** 读 `?hours=`：缺省 12，非整数 / 越界一律 400（不静默夹到边界值）。 */
function readMissedHours(req: Parameters<Handler>[0]): number {
  const raw = queryOf(req).get("hours");
  const text = (raw ?? "").trim();
  if (!text) return QQ_MISSED_HOURS_DEFAULT;
  if (!/^\d+$/.test(text)) throw new HttpError(400, "hours 必须是整数");
  const hours = Number(text);
  if (hours < QQ_MISSED_HOURS_MIN || hours > QQ_MISSED_HOURS_MAX) {
    throw new HttpError(400, `hours 必须在 ${QQ_MISSED_HOURS_MIN}–${QQ_MISSED_HOURS_MAX} 之间`);
  }
  return hours;
}

/** 从上游漏回列表里取 items（拿不到就当空列表，不编造内容）。 */
function missedItemsOf(data: unknown): unknown[] {
  const items = (data as { items?: unknown } | undefined)?.items;
  return Array.isArray(items) ? items : [];
}

export function qqMessageRoutes(
  paths: ReadOnlyPaths,
  audit: AuditLog,
  probe: Probe = readUpstream,
): QQMessageRoutes {
  /**
   * 联系人：只读磁盘记忆目录，不审计。
   * 私聊会话每人一份 `selfId:uid.jsonl`；群会话 / 旧群内单人键 / L1 段摘要都不是联系人。
   */
  const contacts: Handler = async (_req, res) => {
    const selfId = await readBotAccount(paths.qqBotAccountFile);
    let names: string[] = [];
    try {
      names = await readdir(paths.memoryDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    const found = new Map<number, { uid: number; label: null; mtimeMs: number }>();
    for (const name of names) {
      const uid = privateUidOf(name, selfId);
      if (uid === null) continue;
      let mtimeMs = 0;
      try {
        mtimeMs = (await stat(join(paths.memoryDir, name))).mtimeMs;
      } catch {
        continue;
      }
      const prev = found.get(uid);
      if (!prev || prev.mtimeMs < mtimeMs) found.set(uid, { uid, label: null, mtimeMs });
    }
    // 最近聊过的排前面；同一时刻按 QQ 号升序，保证列表稳定。
    const contactList: QQContactView[] = [...found.values()]
      .sort((a, b) => (b.mtimeMs - a.mtimeMs) || (a.uid - b.uid))
      .map((item) => ({ uid: item.uid, label: item.label }));

    const token = qqControlToken();
    let ownerQQ: number | null = null;
    let configured: boolean | undefined;
    let upstreamError: string | undefined;
    if (!token) {
      configured = false;
      upstreamError = NOT_CONFIGURED;
    } else {
      const state = await probe("qq", QQ_STATE_PATH, { headers: { "X-Control-Token": token } });
      const ownerId = Number((state.data as { ownerId?: unknown } | undefined)?.ownerId);
      if (state.ok && Number.isInteger(ownerId) && ownerId > 0) ownerQQ = ownerId;
      if (!state.ok) upstreamError = state.error ?? `读不到 QQ 控制口状态（上游 ${state.upstreamStatus ?? "-"}）`;
    }

    sendJson(res, 200, {
      ok: true,
      at: new Date().toISOString(),
      ownerQQ,
      contacts: contactList,
      ...(configured === undefined ? {} : { configured }),
      ...(upstreamError === undefined ? {} : { error: upstreamError }),
    });
  };

  const send: Handler = async (req, res) => {
    const body = await readJsonObject(req, 16 * 1024);
    const unknown = Object.keys(body).filter((key) => key !== "to" && key !== "text");
    if (unknown.length) throw new HttpError(400, `只接受 to / text 字段，不认识的字段：${unknown.join(" / ")}`);
    const to = normalizeRecipients(body.to);
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) throw new HttpError(400, "text 不能为空");
    if (text.length > QQ_SEND_TEXT_MAX) throw new HttpError(400, `text 超过 ${QQ_SEND_TEXT_MAX} 字上限`);

    const token = qqControlToken();
    if (!token) {
      sendJson(res, 200, { ok: false, reachable: false, configured: false, error: NOT_CONFIGURED, at: new Date().toISOString() });
      return;
    }

    const result = await probe("qq", QQ_SEND_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Control-Token": token },
      body: JSON.stringify({ to, text }),
    });
    await record(audit, "qq.send", `qq:${to.join(",")}`, result.ok ? "ok" : failureSummary(result));
    replyWithUpstream(res, result);
  };

  /**
   * 漏回消息：只读代理。上游不可达 / 给不出列表时仍回 200 + `items:[]`，
   * 由前端按 configured / reachable / ok 渲染提示，不在只读页把「连不上」报成 500。
   */
  const missed: Handler = async (req, res) => {
    const hours = readMissedHours(req);
    const at = new Date().toISOString();
    const token = qqControlToken();
    if (!token) {
      sendJson(res, 200, {
        ok: false,
        reachable: false,
        configured: false,
        hours,
        items: [],
        error: NOT_CONFIGURED,
        at,
      });
      return;
    }

    const result = await probe("qq", `${QQ_MISSED_PATH}?hours=${hours}`, {
      headers: { "X-Control-Token": token },
    });
    const items = missedItemsOf(result.data);
    if (!result.ok) {
      // 可达但上游给不出列表（如 501 未启用）：优先转述上游自己的说法。
      const upstreamError = (result.data as { error?: unknown } | undefined)?.error;
      const errorText =
        typeof upstreamError === "string" && upstreamError.trim()
          ? upstreamError
          : result.error ?? `读不到漏回列表（上游 ${result.upstreamStatus ?? "-"}）`;
      sendJson(res, 200, {
        ok: false,
        reachable: result.reachable,
        configured: true,
        upstreamStatus: result.upstreamStatus,
        hours,
        items,
        error: errorText,
        data: result.data,
        at,
      });
      return;
    }
    sendJson(res, 200, { ...result, hours, items });
  };

  const answerMissed: Handler = async (req, res) => {
    const body = await readJsonObject(req, 4 * 1024);
    const unknown = Object.keys(body).filter((key) => key !== "limit");
    if (unknown.length) throw new HttpError(400, `只接受 limit 字段，不认识的字段：${unknown.join(" / ")}`);
    let limit = QQ_ANSWER_LIMIT_DEFAULT;
    if (body.limit !== undefined) {
      if (
        typeof body.limit !== "number" ||
        !Number.isInteger(body.limit) ||
        body.limit < QQ_ANSWER_LIMIT_MIN ||
        body.limit > QQ_ANSWER_LIMIT_MAX
      ) {
        throw new HttpError(400, `limit 必须在 ${QQ_ANSWER_LIMIT_MIN}–${QQ_ANSWER_LIMIT_MAX} 之间`);
      }
      limit = body.limit;
    }

    const token = qqControlToken();
    if (!token) {
      sendJson(res, 200, {
        ok: false,
        reachable: false,
        configured: false,
        limit,
        error: NOT_CONFIGURED,
        at: new Date().toISOString(),
      });
      return;
    }

    const result = await probe("qq", QQ_ANSWER_MISSED_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Control-Token": token },
      body: JSON.stringify({ limit }),
    });
    await record(
      audit,
      "qq.answer-missed",
      `qq:${QQ_ANSWER_MISSED_PATH}`,
      result.ok ? `ok limit=${limit}` : failureSummary(result),
    );
    replyWithUpstream(res, result);
  };

  return { contacts, send, missed, answerMissed };
}
