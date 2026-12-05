import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { localDate, parseReport } from "./bili";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** One comment record from the `dsh-bili-scroll` 判重表（seen.md 评论记录表）。 */
export interface BiliComment {
  bv: string;
  rpid: string;
  time: string;
  text: string;
  url: string;
  title?: string;
}

export interface BiliCommentReporterOptions {
  /** seen.md 判重表路径，评论记录就记在这份文件里。 */
  seenPath: string;
  /** 日报目录，用来把 BV 映射成标题（读不到就退回 BV 号）。 */
  reportDir: string;
  /** QQ 收件人（去重后逐个推送；空数组 = 不推送）。 */
  pushUserIds: number[];
  /** 轮询间隔 ms（默认 60s）。 */
  intervalMs?: number;
  /** 发送回调，返回 false 表示离线（不记账，下个周期重试）。 */
  send: (userId: number, text: string) => boolean;
  /** 每条评论是否已推的记账文件。 */
  statePath?: string;
  now?: () => Date;
}

/**
 * 解析 seen.md 里的「评论记录」表。
 * 只认 `| BV… | rpid(纯数字) | …` 这种行；「看过的视频」段是 `- ` 列表，不会被误收。
 */
export function parseComments(seenMd: string): BiliComment[] {
  const comments: BiliComment[] = [];
  for (const line of seenMd.split(/\r?\n/)) {
    const m = line.match(/^\|\s*(BV[0-9A-Za-z]{10})\s*\|\s*(\d{6,})\s*\|/);
    if (!m) continue;
    const cells = line.split("|").map((s) => s.trim());
    let cols = cells;
    // 去掉首尾的空元素（首 `|` 前、末 `|` 后）；末 `|` 有些轮次写了、有些没写，都得兼容。
    if (cols[0] === "") cols = cols.slice(1);
    if (cols.length && cols[cols.length - 1] === "") cols = cols.slice(0, -1);
    if (cols.length < 5) continue;
    const bv = cols[0];
    const rpid = cols[1];
    const time = cols[3];
    // 正文在最后一列；万一正文里带竖线，就把后面的列拼回来。
    const text = cols.slice(4).join("|").trim();
    if (!text) continue;
    comments.push({ bv, rpid, time, text, url: `https://www.bilibili.com/video/${bv}` });
  }
  return comments;
}

/** 单条评论的 QQ 推送文案。 */
export function buildCommentSummary(c: BiliComment): string {
  const title = c.title && c.title !== c.bv ? `《${c.title}》` : "这条视频";
  return `大肥鱼 · 评论通知\n我在 ${title} 下留了条评论：\n${c.text}\n${c.url}`;
}

/**
 * 轮询 seen.md 的评论记录，把「还没推过的新评论」发到 QQ。
 * 跟 BiliReporter 同一套套路：按 rpid 增量记账，跨天清零。
 */
export class BiliCommentReporter {
  private readonly seenPath: string;
  private readonly reportDir: string;
  private readonly pushUserIds: number[];
  private readonly intervalMs: number;
  private readonly send: (userId: number, text: string) => boolean;
  private readonly statePath: string;
  private readonly now: () => Date;
  private timer: NodeJS.Timeout | null = null;
  private date: string | null = null;
  private sent: Map<number, Set<string>>;

  constructor(options: BiliCommentReporterOptions) {
    this.seenPath = options.seenPath;
    this.reportDir = options.reportDir;
    this.pushUserIds = [...new Set(options.pushUserIds)];
    this.intervalMs = options.intervalMs ?? 60_000;
    this.send = options.send;
    this.statePath =
      options.statePath ?? join(__dirname, "..", ".state", "bili-comment-pushed.json");
    this.now = options.now ?? (() => new Date());
    const state = this.loadState();
    this.date = state.date;
    this.sent = new Map(state.sent.map(([uid, rpids]) => [uid, new Set(rpids)]));
  }

  /** 读 seen.md 的评论记录，并给每条补上标题（从当天日报里查，查不到退回 BV）。 */
  readComments(): BiliComment[] {
    let seenMd = "";
    try {
      if (existsSync(this.seenPath)) seenMd = readFileSync(this.seenPath, "utf-8");
    } catch {
      return [];
    }
    const comments = parseComments(seenMd);
    if (comments.length === 0) return [];
    const titleOf = new Map<string, string>();
    try {
      const report = join(this.reportDir, `${localDate(this.now())}.md`);
      if (existsSync(report)) {
        for (const p of parseReport(readFileSync(report, "utf-8"))) {
          if (!titleOf.has(p.bv)) titleOf.set(p.bv, p.title);
        }
      }
    } catch {
      /* 读不到日报就算了，标题退回 BV */
    }
    for (const c of comments) c.title = titleOf.get(c.bv) ?? c.bv;
    return comments;
  }

  check(): void {
    const targets = this.pushUserIds;
    if (targets.length === 0) return;

    const date = localDate(this.now());
    if (date !== this.date) {
      this.date = date;
      this.sent = new Map();
    }

    // 只看**当天**的评论：seen.md 里积着历史记录，跨天/首次启动不能把旧的再刷一遍。
    const comments = this.readComments().filter((c) => c.time.startsWith(date));
    if (comments.length === 0) return;

    let changed = false;
    for (const uid of targets) {
      const seen = this.sent.get(uid) ?? new Set<string>();
      const fresh = comments.filter((c) => !seen.has(c.rpid));
      if (fresh.length === 0) continue;
      // 一次把本轮新评论并成一条发（少打扰），每条一段。
      const text = fresh.map((c) => buildCommentSummary(c)).join("\n\n");
      if (!this.send(uid, text)) continue;
      for (const c of fresh) seen.add(c.rpid);
      this.sent.set(uid, seen);
      changed = true;
      console.log(`[dafeiyu-qq] -> pushed B站评论 to ${uid} (新增 ${fresh.length} 条)`);
    }
    if (changed) this.persist();
  }

  start(): void {
    if (this.timer) return;
    this.check();
    this.timer = setInterval(() => this.check(), this.intervalMs);
    if (this.timer.unref) this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private loadState(): { date: string | null; sent: Array<[number, string[]]> } {
    try {
      if (!existsSync(this.statePath)) return { date: null, sent: [] };
      const j = JSON.parse(readFileSync(this.statePath, "utf-8")) as {
        date?: unknown;
        sent?: unknown;
      };
      const date = typeof j.date === "string" ? j.date : null;
      const sent: Array<[number, string[]]> = [];
      if (j.sent && typeof j.sent === "object") {
        for (const [k, v] of Object.entries(j.sent as Record<string, unknown>)) {
          const uid = Number(k);
          if (!Number.isInteger(uid) || !Array.isArray(v)) continue;
          sent.push([uid, v.filter((x): x is string => typeof x === "string")]);
        }
      }
      return { date, sent };
    } catch {
      return { date: null, sent: [] };
    }
  }

  private persist(): void {
    try {
      mkdirSync(dirname(this.statePath), { recursive: true });
      const sent = Object.fromEntries(
        [...this.sent].map(([uid, rpids]) => [String(uid), [...rpids]]),
      );
      writeFileSync(
        this.statePath,
        JSON.stringify({ date: this.date, sent }, null, 2),
        "utf-8",
      );
    } catch {
      /* best effort */
    }
  }
}
