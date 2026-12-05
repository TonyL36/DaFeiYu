/**
 * 漏回检测与限量补答。
 * ============================================================================
 * 背景：NapCat 在反向 WS 未连上/刚连上的窗口里收到的私聊，adapter 根本收不到（2026-12-02
 * 的 14:51 提问就是这么丢的）。这类消息唯一的旁证是 NapCat 自己的日志：
 *
 *   `12-02 15:08:59 [info] 谨旸的鱼 | 接收 <- 私聊 (<QQ号>) 鱼儿，……`
 *
 * 这里把「日志里有、逐字记忆里没有」的私聊找出来，作为「疑似漏回」清单；补答走
 * adapter 的正常回复链路（人设/语气/记忆/归档一致），但**强限量**：
 *   - 单次最多 5 条（默认 2 条）；
 *   - 同一个人 1 小时内最多补 1 条；
 *   - 两条之间至少间隔 20 秒；
 *   - 只补最近 12 小时（可配）内的消息。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { QQAdapter } from "./adapter";
import type { Archive } from "./archive";
import type { ConversationStore } from "./history";
import type { MessageEvent } from "./types";

export const MISSED_MAX_HOURS = 72;
export const MISSED_DEFAULT_HOURS = 12;
export const ANSWER_MAX_PER_RUN = 5;
export const ANSWER_PER_USER_HOUR = 1;
export const ANSWER_GAP_MS = 20_000;
/** 启动补答：没有心跳记录时的回看窗口（默认 30 分钟）。 */
export const STARTUP_LOOKBACK_MS = 30 * 60_000;
/** 启动补答：窗口上限（哪怕断电很久也只回看 6 小时，不做全量扫描）。 */
export const STARTUP_MAX_WINDOW_MS = 6 * 60 * 60_000;

export interface MissedItem {
  uid: number;
  text: string;
  /** 收到时间（毫秒）。 */
  at: number;
}

const RECEIVE_PRIVATE =
  /^(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})\b.*?接收 <- 私聊 \((\d+)\)\s*(.+)$/u;

/** 把日志里的时间（月-日 时:分:秒，无年份）还原成毫秒时间戳；未来时间按去年算。 */
function parseLogTime(month: number, day: number, hh: number, mm: number, ss: number, now: number): number {
  const ref = new Date(now);
  let ts = new Date(ref.getFullYear(), month - 1, day, hh, mm, ss).getTime();
  if (ts > now + 24 * 60 * 60_000) {
    ts = new Date(ref.getFullYear() - 1, month - 1, day, hh, mm, ss).getTime();
  }
  return ts;
}

/** 记忆文件里记下的用户原话（用于和日志做差集；图片消息带 [图片] 前缀，统一还原）。 */
function readMemoryUserTexts(memoryDir: string, selfId: number): Map<number, Set<string>> {
  const out = new Map<number, Set<string>>();
  if (!existsSync(memoryDir)) return out;
  try {
    for (const name of readdirSync(memoryDir)) {
      if (!name.endsWith(".jsonl")) continue;
      let key: string;
      try {
        key = decodeURIComponent(name.slice(0, -".jsonl".length));
      } catch {
        key = name.slice(0, -".jsonl".length);
      }
      const parts = key.split(":");
      if (parts.length !== 2 || Number(parts[0]) !== selfId) continue;
      const uid = Number(parts[1]);
      if (!Number.isInteger(uid) || uid <= 0) continue;
      const set = new Set<string>();
      for (const line of readFileSync(join(memoryDir, name), "utf-8").split("\n")) {
        const text = line.trim();
        if (!text) continue;
        try {
          const m = JSON.parse(text) as { role?: string; content?: string };
          if (m.role === "user" && typeof m.content === "string" && m.content.trim()) {
            set.add(normalizeText(m.content));
          }
        } catch {
          /* 坏行跳过 */
        }
      }
      out.set(uid, set);
    }
  } catch {
    /* 读不了就当没有记忆，宁可误报不漏报 */
  }
  return out;
}

function normalizeText(text: string): string {
  return String(text ?? "")
    .replace(/^\[图片\]\s*/u, "")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * 收集「日志里有、记忆里没有」的私聊。
 * 只读：不修改任何文件、不发送任何消息。
 */
export function collectMissed(options: {
  logFiles: string[];
  memoryDir: string;
  selfId: number;
  hours?: number;
  now?: number;
}): MissedItem[] {
  const now = options.now ?? Date.now();
  const hours = Math.min(Math.max(options.hours ?? MISSED_DEFAULT_HOURS, 1), MISSED_MAX_HOURS);
  const since = now - hours * 60 * 60_000;
  const memory = readMemoryUserTexts(options.memoryDir, options.selfId);
  const seen = new Set<string>();
  const items: MissedItem[] = [];

  for (const file of options.logFiles) {
    if (!file || !existsSync(file)) continue;
    let raw = "";
    try {
      raw = readFileSync(file, "utf-8");
    } catch {
      continue;
    }
    for (const line of raw.split("\n")) {
      const m = RECEIVE_PRIVATE.exec(line.trim());
      if (!m) continue;
      const at = parseLogTime(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), now);
      if (at < since || at > now + 60_000) continue;
      const uid = Number(m[6]);
      const text = normalizeText(m[7]);
      if (!Number.isInteger(uid) || uid <= 0 || !text) continue;
      // 日志里同一个号有时把同一句发两遍（重发），按「同号同文」只留一条。
      const dedupeKey = `${uid}\u0000${text}`;
      if (seen.has(dedupeKey)) continue;
      if (memory.get(uid)?.has(text)) continue;
      seen.add(dedupeKey);
      items.push({ uid, text, at });
    }
  }

  return items.sort((a, b) => a.at - b.at);
}

export interface AnswerResult {
  uid: number;
  ok: boolean;
  replyChars?: number;
  detail?: string;
}

export interface MissedServiceOptions {
  adapter: QQAdapter;
  archive?: Archive;
  history?: ConversationStore;
  /** 机器人自己的 QQ 号。 */
  selfId: number;
  memoryDir: string;
  /** 日志来源（console 日志 + 当天 NapCat 文件日志）。 */
  logFiles: () => string[];
  /** 补答水位文件，如 `<repo>/data/qq/missed-state.json`。 */
  statePath: string;
  /** 两条补答之间的最小间隔（默认 20s；测试可传 0）。 */
  gapMs?: number;
  now?: () => number;
  log?: (message: string) => void;
}

interface MissedState {
  /** uid -> 最后一次补答时间（毫秒）。 */
  answeredAt: Record<string, number>;
  /** 进程最后一次心跳时间（毫秒），用来界定「上次停止 → 本次启动」这段漏回窗口。 */
  lastAliveAt?: number;
}

export class MissedService {
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly gap: number;

  constructor(private readonly opts: MissedServiceOptions) {
    this.now = opts.now ?? (() => Date.now());
    this.log = opts.log ?? ((m) => console.log(m));
    this.gap = opts.gapMs ?? ANSWER_GAP_MS;
  }

  /** 只读清单（面板/控制口展示用）。 */
  list(hours = MISSED_DEFAULT_HOURS): MissedItem[] {
    return collectMissed({
      logFiles: this.opts.logFiles(),
      memoryDir: this.opts.memoryDir,
      selfId: this.opts.selfId,
      hours,
      now: this.now(),
    });
  }

  /** 记录进程还活着（每分钟一次），用于下次启动时界定漏回窗口。 */
  touchAlive(at = this.now()): void {
    const state = this.readState();
    state.lastAliveAt = at;
    this.writeState(state);
  }

  /** 上次进程心跳时间；从来没写过返回 undefined。 */
  lastAlive(): number | undefined {
    const at = this.readState().lastAliveAt;
    return typeof at === "number" && Number.isFinite(at) ? at : undefined;
  }

  /**
   * 限量补答：返回逐条结果。
   * 只在「确实发出」后更新水位并记投递；失败不重试（下次调用会再看到它）。
   */
  async answer(
    limit = 2,
    options: { since?: number } = {},
  ): Promise<{ answered: number; results: AnswerResult[]; skipped: number }> {
    const max = Math.min(Math.max(Math.floor(limit) || 2, 1), ANSWER_MAX_PER_RUN);
    const nowAtStart = this.now();
    const since =
      typeof options.since === "number" && Number.isFinite(options.since) ? options.since : undefined;
    // 「每次启动只扫一次、不全扫」：给了 since 就按「上次停止 → 现在」收紧窗口，最长 6 小时。
    const hours =
      since === undefined
        ? MISSED_DEFAULT_HOURS
        : Math.min(
            MISSED_MAX_HOURS,
            Math.max(1, Math.ceil((nowAtStart - since) / 3_600_000) + 1),
          );
    const items = this.list(hours).filter((item) => since === undefined || item.at >= since);
    if (items.length === 0) return { answered: 0, results: [], skipped: 0 };

    const state = this.readState();
    const now = this.now();
    const results: AnswerResult[] = [];
    let skipped = 0;
    let sent = 0;

    for (const item of items) {
      if (sent >= max) break;
      const last = state.answeredAt[String(item.uid)] ?? 0;
      if (now - last < ANSWER_PER_USER_HOUR * 60 * 60_000) {
        skipped++;
        continue;
      }
      if (sent > 0 && this.gap > 0) await new Promise((r) => setTimeout(r, this.gap));

      try {
        const reply = await this.opts.adapter.handleMessage(this.syntheticEvent(item), item.text);
        if (!reply) {
          results.push({ uid: item.uid, ok: false, detail: "模型没有给出回复" });
          skipped++;
          continue;
        }
        // handleMessage 已写逐字记忆与归档；这里只发、不重复记账。
        const delivered = this.opts.adapter.sendPrivate(item.uid, reply, { record: false });
        if (!delivered) {
          results.push({ uid: item.uid, ok: false, detail: "无在线连接" });
          skipped++;
          continue;
        }
        this.opts.archive?.recordDelivery({
          channel: "qq",
          to: String(item.uid),
          kind: "漏回补答",
          status: "accepted",
          detail: `原消息 ${new Date(item.at).toISOString()}`,
        });
        state.answeredAt[String(item.uid)] = this.now();
        results.push({ uid: item.uid, ok: true, replyChars: reply.length });
        sent++;
        this.log(`[missed] 补答 ${item.uid}：${item.text.slice(0, 40)}…`);
      } catch (err) {
        results.push({ uid: item.uid, ok: false, detail: (err as Error).message });
        skipped++;
      }
    }

    if (results.some((r) => r.ok)) this.writeState(state);
    return { answered: results.filter((r) => r.ok).length, results, skipped };
  }

  private syntheticEvent(item: MissedItem): MessageEvent {
    return {
      time: Math.floor(item.at / 1000),
      self_id: this.opts.selfId,
      post_type: "message",
      message_type: "private",
      message_id: Math.floor(item.at / 1000),
      user_id: item.uid,
      message: [{ type: "text", data: { text: item.text } }],
      raw_message: item.text,
      sender: { user_id: item.uid },
    } as MessageEvent;
  }

  private readState(): MissedState {
    try {
      const raw = readFileSync(this.opts.statePath, "utf-8");
      const parsed = JSON.parse(raw) as MissedState;
      if (parsed && typeof parsed.answeredAt === "object" && parsed.answeredAt) return parsed;
      return { answeredAt: {} };
    } catch {
      return { answeredAt: {} };
    }
  }

  private writeState(state: MissedState): void {
    try {
      mkdirSync(dirname(this.opts.statePath), { recursive: true });
      writeFileSync(this.opts.statePath, JSON.stringify(state, null, 2), "utf-8");
    } catch {
      /* 水位写失败只影响限流，不影响已发出的补答 */
    }
  }
}
