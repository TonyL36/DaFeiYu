/**
 * Python sidecar 的 HTTP 客户端。
 * ----------------------------------------------------------------------------
 * sidecar 只负责「读库 + 点窗口」，Node 是唯一的决策者。这里只做最少的事：
 * 拼 URL、带 `X-Sidecar-Token`、超时、把网络错误转成 `{ok:false}`，不让异常
 * 冒到聊天流程里（一条消息发不出去不该让监听线程崩掉）。
 */
import type { SidecarHealth, SidecarSelf, SidecarSendResponse } from "./types";

export interface SidecarPort {
  health(): Promise<SidecarHealth>;
  self(): Promise<SidecarSelf | null>;
  send(to: string, text: string): Promise<SidecarSendResponse>;
  sendGroup(group: string, text: string, at?: string[]): Promise<SidecarSendResponse>;
  listenerStart(): Promise<boolean>;
  listenerStop(): Promise<boolean>;
}

export interface HttpSidecarOptions {
  port?: number;
  token?: string;
  host?: string;
  /** 探活/读库类请求超时（毫秒）。 */
  timeoutMs?: number;
  /** 发送类请求超时（毫秒）。UIA 点击 + DB 回读实测 10–20s。 */
  sendTimeoutMs?: number;
}

const DEFAULT_PORT = 8082;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_SEND_TIMEOUT_MS = 60_000;

export class HttpSidecar implements SidecarPort {
  private readonly base: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly sendTimeoutMs: number;

  constructor(options: HttpSidecarOptions = {}) {
    const host = options.host ?? "127.0.0.1";
    const port = options.port ?? Number(process.env.DAFEIYU_WECHAT_SIDECAR_PORT ?? DEFAULT_PORT);
    this.base = `http://${host}:${port}`;
    this.token = String(options.token ?? process.env.DAFEIYU_WECHAT_SIDECAR_TOKEN ?? "").trim();
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.sendTimeoutMs = options.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
  }

  private async call<T>(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    timeoutMs = this.timeoutMs,
  ): Promise<T> {
    const resp = await fetch(`${this.base}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        "x-sidecar-token": this.token,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) throw new Error(`sidecar ${method} ${path} 返回 ${resp.status}`);
    return (await resp.json()) as T;
  }

  async health(): Promise<SidecarHealth> {
    return this.call<SidecarHealth>("GET", "/health");
  }

  async self(): Promise<SidecarSelf | null> {
    const data = await this.call<{ ok?: boolean; self?: SidecarSelf }>("GET", "/self");
    return data.self ?? null;
  }

  async send(to: string, text: string): Promise<SidecarSendResponse> {
    try {
      return await this.call<SidecarSendResponse>(
        "POST",
        "/send",
        { to, text, exact: true },
        this.sendTimeoutMs,
      );
    } catch (err) {
      return { ok: false, reason: (err as Error).message };
    }
  }

  async sendGroup(group: string, text: string, at?: string[]): Promise<SidecarSendResponse> {
    try {
      return await this.call<SidecarSendResponse>(
        "POST",
        "/send-group",
        { group, text, at },
        this.sendTimeoutMs,
      );
    } catch (err) {
      return { ok: false, reason: (err as Error).message };
    }
  }

  async listenerStart(): Promise<boolean> {
    const data = await this.call<{ ok?: boolean }>("POST", "/listener/start", {});
    return data.ok === true;
  }

  async listenerStop(): Promise<boolean> {
    const data = await this.call<{ ok?: boolean }>("POST", "/listener/stop", {});
    return data.ok === true;
  }
}