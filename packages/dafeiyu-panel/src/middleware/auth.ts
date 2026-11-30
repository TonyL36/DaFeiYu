/**
 * 面板入口鉴权（设计 §5 C1-C5）。
 *
 * 四道闸，任何一道不过即拒绝：
 *   1. Host 必须是回环名（127.0.0.1 / localhost / ::1），挡 DNS rebinding 的常见形态；
 *   2. Sec-Fetch-Site 不得为 cross-site；
 *   3. Origin 若存在必须在允许集合内（同源）；
 *   4. 身份凭据：密码登录会话（HttpOnly + SameSite=Strict Cookie）**或** X-Panel-Token 之一。
 *
 * 覆盖说明：设计原文「不依赖 Cookie」针对的是不加约束的会话 Cookie；改为密码登录后
 * 会话 Cookie 显式收紧（HttpOnly / SameSite=Strict / 仅回环），且前三道闸全部保留，
 * 因此 CSRF 面没有变大。仍不返回任何 CORS 响应头。
 */
import { timingSafeEqual } from "node:crypto";

const LOOPBACK_NAMES = new Set(["127.0.0.1", "localhost", "::1"]);

/** 从 Host 头里取出主机名（兼容 `127.0.0.1:8790` 与 `[::1]:8790`）。 */
export function hostnameOf(hostHeader: string | string[] | undefined): string | null {
  const raw = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader;
  if (!raw) return null;
  const value = raw.trim().toLowerCase();
  if (!value) return null;
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    if (end === -1) return null;
    return value.slice(1, end);
  }
  // 只可能有一个冒号（IPv4 / 主机名 + 端口）；IPv6 字面量必须带方括号，已在上面处理。
  const first = value.indexOf(":");
  const last = value.lastIndexOf(":");
  return first !== -1 && first === last ? value.slice(0, first) : value;
}

export function isLoopbackHost(hostHeader: string | string[] | undefined): boolean {
  const name = hostnameOf(hostHeader);
  return name !== null && LOOPBACK_NAMES.has(name);
}

export function allowedOrigins(port: number): string[] {
  return [`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`];
}

export interface AuthOptions {
  /** 兼容通路的请求头令牌；空串表示未配置。 */
  token: string;
  port: number;
  /** 由调用方从 Cookie 解析并校验过有效性的会话。 */
  sessionValid?: boolean;
}

/** 静态资源只需端口信息：浏览器首屏无法给 `<script src>` 带自定义头。 */
export interface OriginCheckOptions {
  port: number;
}

export type AuthResult = { ok: true; reason?: undefined } | { ok: false; status: number; reason: string };

function headerText(value: string | string[] | undefined): string {
  return String(Array.isArray(value) ? value[0] : value ?? "").trim();
}

/**
 * 前三道闸（Host / Sec-Fetch-Site / Origin）：不校验 token。
 * 静态资源用这一层；`/api/*` 必须再走 checkRequest 的第四道闸。
 */
export function checkOriginOnly(
  headers: Record<string, string | string[] | undefined>,
  options: OriginCheckOptions,
): AuthResult {
  if (!isLoopbackHost(headers.host)) {
    return { ok: false, status: 403, reason: "Host 不是回环地址" };
  }

  if (headerText(headers["sec-fetch-site"]).toLowerCase() === "cross-site") {
    return { ok: false, status: 403, reason: "拒绝跨站请求（Sec-Fetch-Site: cross-site）" };
  }

  const origin = headerText(headers.origin);
  if (origin && !allowedOrigins(options.port).includes(origin.toLowerCase())) {
    return { ok: false, status: 403, reason: "Origin 不被允许" };
  }

  return { ok: true };
}

function tokenEquals(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** 四道闸合计：checkOriginOnly + 会话或 token（任一通过即可）。 */
export function checkRequest(
  headers: Record<string, string | string[] | undefined>,
  options: AuthOptions,
): AuthResult {
  const origin = checkOriginOnly(headers, options);
  if (!origin.ok) return origin;

  if (options.sessionValid) return { ok: true };

  if (!options.token) {
    return { ok: false, status: 401, reason: "未登录（会话无效或已过期）" };
  }

  const provided = headerText(headers["x-panel-token"]);
  if (!provided || !tokenEquals(provided, options.token)) {
    return { ok: false, status: 401, reason: "未登录（会话无效，且缺少或错误的 X-Panel-Token）" };
  }

  return { ok: true };
}