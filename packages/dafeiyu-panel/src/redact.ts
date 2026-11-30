/**
 * 脱敏（设计 §5 C13 / §13）。
 *
 * 复用 dafeiyu-qq archive.ts 的 SENSITIVE 判定口径，保证两处对「什么算凭证」认识一致。
 * 面板服务端永不回显凭证；这里只是兜底：任何要返回给浏览器或写日志的文本都先过一遍。
 */

/**
 * 与 packages/dafeiyu-qq/src/archive.ts 保持一致（非全局版，供布尔判定）。
 * `rkey` 是 QQ 图片/文件下载链接里的临时凭证（实测出现在 NapCat 日志的 download URL 中）。
 */
const SENSITIVE = /(sessdata|bili_jct|dedeuserid|buvid3|api[_-]?key|rkey|authorization\s*[:=]\s*bearer|sk-[A-Za-z0-9]{16,})/i;

export const REDACTED = "[已脱敏]";

/** `sessdata=abc123` / `bili_jct: xxx` / `rkey=xxx` 这类键值对：连同值一起遮盖。 */
const SECRET_PAIR = /(sessdata|bili_jct|dedeuserid|buvid3|api[_-]?key|rkey)(\s*[:=]\s*)[^\s;&,]+/gi;

/** `Authorization: Bearer xxx` */
const BEARER_VALUE = /(authorization\s*[:=]\s*bearer\s+)\S+/gi;

/** `sk-xxxxx` 形式的密钥。 */
const SK_VALUE = /sk-[A-Za-z0-9]{16,}/g;

export function isSensitive(text: unknown): boolean {
  return SENSITIVE.test(String(text ?? ""));
}

/** 把命中的敏感键值整体替换成占位符（键名保留，值被遮盖）。 */
export function redact(text: unknown): string {
  return String(text ?? "")
    .replace(BEARER_VALUE, `$1${REDACTED}`)
    .replace(SECRET_PAIR, `$1$2${REDACTED}`)
    .replace(SK_VALUE, REDACTED);
}

/** 递归脱敏：所有字符串值过 redact，键名保持不变。 */
export function redactDeep(value: unknown): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = redactDeep(v);
    return out;
  }
  return value;
}

/** 单行最大字符数：NapCat debug 行（RawMessage 全量 JSON）可达数万字符。 */
export const MAX_LINE_CHARS = 2000;

/**
 * 日志行处理：先截断再脱敏。
 *
 * 顺序有意为之——先截断可保证被切断的凭证值仍在 `key=value` 形态内被整体遮盖，
 * 不会因为脱敏后才截断而残留半截明文。
 */
export function redactLine(line: unknown, max: number = MAX_LINE_CHARS): string {
  const text = String(line ?? "");
  if (text.length <= max) return redact(text);
  return `${redact(text.slice(0, max))}…[截断，原长 ${text.length}]`;
}