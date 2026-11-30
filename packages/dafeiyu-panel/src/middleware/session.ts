/**
 * 浏览器会话（密码登录成功后签发）。
 *
 * 取舍（覆盖设计 §5 C4「不依赖 Cookie」的部分表述）：
 *   - 会话只放在本进程内存里，重启即失效，不落盘；
 *   - Cookie 显式收紧为 `HttpOnly; SameSite=Strict; Path=/`，回环 http 下无法加 `Secure`；
 *   - **前三道闸（Host / Sec-Fetch-Site / Origin）照旧全部保留**，Cookie 只是第四道闸的等价物之一。
 */
import { randomBytes } from "node:crypto";

export const SESSION_COOKIE = "dfy_panel_sid";

/** 12 小时；过期后需重新输密码。 */
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

/** 32 字节随机串的 base64url 形态：43 个字符，只含 [A-Za-z0-9_-]。 */
const SESSION_ID = /^[A-Za-z0-9_-]{20,128}$/;

export interface Session {
  id: string;
  expiresAt: number;
}

export class SessionStore {
  private readonly sessions = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  create(): Session {
    const id = randomBytes(32).toString("base64url");
    const expiresAt = this.now() + SESSION_TTL_MS;
    this.sessions.set(id, expiresAt);
    return { id, expiresAt };
  }

  /** 有效即 true；顺带清掉已过期的条目。 */
  verify(id: string | null | undefined): boolean {
    if (!id) return false;
    const expiresAt = this.sessions.get(id);
    if (expiresAt === undefined) return false;
    if (expiresAt <= this.now()) {
      this.sessions.delete(id);
      return false;
    }
    return true;
  }

  revoke(id: string | null | undefined): void {
    if (id) this.sessions.delete(id);
  }

  clear(): void {
    this.sessions.clear();
  }

  get size(): number {
    return this.sessions.size;
  }
}

/** 从 Cookie 头里取出会话 id；形态不对一律当没有。 */
export function sessionIdFromCookie(header: string | string[] | undefined): string | null {
  const raw = Array.isArray(header) ? header.join(";") : String(header ?? "");
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== SESSION_COOKIE) continue;
    const value = part.slice(eq + 1).trim();
    return SESSION_ID.test(value) ? value : null;
  }
  return null;
}

export function sessionCookie(id: string): string {
  return `${SESSION_COOKIE}=${id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`;
}

export function clearedSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
}