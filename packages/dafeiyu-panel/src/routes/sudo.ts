/**
 * 二次密码票签发：`POST /api/auth/sudo`（设计 §4.2）。
 *
 * - 与密码登录同款的失败指数退避（1s 起、上限 30s），失败与成功都写审计；
 * - 票只签给**已登录**的会话（或 `X-Panel-Token` 兼容通路），未登录 → 401；
 * - `{ password }` 换一张新票；`{ renew: true }` + 旧票（`X-Panel-Sudo` 头）续签，不再要密码；
 * - 审计里只出现成败与失败序号，**不出现密码**。
 */
import type { IncomingMessage } from "node:http";
import type { PanelConfig } from "../config.js";
import { HttpError } from "../errors.js";
import { sendJson } from "../http.js";
import { checkRequest } from "../middleware/auth.js";
import { RateLimiter, readJsonObject } from "../middleware/limits.js";
import { sessionIdFromCookie, type SessionStore } from "../middleware/session.js";
import type { AuditLog } from "../store/audit.js";
import { normalizePassword, readCredential, verifyCredential } from "../store/credentials.js";
import { SUDO_HEADER, SUDO_TTL_MS, type SudoStore } from "../store/sudo.js";
import { credentialsPath } from "./auth.js";
import type { Handler } from "./upstream.js";

export const SUDO_MIN_INTERVAL_MS = 1_000;
export const SUDO_MAX_BACKOFF_MS = 30_000;

/** 请求体只有 password / renew 两个字段，4KB 绰绰有余。 */
const SUDO_BODY_MAX = 4 * 1024;

/**
 * 兼容通路的票主：没有会话 Cookie、靠 `X-Panel-Token` 进来的请求归到同一个票主。
 * 「票绑定会话」的语义对 token 通路等价于「绑定本面板令牌」。
 */
export const TOKEN_OWNER = "__panel-token__";

function headerText(value: string | string[] | undefined): string {
  return String(Array.isArray(value) ? value[0] : value ?? "").trim();
}

export interface SudoRoutes {
  issue: Handler;
}

export function sudoRoutes(
  config: PanelConfig,
  audit: AuditLog,
  sessions: SessionStore,
  sudo: SudoStore,
  limiter: RateLimiter = new RateLimiter(),
): SudoRoutes {
  const file = credentialsPath(config);
  /** 连续失败次数：决定下一次尝试的最短间隔。 */
  let failures = 0;

  async function record(result: string): Promise<void> {
    try {
      await audit.append({ actor: "owner", action: "auth.sudo", target: "password", result });
    } catch (error) {
      console.error("[panel] 审计写入失败：", error);
    }
  }

  /** 当前请求的票主；未登录返回 null。 */
  function ownerOf(req: IncomingMessage): string | null {
    const sid = sessionIdFromCookie(req.headers.cookie);
    if (sid && sessions.verify(sid)) return sid;
    const ok = checkRequest(req.headers, { token: config.token, port: config.port, sessionValid: false }).ok;
    return ok ? TOKEN_OWNER : null;
  }

  function throttle(): void {
    const interval =
      failures === 0
        ? SUDO_MIN_INTERVAL_MS
        : Math.min(SUDO_MIN_INTERVAL_MS * 2 ** (failures - 1), SUDO_MAX_BACKOFF_MS);
    if (limiter.check("auth.sudo", interval)) return;
    const waitSec = Math.max(1, Math.ceil(limiter.remaining("auth.sudo", interval) / 1000));
    throw new HttpError(429, `尝试过于频繁，请 ${waitSec} 秒后再试`);
  }

  const issue: Handler = async (req, res) => {
    const owner = ownerOf(req);
    if (!owner) throw new HttpError(401, "请先登录面板再取 sudo 票");

    const body = await readJsonObject(req, SUDO_BODY_MAX);
    const extra = Object.keys(body).filter((key) => key !== "password" && key !== "renew");
    if (extra.length) throw new HttpError(400, `请求体只接受 password / renew，不认识的字段：${extra.join(" / ")}`);

    if (body.renew === true) {
      const next = sudo.renew(headerText(req.headers[SUDO_HEADER]), owner);
      if (!next) throw new HttpError(403, "旧 sudo 票已失效或不是本会话签发的，请重新输入密码");
      await record("renew");
      sendJson(res, 200, { ok: true, ticket: next.id, expiresAt: new Date(next.expiresAt).toISOString() });
      return;
    }

    throttle();
    const password = normalizePassword(body.password);

    const credential = await readCredential(file);
    if (!credential) throw new HttpError(409, "还没有设置面板密码，请先设置");

    if (!(await verifyCredential(credential, password))) {
      failures += 1;
      await record(`failure#${failures}`);
      throw new HttpError(401, "密码不对");
    }

    failures = 0;
    limiter.reset();
    const ticket = sudo.issue(owner);
    await record("ok");
    sendJson(res, 200, {
      ok: true,
      ticket: ticket.id,
      expiresAt: new Date(ticket.expiresAt).toISOString(),
      ttlSec: Math.floor(SUDO_TTL_MS / 1000),
    });
  };

  return { issue };
}
