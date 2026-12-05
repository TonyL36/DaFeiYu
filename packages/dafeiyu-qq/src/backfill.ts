/**
 * 主动发消息 / 漏回补发。
 * ============================================================================
 * 场景：主人说「这条你没回，回一下」。它既不是对某个事件的自动回复，也不能让模型
 * 自己决定收件人，所以要有一条**显式、可审计、可复现**的发送通道：
 *
 *   POST /internal/send  ← 面板「发消息」/ CLI / 其他自动化
 *
 * 三条硬约束：
 *   1. **收件人只能是主人、主人显式加进 `sendAllowlist` 的号，或已有私聊往来的联系人**；
 *      绝不接受任意 QQ 号，也永远私聊发送（不做群发）。
 *   2. **记账一处不少**：投递记录（deliveries，kind=补发/发送）、归档（chats）、
 *      逐字记忆（assistant；可选先补记 user 问题）、幂等台账（backfill.jsonl）。
 *   3. **幂等**：同一 `idempotencyKey` 24 小时内只发一次，重复请求返回上次结果。
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Archive } from "./archive";
import { stripStickerMarks, toPlainText } from "./format";
import { ConversationStore } from "./history";

export const SEND_TEXT_MAX = 2000;
export const SEND_RECIPIENTS_MAX = 20;
export const SEND_IDEMPOTENCY_TTL_MS = 24 * 60 * 60_000;

export interface SendRequest {
  to: number[] | number;
  text: string;
  idempotencyKey?: string;
  /** 漏回场景：先把这个「当初漏掉的问题」补进该用户的逐字记忆，再接回复。 */
  recordQuestion?: { text: string; at?: number | string } | null;
  note?: string;
}

export interface SendResultItem {
  to: number;
  delivered: boolean;
  status: "accepted" | "failed";
  detail?: string;
}

export interface SendOutcome {
  ok: boolean;
  deduped: boolean;
  deliveryId: string;
  results: SendResultItem[];
  renderedChars: number;
  error?: string;
}

export interface SendDeps {
  ownerQQ: number;
  /** 主人之外允许发送的 QQ 号（配置里的 sendAllowlist）。 */
  sendAllowlist: () => number[];
  /** 已有私聊往来的联系人（记忆目录解析），可与白名单一起放行。 */
  knownContacts?: () => number[];
  /** 真正把文本交给连接；返回是否已交给连接。 */
  send: (to: number, text: string) => boolean;
  archive?: Archive;
  history?: ConversationStore;
  /** 机器人自己的 QQ 号；有它才写逐字记忆（拼会话键）。 */
  selfId?: number;
  /** 幂等台账文件，如 `<repo>/data/qq/backfill.jsonl`。 */
  ledger: string;
  now?: () => number;
  log?: (message: string) => void;
}

interface LedgerEntry {
  id: string;
  at: number;
  key: string;
  to: number[];
  chars: number;
  status: "accepted" | "failed";
  results: SendResultItem[];
  note?: string;
}

/** 收件人归一化：正整数、去重、保序；非法项直接丢弃（由调用方判断是否为空）。 */
export function normalizeRecipients(input: unknown): number[] {
  const raw = Array.isArray(input) ? input : [input];
  const out: number[] = [];
  for (const item of raw) {
    const n = typeof item === "number" ? item : Number(String(item ?? "").trim());
    if (Number.isInteger(n) && n > 0 && !out.includes(n)) out.push(n);
  }
  return out.slice(0, SEND_RECIPIENTS_MAX);
}

/** 默认幂等键：收件人（升序）+ 正文摘要。改一个字就是新键，允许重发（有意为之）。 */
export function defaultIdempotencyKey(to: number[], text: string): string {
  const sorted = [...to].sort((a, b) => a - b).join(",");
  return createHash("sha1").update(`${sorted}\n${text}`, "utf8").digest("hex");
}

/** 时间戳归一化：数字按毫秒；ISO 字符串按本地时区解析；非法返回 undefined。 */
function toTimestamp(at: number | string | undefined): number | undefined {
  if (typeof at === "number" && Number.isFinite(at) && at > 0) return at;
  if (typeof at === "string" && at.trim()) {
    const n = Date.parse(at);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function readLedger(file: string): LedgerEntry[] {
  if (!existsSync(file)) return [];
  try {
    const out: LedgerEntry[] = [];
    for (const line of readFileSync(file, "utf-8").split("\n")) {
      const text = line.trim();
      if (!text) continue;
      try {
        const entry = JSON.parse(text) as LedgerEntry;
        if (entry && typeof entry.key === "string" && typeof entry.at === "number") out.push(entry);
      } catch {
        /* 坏行跳过 */
      }
    }
    return out;
  } catch {
    return [];
  }
}

function appendLedger(file: string, entry: LedgerEntry): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(entry)}\n`, "utf-8");
  } catch {
    /* 台账写失败不影响发送，但日志留痕 */
  }
}

/**
 * 校验并发送一条主动消息。
 *
 * 返回 `error` 时表示整条请求被拒（一个都没发）；否则 `results` 是逐收件人结果。
 */
export function sendMessage(body: unknown, deps: SendDeps): SendOutcome {
  const now = deps.now ?? (() => Date.now());
  const at = now();
  const fail = (status: SendOutcome, error: string): SendOutcome => ({ ...status, ok: false, error });

  const empty: SendOutcome = { ok: false, deduped: false, deliveryId: "", results: [], renderedChars: 0 };

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return fail(empty, "请求体必须是 JSON 对象");
  }
  const req = body as Record<string, unknown>;

  const allowedKeys = new Set(["to", "text", "idempotencyKey", "recordQuestion", "note"]);
  const unknown = Object.keys(req).filter((k) => !allowedKeys.has(k));
  if (unknown.length) return fail(empty, `不认识的字段：${unknown.join(" / ")}`);

  const to = normalizeRecipients(req.to);
  if (to.length === 0) return fail(empty, "to 必须是一个或多个合法 QQ 号");

  const rawText = typeof req.text === "string" ? req.text : "";
  if (!rawText.trim()) return fail(empty, "text 不能为空");
  if (rawText.length > SEND_TEXT_MAX) return fail(empty, `text 超过 ${SEND_TEXT_MAX} 字上限`);

  // 出站一律纯文本 + 不残留表情标记（与正常回复同一条渲染规则）。
  const text = stripStickerMarks(toPlainText(rawText)).trim();
  if (!text) return fail(empty, "text 渲染后为空（可能只有表情标记）");

  const ownerQQ = deps.ownerQQ;
  const allow = new Set([ownerQQ, ...deps.sendAllowlist(), ...(deps.knownContacts?.() ?? [])]);
  const blocked = to.filter((uid) => !allow.has(uid));
  if (blocked.length) {
    return fail(
      empty,
      `收件人不在允许名单：${blocked.join(" / ")}（只能发给主人、已有私聊往来的联系人或配置 sendAllowlist 里的号）`,
    );
  }

  let recordQuestion: { text: string; at: number } | undefined;
  if (req.recordQuestion !== undefined && req.recordQuestion !== null) {
    const q = req.recordQuestion as Record<string, unknown>;
    if (!q || typeof q !== "object" || Array.isArray(q)) return fail(empty, "recordQuestion 必须是对象");
    const qText = typeof q.text === "string" ? q.text.trim() : "";
    if (!qText) return fail(empty, "recordQuestion.text 不能为空");
    if (qText.length > SEND_TEXT_MAX) return fail(empty, `recordQuestion.text 超过 ${SEND_TEXT_MAX} 字`);
    const qAt = toTimestamp(typeof q.at === "number" ? q.at : typeof q.at === "string" ? q.at : undefined);
    if (qAt === undefined) return fail(empty, "recordQuestion.at 不是合法时间");
    recordQuestion = { text: qText, at: qAt };
  }

  const key = typeof req.idempotencyKey === "string" && req.idempotencyKey.trim()
    ? req.idempotencyKey.trim()
    : defaultIdempotencyKey(to, text);
  const note = typeof req.note === "string" ? req.note.slice(0, 200) : undefined;

  // 幂等：24 小时内同 key 已发过 → 直接回上次结果，不重复发。
  const previous = readLedger(deps.ledger).find((e) => e.key === key && at - e.at < SEND_IDEMPOTENCY_TTL_MS);
  if (previous) {
    deps.log?.(`[backfill] 幂等命中 key=${key}，跳过重复发送`);
    return {
      ok: previous.status === "accepted",
      deduped: true,
      deliveryId: previous.id,
      results: previous.results,
      renderedChars: previous.chars,
    };
  }

  const deliveryId = `bf-${new Date(at).toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${key.slice(0, 8)}`;
  const results: SendResultItem[] = [];

  for (const uid of to) {
    // 补记问题：先写进该用户逐字历史（标记 backfilled，不触发摘要），再发回复。
    // 这样以后追问时上下文是「问 → 答」，而不是一条孤零零的回复。
    if (recordQuestion && deps.history && deps.selfId !== undefined) {
      deps.history.append(ConversationStore.key(deps.selfId, uid), "user", recordQuestion.text, {
        at: recordQuestion.at,
        backfilled: true,
      });
      deps.archive?.appendChat("qq", "user", String(uid), recordQuestion.text);
    }

    const delivered = deps.send(uid, text);
    if (delivered) {
      deps.archive?.appendChat("qq", "assistant", String(uid), text);
      deps.archive?.recordDelivery({
        channel: "qq",
        to: String(uid),
        kind: "补发",
        status: "accepted",
        detail: note ?? "主动发送",
      });
      // 逐字记忆：send() 若是不写记忆的裸发送，则在这里补写。
      if (deps.history && deps.selfId !== undefined) {
        deps.history.append(ConversationStore.key(deps.selfId, uid), "assistant", text);
      }
      results.push({ to: uid, delivered: true, status: "accepted" });
    } else {
      deps.archive?.recordDelivery({
        channel: "qq",
        to: String(uid),
        kind: "补发",
        status: "failed",
        detail: "无在线连接",
      });
      results.push({ to: uid, delivered: false, status: "failed", detail: "无在线连接" });
    }
  }

  const accepted = results.filter((r) => r.status === "accepted").length;
  const status: "accepted" | "failed" = accepted > 0 ? "accepted" : "failed";
  appendLedger(deps.ledger, {
    id: deliveryId,
    at,
    key,
    to,
    chars: text.length,
    status,
    results,
    ...(note ? { note } : {}),
  });

  deps.log?.(
    `[backfill] ${deliveryId} → ${to.join("/")}（${text.length} 字）：成功 ${accepted}/${to.length}${
      note ? `｜${note}` : ""
    }`,
  );

  return { ok: accepted > 0, deduped: false, deliveryId, results, renderedChars: text.length };
}

/** 从 `data/memory/qq/` 里解析「有私聊往来」的 QQ 号（群会话与群内单人旧键跳过）。 */
export function listKnownContacts(memoryDir: string, selfId: number): number[] {
  try {
    if (!existsSync(memoryDir)) return [];
    const out = new Set<number>();
    for (const name of readdirSync(memoryDir)) {
      if (!name.endsWith(".jsonl")) continue;
      // 落盘文件名是 encodeURIComponent 过的（`100%3A200.jsonl`），先还原再拆。
      let key: string;
      try {
        key = decodeURIComponent(name.slice(0, -".jsonl".length));
      } catch {
        key = name.slice(0, -".jsonl".length);
      }
      const parts = key.split(":");
      if (parts.length !== 2 || Number(parts[0]) !== selfId) continue;
      const uid = Number(parts[1]);
      if (Number.isInteger(uid) && uid > 0) out.add(uid);
    }
    return [...out];
  } catch {
    return [];
  }
}
