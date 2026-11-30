/**
 * 输入限流与长度上限（设计 §5 C10/C11）。
 *
 * P0 只落三件地基：请求体大小上限、JSON 解析白名单（必须是对象）、按 key 的最小调用间隔。
 * 扫码轮询间隔与 /run 冷却在 P2/P3 复用同一个 RateLimiter。
 */
import type { IncomingMessage } from "node:http";
import { HttpError } from "../errors.js";

/** 面板 JSON 单次请求体上限（画像补充文本 ≤200 字，留足余量）。 */
export const DEFAULT_MAX_BODY_BYTES = 64 * 1024;

/** URL 长度上限，超长直接拒。 */
export const MAX_URL_LENGTH = 512;

/** 读请求体并强制大小上限；超限抛 400（不静默截断）。 */
export async function readBody(
  req: IncomingMessage,
  maxBytes: number = DEFAULT_MAX_BODY_BYTES,
): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxBytes) {
      throw new HttpError(400, `请求体超过上限（${maxBytes} 字节）`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** 读 JSON 对象；空体 / 非对象 / 非法 JSON 一律 400。 */
export async function readJsonObject(
  req: IncomingMessage,
  maxBytes: number = DEFAULT_MAX_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const text = (await readBody(req, maxBytes)).trim();
  if (!text) throw new HttpError(400, "请求体不能为空");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, "请求体不是合法 JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "请求体必须是 JSON 对象");
  }
  return parsed as Record<string, unknown>;
}

/** 按 key 记账的最小间隔限流（单进程内，P0 够用）。 */
export class RateLimiter {
  private readonly last = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  /** 未到间隔返回 false；放行时刷新窗口。 */
  check(key: string, minIntervalMs: number): boolean {
    const t = this.now();
    const prev = this.last.get(key);
    if (prev !== undefined && t - prev < minIntervalMs) return false;
    this.last.set(key, t);
    return true;
  }

  /** 距离下一次放行还需多少毫秒（0 表示现在可以）。 */
  remaining(key: string, minIntervalMs: number): number {
    const prev = this.last.get(key);
    if (prev === undefined) return 0;
    return Math.max(0, minIntervalMs - (this.now() - prev));
  }

  reset(): void {
    this.last.clear();
  }
}

/**
 * 请求路径安全检查（设计 C14 / U2 的地基部分）。
 * P0 没有文件参数，但仍挡住穿越形态，避免后续路由误用。
 */
export function assertSafePathname(pathname: string): void {
  if (!pathname.startsWith("/")) throw new HttpError(400, "非法请求路径");
  if (pathname.length > MAX_URL_LENGTH) throw new HttpError(400, "请求路径过长");
  if (pathname.includes("..") || pathname.includes("\\") || pathname.includes("\0")) {
    throw new HttpError(400, "请求路径含非法片段");
  }
  if (/%(2e|2f|5c)/i.test(pathname)) {
    throw new HttpError(400, "请求路径含编码后的非法片段");
  }
}