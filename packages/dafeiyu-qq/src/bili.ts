import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** One video entry picked by the `dsh-bili-scroll` duty round. */
export interface BiliPick {
  bv: string;
  title: string;
  url: string;
  /** 档位（值得看 / 可以看），报告里可能没有。 */
  tier?: string;
  /** UP 主，报告里可能没有。 */
  up?: string;
  /** 「为什么值得」＝推送理由（正文）。 */
  why?: string;
  /** 「一句话 / 我的看法」＝短评，推送时的收尾一句。 */
  take?: string;
}

export interface BiliReporterOptions {
  /** Directory holding the daily reports, e.g. `<DSH_HOME>/bili-duty/out`. */
  reportDir: string;
  /** QQ users to push the report to（去重后逐个推送，空数组 = 不推送）。 */
  pushUserIds: number[];
  /** Poll interval in ms (default 60s). */
  intervalMs?: number;
  /** Send callback (usually QQAdapter.sendPrivate). Returns false when offline. */
  send: (userId: number, text: string) => boolean;
  /** Where to persist the per-target, per-BV push accounting. */
  statePath?: string;
  /** Injectable clock (for tests). */
  now?: () => Date;
}

/** Local-date string `YYYY-MM-DD`. */
export function localDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * Parse a `dsh-bili-scroll` daily report and extract the picked videos.
 * Report format (per entry) —— 各轮次写法有出入，两种都收：
 *   ① `### BV1xxxxxxxxx` + `- 标题：…` / `- **档位**：…` / `- 为什么值得：…` / `- 我的看法：…`
 *   ② `### BV1xxxxxxxxx` + 正文首行即标题 / `UP：…` / `链接：…` / `**档位**：…` / `为什么值得：…` / `一句话：…`
 * 带不带前导 `-`、有没有 `标题：` 前缀都可以；标题取不到时退回 BV 号。
 */
export function parseReport(markdown: string): BiliPick[] {
  const picks: BiliPick[] = [];
  const seen = new Set<string>();
  const lines = markdown.split(/\r?\n/);
  let current: BiliPick | null = null;
  /** 刚开了一个条目、还没定标题 ⇒ 允许把下一行正文当标题。 */
  let awaitingTitle = false;

  const flush = () => {
    if (current && !seen.has(current.bv)) {
      seen.add(current.bv);
      picks.push(current);
    }
    current = null;
  };

  for (const line of lines) {
    const head = line.match(/^###\s+(BV[0-9A-Za-z]+)\s*$/);
    if (head) {
      flush();
      const bv = head[1];
      current = { bv, title: bv, url: `https://www.bilibili.com/video/${bv}` };
      awaitingTitle = true;
      continue;
    }
    if (!current) continue;
    const t = line.trim();
    if (!t || t === "---") continue;

    const title = t.match(/^-?\s*标题[：:]\s*(.+)$/);
    if (title) {
      current.title = title[1].trim();
      awaitingTitle = false;
      continue;
    }
    const tier = t.match(/^-?\s*\*{0,2}档位\*{0,2}[：:]\s*(.+)$/);
    if (tier) {
      current.tier = tier[1].trim();
      continue;
    }
    const why = t.match(/^-?\s*(?:为什么值得|为什么推给你)[：:]\s*(.+)$/);
    if (why) {
      current.why = why[1].trim();
      continue;
    }
    const take = t.match(/^-?\s*(?:一句话|我的看法)[：:]\s*(.+)$/);
    if (take) {
      current.take = take[1].trim();
      continue;
    }
    const up = t.match(/^-?\s*UP[：:]\s*(.+)$/);
    if (up) {
      current.up = up[1].split(/[｜|]/)[0].trim();
      continue;
    }
    const link = t.match(/链接[：:]\s*(https?:\/\/\S+)/);
    if (link) {
      current.url = link[1].trim();
      continue;
    }
    // 认不出的行：只有「标题还没定」时才当标题用，且行首不能是已知字段名。
    if (awaitingTitle && !/^-?\s*(?:标题|UP|链接|播放|播放量|档位|为什么值得|为什么推给你|一句话|我的看法|字幕|时长)\s*[：:]/.test(t)) {
      current.title = t;
      awaitingTitle = false;
    }
  }
  flush();
  return picks;
}

/**
 * Build a short, QQ-friendly summary of a day's report.
 * 像 B 站私信那样一条条说清楚「这是啥片子、为什么推给你」，而不是甩一串 BV 号。
 */
export function buildSummary(
  date: string,
  picks: BiliPick[],
  opts: { verb?: string } = {},
): string {
  if (picks.length === 0) {
    return `大肥鱼 · B站日报 ${date}\n今天没捞到新的，海面挺平静。`;
  }
  const head = `大肥鱼 · B站日报 ${date}\n今天${opts.verb ?? "挑了"} ${picks.length} 条，挨个说说为什么推给你：\n`;
  const body = picks
    .map((p, i) => {
      const tag = [p.tier, p.up ? `UP ${p.up}` : ""].filter(Boolean).join(" · ");
      const block = [`${i + 1}. ${p.title}${tag ? `（${tag}）` : ""}`];
      if (p.why) block.push(`为什么推给你：${p.why}`);
      if (p.take) block.push(`我的一句话：${p.take}`);
      block.push(p.url);
      return block.join("\n");
    })
    .join("\n\n");
  return `${head}\n${body}\n\n想细看哪条，回我「B站日报」就行。`;
}

/**
 * Watches the daily Bilibili report file and pushes **新挑中的视频** to QQ。
 *
 * 逐目标、按 BV 增量记账（`sent`）：只发报告里出现、且该目标没推过的条目。
 * 报告被追加改写（值班多轮 + 宿主评论复核）时旧条目不会重推；某个目标离线只补它自己。
 * 跨天（日期变了）清零记账。
 */
export class BiliReporter {
  private readonly reportDir: string;
  private readonly pushUserIds: number[];
  private readonly intervalMs: number;
  private readonly send: (userId: number, text: string) => boolean;
  private readonly statePath: string;
  private readonly now: () => Date;
  private timer: NodeJS.Timeout | null = null;
  /** `sent` 归属的日期；跨天时清空记账。 */
  private date: string | null = null;
  /** 每个目标已经推过的 BV（增量去重）。 */
  private sent: Map<number, Set<string>>;

  constructor(options: BiliReporterOptions) {
    this.reportDir = options.reportDir;
    this.pushUserIds = [...new Set(options.pushUserIds)];
    this.intervalMs = options.intervalMs ?? 60_000;
    this.send = options.send;
    this.statePath =
      options.statePath ?? join(__dirname, "..", ".state", "bili-pushed.json");
    this.now = options.now ?? (() => new Date());
    const state = this.loadState();
    this.date = state.date;
    this.sent = new Map(state.sent.map(([uid, bvs]) => [uid, new Set(bvs)]));
  }

  /** Current report file path for today. */
  reportPath(): string {
    return join(this.reportDir, `${localDate(this.now())}.md`);
  }

  /** Read + parse today's report. Returns [] if the file is absent. */
  readPicks(): BiliPick[] {
    const path = this.reportPath();
    if (!existsSync(path)) return [];
    try {
      return parseReport(readFileSync(path, "utf-8"));
    } catch {
      return [];
    }
  }

  /** One polling tick: 只把「该目标还没推过的新条目」推出去。 */
  check(): void {
    const targets = this.pushUserIds;
    if (targets.length === 0) return;

    const path = this.reportPath();
    if (!existsSync(path)) return;
    let content: string;
    try {
      content = readFileSync(path, "utf-8");
    } catch {
      return;
    }

    const date = localDate(this.now());
    if (date !== this.date) {
      // 跨天：记账清零（新一天的日报重新开始）。
      this.date = date;
      this.sent = new Map();
    }

    const picks = parseReport(content);
    if (picks.length === 0) return; // 占位报告：没有可推内容

    let changed = false;
    for (const uid of targets) {
      const seen = this.sent.get(uid) ?? new Set<string>();
      const fresh = picks.filter((p) => !seen.has(p.bv));
      if (fresh.length === 0) continue; // 该目标没有新条目
      const text = buildSummary(date, fresh, { verb: "新增" });
      if (!this.send(uid, text)) continue; // 离线：不记账，下个周期单独重试
      for (const p of fresh) seen.add(p.bv);
      this.sent.set(uid, seen);
      changed = true;
      console.log(`[dafeiyu-qq] -> pushed B站日报 to ${uid} (新增 ${fresh.length} 条)`);
    }
    if (changed) this.persist();
  }

  /** Start periodic polling. */
  start(): void {
    if (this.timer) return;
    this.check(); // 立即检查一次，避免首次推送要等一个轮询周期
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
      // 旧格式 { hash, delivered }：没有 date/sent ⇒ 按「全新一天」处理，最多补推一次。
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
        [...this.sent].map(([uid, bvs]) => [String(uid), [...bvs]]),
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
