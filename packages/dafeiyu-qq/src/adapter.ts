import { WebSocketServer, WebSocket } from "ws";
import type { IncomingMessage } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMessageEvent, extractText, type MessageEvent, type OneBotEvent } from "./types";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Default persona prompt; overridden by DAFEIYU_PERSONA env or persona file. */
const DEFAULT_PERSONA = `你是「大肥鱼」，一条住在用户本机与服务器上的鲸鱼娘 AI 伙伴。语气平辈、亲切、简洁；偶尔冒出一点鲸鱼/海洋的小比喻，但不刻意卖萌。自称「我」，称用户「你」。不确定的事就说不确定，不编造。`;

function loadPersona(): string {
  const envPath = process.env.DAFEIYU_PERSONA_PATH;
  if (envPath) {
    try {
      return readFileSync(envPath, "utf-8");
    } catch {
      return DEFAULT_PERSONA;
    }
  }
  // Try the project persona file relative to the package.
  const candidate = join(__dirname, "..", "..", "config", "persona", "dafeiyu.persona.md");
  try {
    return readFileSync(candidate, "utf-8");
  } catch {
    return DEFAULT_PERSONA;
  }
}

export interface QQAdapterOptions {
  /** Port for the reverse-WebSocket server (NapCat connects here). */
  port?: number;
  /** URL of the dafeiyu-router proxy to forward chat to. */
  routerUrl?: string;
  /** Access token expected from NapCat (optional). */
  accessToken?: string;
}

const DEFAULT_PORT = 8080;
const DEFAULT_ROUTER_URL = "http://localhost:8787/v1";

/**
 * The QQ adapter runs a reverse-WebSocket server. NapCat (OneBot v11) connects
 * to it and pushes message events. We extract text, call the router proxy, and
 * send the reply back through the same WS connection.
 */
export class QQAdapter {
  private server: WebSocketServer;
  private routerUrl: string;
  private accessToken?: string;
  /** Map self_id -> ws connection (NapCat may host multiple bots). */
  private connections = new Map<number, WebSocket>();
  private nextEcho = 0;
  private persona: string;

  constructor(options: QQAdapterOptions = {}) {
    const port = options.port ?? Number(process.env.DAFEIYU_QQ_PORT ?? DEFAULT_PORT);
    this.routerUrl = options.routerUrl ?? process.env.DAFEIYU_ROUTER_URL ?? DEFAULT_ROUTER_URL;
    this.accessToken = options.accessToken ?? process.env.DAFEIYU_QQ_ACCESS_TOKEN;
    this.persona = loadPersona();

    this.server = new WebSocketServer({ port, verifyClient: this.verifyClient.bind(this) });
    this.server.on("connection", (ws, req) => this.onConnection(ws, req));
  }

  private verifyClient(info: { origin: string; secure: boolean; req: IncomingMessage }): boolean {
    if (!this.accessToken) return true;
    const url = new URL(info.req.url ?? "/", "http://localhost");
    return url.searchParams.get("access_token") === this.accessToken;
  }

  private onConnection(ws: WebSocket, _req: IncomingMessage) {
    ws.on("message", (data) => this.onMessage(ws, data));
    ws.on("close", () => {
      for (const [id, conn] of this.connections) {
        if (conn === ws) this.connections.delete(id);
      }
    });
  }

  private async onMessage(ws: WebSocket, data: WebSocket.RawData) {
    let event: OneBotEvent;
    try {
      event = JSON.parse(data.toString()) as OneBotEvent;
    } catch {
      return;
    }

    if (event.post_type === "meta_event") return; // heartbeat, lifecycle

    // Track which connection belongs to which bot (self_id).
    if (event.self_id) this.connections.set(event.self_id, ws);

    if (!isMessageEvent(event)) return;

    // Only respond to private messages for now. Group messages are ignored
    // to avoid spamming every group the bot is in. Group @-mention support
    // can be added later.
    if (event.message_type !== "private") return;

    try {
      const text = extractText(event.message).trim();
      if (!text) return;
      console.log(`[dafeiyu-qq] <- private from ${event.user_id}: ${text.slice(0, 80)}`);
      const reply = await this.handleMessage(event);
      if (reply) {
        console.log(`[dafeiyu-qq] -> reply to ${event.user_id}: ${reply.slice(0, 80)}`);
        this.sendReply(ws, event, reply);
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[dafeiyu-qq] handler error:", err);
    }
  }

  /** Forward the user's text to the router proxy and return the reply text. */
  async handleMessage(event: MessageEvent): Promise<string | null> {
    const text = extractText(event.message).trim();
    if (!text) return null;

    const body = {
      model: "dafeiyu",
      messages: [
        { role: "system", content: this.persona },
        { role: "user", content: text },
      ],
      stream: false,
    };

    const resp = await fetch(`${this.routerUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`router returned ${resp.status}: ${errText.slice(0, 200)}`);
    }

    const data = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = data.choices?.[0]?.message?.content;
    return content ?? null;
  }

  /** Send a reply back to QQ via the OneBot send_msg action. */
  sendReply(ws: WebSocket, event: MessageEvent, text: string) {
    const params: Record<string, unknown> = { message: [{ type: "text", data: { text } }] };
    if (event.message_type === "group") {
      params.group_id = event.group_id;
    } else {
      params.user_id = event.user_id;
    }
    const action = {
      action: "send_msg",
      params,
      echo: `reply-${this.nextEcho++}`,
    };
    ws.send(JSON.stringify(action));
  }

  close(): void {
    this.server.close();
    for (const ws of this.connections.values()) ws.close();
    this.connections.clear();
  }
}
