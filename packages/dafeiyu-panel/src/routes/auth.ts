/**
 * 密码登录路由（浏览器入口）。
 *
 * 三条接口都是 `/api/*` 的**第四道闸豁免**：没登录的人才需要它们。
 * 前三道闸（Host / Sec-Fetch-Site / Origin）照旧，由 server 统一先过。
 *
 *   GET  /api/auth/state  → { needsSetup, authenticated }（不泄露任何密码信息）
 *   POST /api/auth/setup  → 首次设置密码（只在还没设过密码时可用），成功即登录
 *   POST /api/auth/login  → 密码登录，成功下发 HttpOnly + SameSite=Strict 会话 Cookie
 *   POST /api/auth/logout → 注销当前会话
 *
 * 登录失败按次数指数退避（1s 起、上限 30s），失败与成功都写审计；审计里不出现密码。
 */
import type { IncomingMessage } from "node:http";
import { resolve } from "node:path";
import type { PanelConfig } from "../config.js";
import { HttpError } from "../errors.js";
import { sendJson } from "../http.js";
import { checkRequest } from "../middleware/auth.js";
import { RateLimiter, readJsonObject } from "../middleware/limits.js";
import {
  clearedSessionCookie,
  sessionCookie,
  sessionIdFromCookie,
  type SessionStore,
} from "../middleware/session.js";
import type { AuditLog } from "../store/audit.js";
import {
  createCredential,
  normalizePassword,
  readCredential,
  verifyCredential,
  writeCredential,
} from "../store/credentials.js";
import type { Handler } from "./upstream.js";

export const LOGIN_MIN_INTERVAL_MS = 1_000;
export const LOGIN_MAX_BACKOFF_MS = 30_000;

/** 请求体只有 password 一个字段，4KB 绰绰有余。 */
const AUTH_BODY_MAX = 4 * 1024;

export interface AuthRoutes {
  state: Handler;
  setup: Handler;
  login: Handler;
  logout: Handler;
}

export function credentialsPath(config: PanelConfig): string {
  return config.credentialsFile ?? resolve(config.dataDir, "credentials.json");
}

export function authRoutes(
  config: PanelConfig,
  audit: AuditLog,
  sessions: SessionStore,
  limiter: RateLimiter = new RateLimiter(),
): AuthRoutes {
  const file = credentialsPath(config);
  /** 连续失败次数：决定下一次尝试的最短间隔。 */
  let failures = 0;
  /** setup 期间并发保护：避免两个请求各写一份凭据互相覆盖。 */
  let settingUp = false;

  async function record(action: string, target: string, result: string): Promise<void> {
    try {
      await audit.append({ actor: "owner", action, target, result });
    } catch (error) {
      console.error("[panel] 审计写入失败：", error);
    }
  }

  /** 当前请求是否已通过第四道闸（会话或 X-Panel-Token 任一即可）。 */
  function isAuthenticated(req: IncomingMessage): boolean {
    const sessionValid = sessions.verify(sessionIdFromCookie(req.headers.cookie));
    return checkRequest(req.headers, { token: config.token, port: config.port, sessionValid }).ok;
  }

  function readPassword(body: Record<string, unknown>): string {
    const extra = Object.keys(body).filter((key) => key !== "password");
    if (extra.length) throw new HttpError(400, `请求体只接受 password，不认识的字段：${extra.join(" / ")}`);
    return normalizePassword(body.password);
  }

  function throttleLogin(): void {
    const interval =
      failures === 0
        ? LOGIN_MIN_INTERVAL_MS
        : Math.min(LOGIN_MIN_INTERVAL_MS * 2 ** (failures - 1), LOGIN_MAX_BACKOFF_MS);
    if (limiter.check("auth.login", interval)) return;
    const waitSec = Math.max(1, Math.ceil(limiter.remaining("auth.login", interval) / 1000));
    throw new HttpError(429, `尝试过于频繁，请 ${waitSec} 秒后再试`);
  }

  const state: Handler = async (req, res) => {
    try {
      const credential = await readCredential(file);
      sendJson(res, 200, { ok: true, needsSetup: credential === null, authenticated: isAuthenticated(req) });
    } catch (error) {
      // 凭据文件损坏时不把页面卡死：如实报错，让人按提示删文件重设。
      const message = error instanceof HttpError ? error.message : "读取凭据文件失败";
      sendJson(res, 200, { ok: true, needsSetup: false, authenticated: isAuthenticated(req), error: message });
    }
  };

  const setup: Handler = async (req, res) => {
    if (settingUp) throw new HttpError(409, "正在设置密码，请稍候刷新");
    if (await readCredential(file)) {
      throw new HttpError(409, "密码已经设置过了；忘记密码请删掉 data/panel/credentials.json 后刷新重设");
    }
    const password = readPassword(await readJsonObject(req, AUTH_BODY_MAX));

    settingUp = true;
    try {
      await writeCredential(file, await createCredential(password));
    } finally {
      settingUp = false;
    }

    sessions.clear();
    failures = 0;
    limiter.reset();
    const session = sessions.create();
    await record("auth.setup", "password", "ok");
    sendJson(res, 200, { ok: true, authenticated: true, needsSetup: false }, { "Set-Cookie": sessionCookie(session.id) });
  };

  const login: Handler = async (req, res) => {
    throttleLogin();
    const password = readPassword(await readJsonObject(req, AUTH_BODY_MAX));

    const credential = await readCredential(file);
    if (!credential) throw new HttpError(409, "还没有设置密码，请先设置");

    if (!(await verifyCredential(credential, password))) {
      failures += 1;
      await record("auth.login", "password", `failure#${failures}`);
      throw new HttpError(401, "密码不对");
    }

    failures = 0;
    limiter.reset();
    const session = sessions.create();
    await record("auth.login", "password", "ok");
    sendJson(res, 200, { ok: true, authenticated: true, needsSetup: false }, { "Set-Cookie": sessionCookie(session.id) });
  };

  const logout: Handler = async (req, res) => {
    sessions.revoke(sessionIdFromCookie(req.headers.cookie));
    sendJson(res, 200, { ok: true }, { "Set-Cookie": clearedSessionCookie() });
  };

  return { state, setup, login, logout };
}