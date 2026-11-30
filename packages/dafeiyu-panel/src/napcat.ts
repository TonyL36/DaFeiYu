/**
 * NapCat WebUI 客户端（QQ 一键重登的唯一出站口，设计 §9 R-3 的落地方案）。
 *
 * 实测结论（本机 6099 端口）：NapCat WebUI 有可编程登录接口，面板不必接管管理面：
 *   - `POST /api/auth/login { hash: sha256(webuiToken + ".napcat") }` → `{ code: 0, data: { Credential } }`
 *   - 之后所有请求带 `Authorization: Bearer <Credential>`，响应统一 `{ code, data, message }`（0 成功、-1 失败）
 *
 * 硬约束：
 *   - 出站只走 `loopbackFetch("napcat", ...)`（白名单里的 `127.0.0.1:6099`）；
 *   - WebUI 令牌只在本模块内存里用，**不回显、不落盘、不进审计**；
 *   - Credential 失效（HTTP 401）时自动重登一次，不把「凭据过期」误报成「QQ 没登录」。
 */
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { PanelConfig } from "./config.js";
import { loopbackFetch } from "./loopback.js";
import { redactDeep } from "./redact.js";

export const NAPCAT_AUTH_PATH = "/api/auth/login";
export const NAPCAT_STATUS_PATH = "/api/QQLogin/CheckLoginStatus";
export const NAPCAT_QRCODE_PATH = "/api/QQLogin/GetQQLoginQrcode";
export const NAPCAT_REFRESH_PATH = "/api/QQLogin/RefreshQRcode";
export const NAPCAT_QUICK_LIST_PATH = "/api/QQLogin/GetQuickLoginListNew";
export const NAPCAT_QUICK_SET_PATH = "/api/QQLogin/SetQuickLogin";

/** 默认从仓库里的 NapCat 配置读 WebUI 令牌。 */
const DEFAULT_WEBUI_CONFIG = "napcat-shell/config/webui.json";
/** NapCat 生成二维码时会落这张 PNG（服务端 core 的 onQRCodeGetPicture 回调里写）。 */
const DEFAULT_QRCODE_FILE = "napcat-shell/cache/qrcode.png";

/** 二维码图片上限，超过就不往响应里塞。 */
const QRCODE_MAX_BYTES = 1024 * 1024;

export interface NapCatResult {
  /** `code === 0` 且 HTTP 2xx 才算成功。 */
  ok: boolean;
  reachable: boolean;
  /** 面板侧读不到 WebUI 令牌时为 false（根本没发出请求）。 */
  configured: boolean;
  upstreamStatus?: number;
  data?: unknown;
  /** NapCat 的 message 字段（失败时的原因）。 */
  message?: string;
  error?: string;
  at: string;
}

export interface QrcodeSnapshot {
  dataUrl: string;
  at: string;
}

export interface NapCatClient {
  call(path: string, body?: Record<string, unknown>): Promise<NapCatResult>;
  /** 读 NapCat 写下的二维码 PNG；没有/读不到返回 null。 */
  qrcodeImage(): Promise<QrcodeSnapshot | null>;
}

export function webuiConfigPath(config: PanelConfig): string {
  const override = String(process.env.DAFEIYU_NAPCAT_WEBUI_CONFIG ?? "").trim();
  return override || resolve(config.repoRoot, DEFAULT_WEBUI_CONFIG);
}

export function qrcodeFilePath(config: PanelConfig): string {
  const override = String(process.env.DAFEIYU_NAPCAT_QRCODE_PATH ?? "").trim();
  return override || resolve(config.repoRoot, DEFAULT_QRCODE_FILE);
}

/**
 * WebUI 令牌：`DAFEIYU_NAPCAT_WEBUI_TOKEN` 优先，其次 `napcat-shell/config/webui.json` 的 `token`。
 * 读不到（文件不存在或格式不对）返回 null——调用方如实报「未配置」，不伪造在线。
 */
export async function readWebuiToken(config: PanelConfig): Promise<string | null> {
  const fromEnv = String(process.env.DAFEIYU_NAPCAT_WEBUI_TOKEN ?? "").trim();
  if (fromEnv) return fromEnv;
  try {
    const parsed = JSON.parse(await readFile(webuiConfigPath(config), "utf8")) as { token?: unknown };
    const token = typeof parsed.token === "string" ? parsed.token.trim() : "";
    return token || null;
  } catch {
    return null;
  }
}

/** NapCat 的密码哈希：sha256(明文令牌 + ".napcat")，与 `generatePasswordHash` 一致。 */
export function webuiPasswordHash(token: string): string {
  return createHash("sha256").update(`${token}.napcat`).digest("hex");
}

function at(): string {
  return new Date().toISOString();
}

export function napcatClient(config: PanelConfig): NapCatClient {
  /** 登录换来的 Credential；只在内存里。 */
  let credential: string | null = null;

  async function login(token: string): Promise<string | null> {
    try {
      const res = await loopbackFetch("napcat", NAPCAT_AUTH_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hash: webuiPasswordHash(token) }),
      });
      const payload = res.json as { code?: unknown; data?: { Credential?: unknown } } | null | undefined;
      const value = payload?.data?.Credential;
      if (res.ok && payload?.code === 0 && typeof value === "string" && value) return value;
      return null;
    } catch {
      return null;
    }
  }

  async function request(
    path: string,
    body: Record<string, unknown>,
    auth: string,
    stamp: string,
  ): Promise<NapCatResult> {
    try {
      const res = await loopbackFetch("napcat", path, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth}` },
        body: JSON.stringify(body),
      });
      const payload = (res.json ?? null) as { code?: unknown; data?: unknown; message?: unknown } | null;
      const code = typeof payload?.code === "number" ? payload.code : null;
      const message = typeof payload?.message === "string" ? String(redactDeep(payload.message)) : undefined;
      const ok = res.ok && code === 0;
      return {
        ok,
        reachable: true,
        configured: true,
        upstreamStatus: res.status,
        data: redactDeep(payload?.data ?? null),
        message,
        ...(ok || code === null ? {} : { error: message ?? `NapCat 返回 code=${code}` }),
        at: stamp,
      };
    } catch (error) {
      return {
        ok: false,
        reachable: false,
        configured: true,
        error: error instanceof Error ? error.message : String(error),
        at: stamp,
      };
    }
  }

  async function call(path: string, body: Record<string, unknown> = {}): Promise<NapCatResult> {
    const stamp = at();
    const token = await readWebuiToken(config);
    if (!token) {
      return {
        ok: false,
        reachable: false,
        configured: false,
        error: `面板读不到 NapCat WebUI 令牌（设 DAFEIYU_NAPCAT_WEBUI_TOKEN，或确认 ${DEFAULT_WEBUI_CONFIG} 存在且含 token）`,
        at: stamp,
      };
    }

    if (!credential) credential = await login(token);
    if (!credential) {
      return {
        ok: false,
        reachable: true,
        configured: true,
        error: "NapCat WebUI 登录失败（WebUI 令牌可能已改，改完重启面板）",
        at: stamp,
      };
    }

    let result = await request(path, body, credential, stamp);
    if (result.upstreamStatus === 401) {
      // Credential 过期（NapCat 重启过）：重登一次再试，避免把过期误报成「QQ 没登录」。
      credential = await login(token);
      if (credential) result = await request(path, body, credential, stamp);
    }
    return result;
  }

  async function qrcodeImage(): Promise<QrcodeSnapshot | null> {
    const file = qrcodeFilePath(config);
    try {
      const info = await stat(file);
      if (!info.isFile() || info.size === 0 || info.size > QRCODE_MAX_BYTES) return null;
      const buffer = await readFile(file);
      return { dataUrl: `data:image/png;base64,${buffer.toString("base64")}`, at: info.mtime.toISOString() };
    } catch {
      return null;
    }
  }

  return { call, qrcodeImage };
}
