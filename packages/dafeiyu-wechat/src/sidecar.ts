/**
 * Python sidecar 的 HTTP 客户端。
 * ----------------------------------------------------------------------------
 * sidecar 只负责「读库 + 点窗口」，Node 是唯一的决策者。这里只做最少的事：
 * 拼 URL、带 `X-Sidecar-Token`、超时、把网络错误转成 `{ok:false}`，不让异常
 * 冒到聊天流程里（一条消息发不出去不该让监听线程崩掉）。
 */
import type {
  SidecarHealth,
  SidecarMessage,
  SidecarSelf,
  SidecarSendResponse,
  SidecarSession,
  SidecarWindowResponse,
  WindowGeometry,
} from "./types";

export interface SidecarPort {
  health(): Promise<SidecarHealth>;
  self(): Promise<SidecarSelf | null>;
  /** 会话列表（`/sessions`）；用来刷新「id → 显示名」映射（好友备注 / 群名）。 */
  sessions(limit?: number): Promise<SidecarSession[]>;
  /** 拉某会话最近消息（`/messages`），供「查漏」回扫用。 */
  messages(chat: string, limit?: number, offset?: number): Promise<SidecarMessage[]>;
  send(to: string, text: string): Promise<SidecarSendResponse>;
  sendGroup(group: string, text: string, at?: string[], quote?: string, quoteNickname?: string): Promise<SidecarSendResponse>;
  sendImage(to: string, path: string): Promise<SidecarSendResponse>;
  listenerStart(): Promise<boolean>;
  listenerStop(): Promise<boolean>;
  /** 发送收尾：取消微信置顶 + 还原被最小化的遮挡窗口（失败静默，不阻断发送）。 */
  releaseForeground(): Promise<void>;
  /** 定位并置前微信窗口（几何可覆盖，省略则用 sidecar 内置默认）。 */
  prepareWindow(geometry?: WindowGeometry): Promise<SidecarWindowResponse>;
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

  /** 会话列表；失败当作「没有」返回空数组（昵称刷新不该影响聊天）。 */
  async sessions(limit = 500): Promise<SidecarSession[]> {
    try {
      const data = await this.call<{ ok?: boolean; sessions?: SidecarSession[] }>(
        "GET",
        `/sessions?limit=${encodeURIComponent(String(limit))}`,
      );
      return Array.isArray(data.sessions) ? data.sessions : [];
    } catch {
      return [];
    }
  }

  /** 拉某会话最近消息；失败返回空数组（不抛，查漏自己会报「没扫到」）。 */
  async messages(chat: string, limit = 200, offset = 0): Promise<SidecarMessage[]> {
    try {
      const data = await this.call<{ ok?: boolean; messages?: Array<Record<string, unknown>> }>(
        "GET",
        `/messages?chat=${encodeURIComponent(chat)}&limit=${limit}&offset=${offset}`,
        undefined,
        30_000,
      );
      const rows = Array.isArray(data.messages) ? data.messages : [];
      return rows.map((r) => ({
        session: chat,
        localId: Number(r.local_id ?? 0),
        shard: String(r.shard ?? ""),
        sortSeq: Number(r.sort_seq ?? 0),
        type: String(r.type ?? ""),
        senderWxid: String(r.sender_username ?? ""),
        senderName: "",
        content: String(r.content ?? ""),
        createTime: Number(r.create_time ?? 0),
      }));
    } catch {
      return [];
    }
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

  async sendGroup(
    group: string,
    text: string,
    at?: string[],
    quote?: string,
    quoteNickname?: string,
  ): Promise<SidecarSendResponse> {
    try {
      return await this.call<SidecarSendResponse>(
        "POST",
        "/send-group",
        { group, text, at, quote, quote_nickname: quoteNickname },
        this.sendTimeoutMs,
      );
    } catch (err) {
      return { ok: false, reason: (err as Error).message };
    }
  }

  async sendImage(to: string, path: string): Promise<SidecarSendResponse> {
    try {
      return await this.call<SidecarSendResponse>(
        "POST",
        "/send-image",
        { to, path, exact: true },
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

  /** 发送收尾：失败只吞掉（窗口没收回不该影响「消息已发出」的事实）。 */
  async releaseForeground(): Promise<void> {
    try {
      await this.call<{ ok?: boolean }>("POST", "/window/release", {}, this.timeoutMs);
    } catch {
      /* 收尾失败不影响发送结果 */
    }
  }

  async prepareWindow(geometry?: WindowGeometry): Promise<SidecarWindowResponse> {
    try {
      return await this.call<SidecarWindowResponse>("POST", "/window/prepare", geometry ?? {});
    } catch (err) {
      return { ok: false, reason: (err as Error).message };
    }
  }
}