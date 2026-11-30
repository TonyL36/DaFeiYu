/**
 * 二次密码票（sudo，设计 §2 S7）。
 *
 * - 票只落在本进程内存，重启即失效，**不落盘**；
 * - 票绑定签发它的面板会话（或 `X-Panel-Token` 兼容通路的固定票主），别的会话拿到 id 也用不了；
 * - TTL 5 分钟；**单次使用**：`consume` 校验通过后立即销毁，一次授权只换一次敏感写；
 * - 会话注销时 `revoke(sessionId)` 一并清票，避免退出后残留授权。
 */
import { randomBytes } from "node:crypto";

/** 敏感写请求头：带着票的那一栏。 */
export const SUDO_HEADER = "x-panel-sudo";

/** 票有效期（设计 §2 S7 要求 ≤ 5 分钟）。 */
export const SUDO_TTL_MS = 5 * 60 * 1000;

/** 32 字节随机串的 base64url 形态：43 个字符，只含 [A-Za-z0-9_-]。 */
const SUDO_ID = /^[A-Za-z0-9_-]{20,128}$/;

export interface SudoTicket {
  id: string;
  expiresAt: number;
}

interface Entry {
  sessionId: string;
  expiresAt: number;
}

export class SudoStore {
  private readonly tickets = new Map<string, Entry>();

  constructor(private readonly now: () => number = Date.now) {}

  issue(sessionId: string): SudoTicket {
    const id = randomBytes(32).toString("base64url");
    const expiresAt = this.now() + SUDO_TTL_MS;
    this.tickets.set(id, { sessionId, expiresAt });
    return { id, expiresAt };
  }

  /** 单次使用：通过即销毁；过期条目顺手清掉。 */
  consume(id: string | null | undefined, sessionId: string): boolean {
    if (!this.lookup(id, sessionId)) return false;
    this.tickets.delete(id as string);
    return true;
  }

  /**
   * 续签：票仍有效且同属一个会话时，作废旧票、换一张新的（设计 §2 S7「单次使用后可续」）。
   * 这样一次密码确认可以在票期内连续做几次敏感写，而不必反复输密码。
   */
  renew(id: string | null | undefined, sessionId: string): SudoTicket | null {
    if (!this.lookup(id, sessionId)) return null;
    this.tickets.delete(id as string);
    return this.issue(sessionId);
  }

  revoke(sessionId: string): void {
    for (const [id, entry] of this.tickets) {
      if (entry.sessionId === sessionId) this.tickets.delete(id);
    }
  }

  clear(): void {
    this.tickets.clear();
  }

  get size(): number {
    return this.tickets.size;
  }

  private lookup(id: string | null | undefined, sessionId: string): Entry | null {
    if (!id || !SUDO_ID.test(id)) return null;
    const entry = this.tickets.get(id);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.tickets.delete(id);
      return null;
    }
    return entry.sessionId === sessionId ? entry : null;
  }
}
