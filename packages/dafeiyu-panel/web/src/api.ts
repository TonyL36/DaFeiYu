/**
 * 面板 API 客户端。
 *
 * - 身份：密码登录换会话 Cookie；同时保留 `X-Panel-Token` 兼容通路；
 * - 敏感写（设计 §2 S7）：`options.sudo` 传一句用途说明，自动换 `X-Panel-Sudo` 票；
 *   票是**一次性**的，所以第一次要弹密码框，确认后只在本页内存里记住这次确认，
 *   后续敏感写静默换新票（锁定 / 登出 / 401 时立刻清掉）。
 */

import type {
  OpsFixHotupdateResponse,
  OpsFixIntegrityResponse,
  OpsRestartAdapterResponse,
  OpsRestartNapcatResponse,
  OpsStatusResponse,
  QQAnswerMissedResponse,
  QQContactsResponse,
  QQMissedResponse,
  QQSendResponse,
} from "./types";

const TOKEN_KEY = "dafeiyu.panel.token";
const UNAUTHORIZED_EVENT = "panel:unauthorized";
/** 与后端 `src/store/sudo.ts` 的 SUDO_HEADER 对齐。 */
const SUDO_HEADER = "X-Panel-Sudo";

export interface AuthState {
  ok: boolean;
  /** 还没设置过密码（首次打开）。 */
  needsSetup: boolean;
  /** 当前浏览器是否已通过第四道闸（会话或令牌）。 */
  authenticated: boolean;
  /** 凭据文件损坏等异常时的提示文案。 */
  error?: string;
}

export function getToken(): string {
  try {
    return window.sessionStorage.getItem(TOKEN_KEY) ?? "";
  } catch {
    return "";
  }
}

export function setToken(token: string): void {
  try {
    if (token) window.sessionStorage.setItem(TOKEN_KEY, token);
    else window.sessionStorage.removeItem(TOKEN_KEY);
  } catch {
    // 隐私模式下 sessionStorage 不可用：本次会话就不记住 token。
  }
}

export class ApiError extends Error {
  readonly status: number;
  readonly payload: unknown;

  constructor(status: number, message: string, payload: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.payload = payload;
  }
}

type Query = Record<string, string | number | undefined>;

export interface RequestOptions {
  body?: unknown;
  query?: Query;
  /** 非空字符串 = 敏感写：值会作为二次密码弹窗里的「用途」说明。 */
  sudo?: string;
}

/* ---------- sudo 票 ---------- */

/** 只在本页内存里：确认过一次密码后，后续敏感写静默换票，不再反复弹窗。 */
let sudoPassword = "";
let prompter: ((reason: string) => Promise<string | null>) | null = null;

/** UI 层注册密码输入框；返回 null 表示用户取消。 */
export function setSudoPrompter(fn: ((reason: string) => Promise<string | null>) | null): void {
  prompter = fn;
}

/** 锁定 / 登出 / 会话失效时调用：忘掉这次确认。 */
export function clearSudoAuth(): void {
  sudoPassword = "";
}

async function issueSudo(password: string): Promise<string> {
  const response = await fetch("/api/auth/sudo", {
    method: "POST",
    headers: { "X-Panel-Token": getToken(), "Content-Type": "application/json" },
    body: JSON.stringify({ password }),
    cache: "no-store",
    credentials: "same-origin",
  });
  const payload = (await response.json().catch(() => null)) as { ticket?: unknown } | null;
  if (!response.ok) throw new ApiError(response.status, errorMessageOf(payload, response.status), payload);
  const ticket = typeof payload?.ticket === "string" ? payload.ticket : "";
  if (!ticket) throw new ApiError(500, "服务端没有返回 sudo 票", payload);
  return ticket;
}

/** 取一张马上要用的票（票是一次性的，取到即用）。 */
async function takeSudoTicket(reason: string): Promise<string> {
  if (sudoPassword) {
    try {
      return await issueSudo(sudoPassword);
    } catch (error) {
      // 面板密码被改过：忘掉缓存，退回弹窗。
      if (error instanceof ApiError && error.status === 401) sudoPassword = "";
      else throw error;
    }
  }

  if (!prompter) throw new ApiError(403, "这一步需要二次密码，但页面没有可用的密码输入框", null);
  const password = await prompter(reason);
  if (password === null) throw new ApiError(403, "已取消二次密码确认", null);
  const ticket = await issueSudo(password);
  sudoPassword = password;
  return ticket;
}

/* ---------- 请求 ---------- */

function errorMessageOf(payload: unknown, status: number): string {
  const text = (payload as { error?: unknown } | null)?.error;
  return typeof text === "string" && text.trim() ? text : `请求失败（HTTP ${status}）`;
}

function urlOf(path: string, query?: Query): string {
  if (!query) return path;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value));
  }
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

export async function api<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
  const url = urlOf(path, options.query);

  async function send(ticket: string): Promise<Response> {
    const headers: Record<string, string> = { "X-Panel-Token": getToken() };
    if (ticket) headers[SUDO_HEADER] = ticket;
    let body: string | undefined;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(options.body);
    }
    return fetch(url, { method, headers, body, cache: "no-store", credentials: "same-origin" });
  }

  const ticket = options.sudo ? await takeSudoTicket(options.sudo) : "";
  const response = await send(ticket);

  const text = await response.text();
  let payload: unknown = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { error: text.slice(0, 400) };
    }
  }

  if (response.status === 401) {
    setToken("");
    clearSudoAuth();
    window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
  }
  if (!response.ok) {
    throw new ApiError(response.status, errorMessageOf(payload, response.status), payload);
  }
  return payload as T;
}

export function onUnauthorized(handler: () => void): () => void {
  window.addEventListener(UNAUTHORIZED_EVENT, handler);
  return () => window.removeEventListener(UNAUTHORIZED_EVENT, handler);
}

/** 登录态探测：页面启动时唯一需要匿名可达的接口。 */
export async function authState(): Promise<AuthState> {
  return api<AuthState>("GET", "/api/auth/state");
}

/** 首次设置密码；成功后服务端已下发会话 Cookie。 */
export async function setupPassword(password: string): Promise<void> {
  await api("POST", "/api/auth/setup", { body: { password } });
  setToken("");
}

export async function loginWithPassword(password: string): Promise<void> {
  await api("POST", "/api/auth/login", { body: { password } });
  setToken("");
}

export async function logout(): Promise<void> {
  await api("POST", "/api/auth/logout");
  setToken("");
  clearSudoAuth();
}

export function errorText(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return String(error);
}

/* ---------- QQ 发消息与漏回消息 ---------- */

/** QQ 私聊联系人（磁盘记忆目录里出现过的号 + 控制口给出的主人号）。 */
export async function qqContacts(): Promise<QQContactsResponse> {
  return api<QQContactsResponse>("GET", "/api/qq/contacts");
}

/** 给一个或多个 QQ 号发私聊：敏感写，会先弹二次密码；上游 4xx 会抛 ApiError。 */
export async function qqSend(to: number[], text: string): Promise<QQSendResponse> {
  return api<QQSendResponse>("POST", "/api/qq/send", {
    body: { to, text },
    sudo: "发 QQ 私聊消息",
  });
}

/** 漏回消息列表（默认最近 12 小时；只读，不弹二次密码）。 */
export async function qqMissed(hours = 12): Promise<QQMissedResponse> {
  return api<QQMissedResponse>("GET", "/api/qq/missed", { query: { hours } });
}

/** 补答漏回消息（每次最多 2 条，会自动回复）：敏感写，会先弹二次密码。 */
export async function qqAnswerMissed(limit = 2): Promise<QQAnswerMissedResponse> {
  return api<QQAnswerMissedResponse>("POST", "/api/qq/answer-missed", {
    body: { limit },
    sudo: "补答漏回的消息（会自动回复）",
  });
}

/* ---------- 格物班心得 ---------- */

export interface GewuEntry {
  id: string;
  name: string;
  region?: string;
  day?: string;
  date?: string;
  xinde: string;
  misplaced?: boolean;
  comment: string;
  commentedAt?: string | null;
}

export interface GewuState {
  ok: boolean;
  group: string;
  chatroom: string;
  total: number;
  commented: number;
  names: string[];
  config: {
    groupId: string;
    replyEnabled: boolean;
    commentEnabled: boolean;
    model: string;
    routerUrl: string;
  };
}

export interface GewuArchive {
  group: string;
  chatroom: string;
  total: number;
  commented: number;
  entries: GewuEntry[];
}

export interface GewuConfig {
  groupId: string;
  replyEnabled: boolean;
  commentEnabled: boolean;
  routerUrl: string;
  model: string;
  persona: string;
}

export interface GewuConfigResponse {
  ok: boolean;
  config: GewuConfig;
}

export async function gewuState(): Promise<GewuState> {
  return api<GewuState>("GET", "/api/gewu/state");
}

export async function gewuArchive(): Promise<GewuArchive> {
  return api<GewuArchive>("GET", "/api/gewu/archive");
}

export async function gewuConfig(): Promise<GewuConfigResponse> {
  return api<GewuConfigResponse>("GET", "/api/gewu/config");
}

export async function gewuWriteConfig(patch: Partial<GewuConfig>): Promise<GewuConfigResponse> {
  return api<GewuConfigResponse>("POST", "/api/gewu/config", {
    body: patch,
    sudo: "改格物班心得机制配置",
  });
}

export interface GewuCheckResult {
  ok: boolean;
  scanned?: number;
  archived?: number;
  details?: string[];
  lastCheckAt?: number;
  error?: string;
}

/** 手动查漏：回扫格物班群消息，把漏掉的心得补录 + 补点评（敏感写，需二次密码）。 */
export async function gewuCheck(): Promise<GewuCheckResult> {
  return api<GewuCheckResult>("POST", "/api/gewu/check", {
    body: {},
    sudo: "查漏：回扫格物班群消息，补录漏掉的心得",
  });
}

/* ---------- 通道运维 / 一键修复 ---------- */

/** 通道自检（只读，不弹二次密码）：8 个端口、进程数、QQ 版本 / 完整性 / 待应用热更新。 */
export async function opsStatus(): Promise<OpsStatusResponse> {
  return api<OpsStatusResponse>("GET", "/api/ops/status");
}

/** 重启 QQ 适配器（敏感写）：杀掉旧 tsx 进程后 `npm start`，最多等 60 秒。 */
export async function opsRestartQqAdapter(): Promise<OpsRestartAdapterResponse> {
  return api<OpsRestartAdapterResponse>("POST", "/api/ops/restart-qq-adapter", {
    sudo: "重启 QQ 适配器（会断开并重连 QQ，约几秒）",
  });
}

/** 重启 NapCat（敏感写）：先关掉本机 QQ 进程，再起 launcher，最多等 90 秒。 */
export async function opsRestartNapcat(): Promise<OpsRestartNapcatResponse> {
  return api<OpsRestartNapcatResponse>("POST", "/api/ops/restart-napcat", {
    sudo: "重启 NapCat（会先关掉本机 QQ 进程，重启后可能需要在 NapCat WebUI 扫码）",
  });
}

/** 清除待应用热更新标记（敏感写）：readyVersion / readyType 清空、unzipRetryCount 归零。 */
export async function opsFixHotupdate(): Promise<OpsFixHotupdateResponse> {
  return api<OpsFixHotupdateResponse>("POST", "/api/ops/fix-hotupdate", {
    sudo: "清除 QQ 待应用热更新标记（防止自动升级破坏 NapCat 兼容）",
  });
}

/** 修复目录完整性（敏感写，需要管理员权限）：把 D:\DaFeiYu 与 napcat-shell 修回 Medium。 */
export async function opsFixIntegrity(): Promise<OpsFixIntegrityResponse> {
  return api<OpsFixIntegrityResponse>("POST", "/api/ops/fix-integrity", {
    sudo: "修复 D:\\DaFeiYu 目录完整性级别（需要管理员权限，否则会失败）",
  });
}
