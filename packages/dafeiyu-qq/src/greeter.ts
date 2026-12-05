/**
 * 早安问候调度：每天固定时段（默认 9 点前后）给指定 QQ 好友发一句可爱的早安。
 *
 * 与 DSH 的 schedule 存储解耦：这是「每天都来一次」的常驻任务，收件人是具体好友
 * （不是主人），且内容每次用模型现写、不重复。状态落 `data/qq/greeting-state.json`，
 * 一天只发一次；发失败不清状态，下个 tick 重试。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";

export interface GreetingConfig {
  enabled: boolean;
  /** 收件人 QQ 号。 */
  to: number;
  /** 几点开始（本地时间 0-23）。 */
  hour: number;
  /** 从 hour 起，多少分钟内允许发（默认 59 = 9:00-9:59 内发一次）。 */
  windowMinutes: number;
  /** 交给模型写问候的提示词。 */
  prompt: string;
}

export const DEFAULT_GREETING_PROMPT =
  "你是「大肥鱼」，一条鲸鱼娘。给QQ好友发一句可爱的早安问候。纯文本，一两句话，俏皮可爱一点，自称偶尔可以用「本鱼」，不要 markdown，不要表情包标记，不要重复客套话。";

export function defaultConfig(): GreetingConfig {
  return {
    enabled: false,
    to: 0,
    hour: 9,
    windowMinutes: 59,
    prompt: DEFAULT_GREETING_PROMPT,
  };
}

function localDate(now: Date): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export class Greeter {
  private config: GreetingConfig;
  private lastSentDate: string;

  constructor(
    private readonly configFile: string,
    private readonly stateFile: string,
    private readonly compose: (prompt: string) => Promise<string>,
    private readonly send: (to: number, text: string) => boolean,
  ) {
    this.config = this.loadConfig();
    this.lastSentDate = this.loadState();
  }

  private loadConfig(): GreetingConfig {
    const base = defaultConfig();
    try {
      if (!existsSync(this.configFile)) return base;
      const raw = JSON.parse(readFileSync(this.configFile, "utf8")) as Partial<GreetingConfig>;
      return {
        enabled: raw.enabled === true,
        to: Number.isInteger(raw.to) ? (raw.to as number) : 0,
        hour: Number.isInteger(raw.hour) && (raw.hour as number) >= 0 && (raw.hour as number) <= 23 ? (raw.hour as number) : base.hour,
        windowMinutes: Number.isInteger(raw.windowMinutes) && (raw.windowMinutes as number) > 0 ? (raw.windowMinutes as number) : base.windowMinutes,
        prompt: typeof raw.prompt === "string" && raw.prompt.trim() ? raw.prompt : base.prompt,
      };
    } catch {
      return base;
    }
  }

  private loadState(): string {
    try {
      if (!existsSync(this.stateFile)) return "";
      const raw = JSON.parse(readFileSync(this.stateFile, "utf8")) as { date?: string };
      return typeof raw.date === "string" ? raw.date : "";
    } catch {
      return "";
    }
  }

  private saveState(date: string): void {
    try {
      writeFileSync(this.stateFile, JSON.stringify({ date }, null, 2) + "\n", "utf8");
    } catch (err) {
      console.error("[dafeiyu-qq] 早安问候：写状态失败：", err);
    }
  }

  get ready(): boolean {
    return this.config.enabled && this.config.to > 0;
  }

  get target(): number {
    return this.config.to;
  }

  isDue(now: Date = new Date()): boolean {
    if (!this.ready) return false;
    const h = now.getHours();
    const endHour = this.config.hour + Math.floor(this.config.windowMinutes / 60);
    if (h < this.config.hour || h > endHour) return false;
    return this.lastSentDate !== localDate(now);
  }

  /** 到点就现写一句、发给好友；发成功才记状态，失败下轮重试。 */
  async tick(now: Date = new Date()): Promise<boolean> {
    if (!this.isDue(now)) return false;
    try {
      const text = (await this.compose(this.config.prompt)).trim();
      if (!text) return false;
      const ok = this.send(this.config.to, text);
      if (ok) {
        this.lastSentDate = localDate(now);
        this.saveState(this.lastSentDate);
        // eslint-disable-next-line no-console
        console.log(`[dafeiyu-qq] 早安问候 -> ${this.config.to}：${text.slice(0, 60)}`);
        return true;
      }
      return false;
    } catch (err) {
      console.error("[dafeiyu-qq] 早安问候失败：", err);
      return false;
    }
  }
}
