/**
 * 本地分类归档。
 * ============================================================================
 * 需求：把「推送内容」和「QQ 内容」在本机集中留档，并按类别放进子目录。
 *
 *   <root>/
 *     chats/qq/<日期>.md          QQ 聊天记录（易读）
 *     chats/bilibili/<日期>.md    B站私信往来
 *     pushes/qq/<日期>.md         QQ 推送正文
 *     pushes/bilibili/<日期>.md   B站私信推送正文
 *     reports/bilibili/<日期>.md  B站日报快照
 *     sources/<日期>.jsonl        搜索结果来源
 *     deliveries/<日期>.jsonl     投递结果
 *
 * 三条硬约束：
 *   1. **不落凭证**：命中 sessdata / bili_jct / api key 等模式时拒绝写入。
 *   2. **不抛异常**：归档失败只返回 false，绝不把聊天/推送链路带崩。
 *   3. **区分「已交给连接」和「平台确认」**：deliveries 里 accepted ≠ sent。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type ArchiveChannel = "qq" | "bilibili";

/** 投递结果。accepted=已交给连接发送；sent=平台确认；failed=明确失败；unknown=状态未知。 */
export type DeliveryStatus = "accepted" | "sent" | "failed" | "unknown";

export interface DeliveryRecord {
  channel: ArchiveChannel;
  /** 收件人（QQ 号 / B站 UID）。 */
  to: string;
  /** 内容类型，如「日报」「私信」「回复」。 */
  kind: string;
  status: DeliveryStatus;
  detail?: string;
}

export interface SourceRecord {
  kind: "search" | "web";
  url: string;
  title?: string;
}

export interface ArchiveOptions {
  root: string;
  /** 可注入时钟，便于测试。 */
  now?: () => Date;
}

/** 凭证/密钥兜底：命中则拒绝写入归档。 */
const SENSITIVE = /(sessdata|bili_jct|dedeuserid|buvid3|api[_-]?key|authorization\s*[:=]\s*bearer|sk-[A-Za-z0-9]{16,})/i;

export function isSensitive(text: string): boolean {
  return SENSITIVE.test(String(text ?? ""));
}

/** 本地日期 `YYYY-MM-DD`。 */
function localDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** 本地时间 `HH:MM`。 */
function clock(d: Date): string {
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export class Archive {
  private readonly root: string;
  private readonly now: () => Date;

  constructor(options: ArchiveOptions) {
    this.root = options.root;
    this.now = options.now ?? (() => new Date());
  }

  /** 追加一行聊天记录；命中敏感词或写失败时返回 false。 */
  appendChat(channel: ArchiveChannel, role: "user" | "assistant", who: string, text: string): boolean {
    const body = String(text ?? "").trim();
    if (!body) return false;
    const label = role === "user" ? who : `大肥鱼`;
    return this.appendLine(this.path("chats", channel), `[${clock(this.now())}] ${label}：${body}`);
  }

  /** 追加一段推送正文。 */
  appendPush(channel: ArchiveChannel, text: string): boolean {
    const body = String(text ?? "").trim();
    if (!body) return false;
    return this.appendLine(this.path("pushes", channel), `— ${clock(this.now())} —\n${body}\n`);
  }

  /** 覆盖式写入 B站日报快照（保留最新一份）。 */
  snapshotReport(text: string): boolean {
    const body = String(text ?? "");
    if (!body.trim()) return false;
    return this.write(this.path("reports", "bilibili"), body);
  }

  /** 记录一条投递结果。 */
  recordDelivery(record: DeliveryRecord): boolean {
    const line = JSON.stringify({ at: this.now().toISOString(), ...record });
    return this.appendLine(this.jsonlPath("deliveries"), line);
  }

  /** 记录一条搜索来源。 */
  recordSource(record: SourceRecord): boolean {
    const line = JSON.stringify({ at: this.now().toISOString(), ...record });
    return this.appendLine(this.jsonlPath("sources"), line);
  }

  /** 归档根目录（状态输出用）。 */
  get base(): string {
    return this.root;
  }

  private path(kind: string, channel: string): string {
    return join(this.root, kind, channel, `${localDate(this.now())}.md`);
  }

  private jsonlPath(kind: string): string {
    return join(this.root, kind, `${localDate(this.now())}.jsonl`);
  }

  private appendLine(file: string, line: string): boolean {
    if (isSensitive(line)) return false;
    try {
      mkdirSync(dirname(file), { recursive: true });
      appendFileSync(file, line.endsWith("\n") ? line : `${line}\n`, "utf-8");
      return true;
    } catch {
      return false;
    }
  }

  private write(file: string, body: string): boolean {
    if (isSensitive(body)) return false;
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, body, "utf-8");
      return true;
    } catch {
      return false;
    }
  }
}

/** 读取归档文件（测试 / 状态检查用）。返回 null 表示不存在。 */
export function readArchiveFile(file: string): string | null {
  if (!existsSync(file)) return null;
  try {
    return readFileSync(file, "utf-8");
  } catch {
    return null;
  }
}
