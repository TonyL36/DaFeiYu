/**
 * QQ 进程内部控制口（设计 §5 C6-C9）。
 *
 * 独立于 8080 的 OneBot 反向 WS：只监听 127.0.0.1，必须带 DAFEIYU_QQ_CONTROL_TOKEN。
 * 暴露面刻意做窄，**不提供事件注入**，只有七项：
 *   GET  /internal/health        进程存活
 *   GET  /internal/state         在线状态 / 人设来源 / Agent 开关
 *   POST /internal/probe         探针快照（掉线诊断用，无副作用）
 *   POST /internal/send-private  仅允许发给主人自己
 *   POST /internal/send         主动发消息 / 漏回补发（收件人白名单由调用方判定）
 *   GET  /internal/missed       疑似漏回清单（只读，来自 NapCat 日志与逐字记忆的差集）
 *   POST /internal/answer-missed 限量补答（单次 ≤5、同一人 1 小时 ≤1、间隔 20s）
 *   GET  /internal/config        读运行时配置（主人 QQ / 群白名单 / 推送对象）
 *   POST /internal/config        合并写入并即时生效（不重启进程）
 *   POST /internal/reload        从磁盘重读配置并即时生效
 *
 * DAFEIYU_QQ_CONTROL=0 可整体关闭；缺 token 时同样不启动（不静默裸奔）。
 */
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { QQAdapter } from "./adapter";
import { QQ_CONFIG_KEYS, type ConfigStore, type QqConfig } from "./config";

export const DEFAULT_CONTROL_PORT = 8081;
const MAX_BODY_BYTES = 8 * 1024;
const MAX_TEXT_CHARS = 2000;

export interface ControlServerOptions {
  adapter: QQAdapter;
  port?: number;
  token?: string;
  /** 运行时配置（面板读写）。不传时相关路由返回 501，其余路由照常。 */
  config?: ConfigStore;
  /** 配置变更后的副作用（如日报推送桥开关、日志）。每次应用后调用一次。 */
  applyConfig?: (config: QqConfig) => void;
  /** 主动发消息 / 补发：由调用方校验+执行，控制口只负责路由与鉴权。 */
  send?: (body: Record<string, unknown>) => Promise<ControlReply> | ControlReply;
  /** 疑似漏回清单（只读）。 */
  missed?: (hours: number) => Promise<ControlReply> | ControlReply;
  /** 限量补答。 */
  answerMissed?: (limit: number) => Promise<ControlReply> | ControlReply;
  log?: (message: string) => void;
}

/** 路由处理结果：状态码 + 原样回传的 JSON。 */
export interface ControlReply {
  status: number;
  payload: unknown;
}

interface StartResult {
  server: Server;
  port: number;
}

class ControlError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function tokenEquals(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function pathnameOf(req: IncomingMessage): string {
  const raw = req.url ?? "/";
  const query = raw.indexOf("?");
  return query === -1 ? raw : raw.slice(0, query);
}

/** 查询参数（目前只有 /internal/missed 用 hours）。 */
function queryOf(req: IncomingMessage): URLSearchParams {
  const raw = req.url ?? "/";
  const at = raw.indexOf("?");
  return new URLSearchParams(at === -1 ? "" : raw.slice(at + 1));
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new ControlError(400, "请求体超过上限");
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) throw new ControlError(400, "请求体不能为空");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ControlError(400, "请求体不是合法 JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ControlError(400, "请求体必须是 JSON 对象");
  }
  return parsed as Record<string, unknown>;
}

export function startControlServer(options: ControlServerOptions): StartResult | null {
  const log = options.log ?? ((message: string) => console.log(message));
  const disabled = /^(0|off|false|no)$/i.test(String(process.env.DAFEIYU_QQ_CONTROL ?? "").trim());
  if (disabled) {
    log("[control] DAFEIYU_QQ_CONTROL=0，控制口未启动");
    return null;
  }

  const token = String(options.token ?? "").trim();
  if (!token) {
    log("[control] 未设置 DAFEIYU_QQ_CONTROL_TOKEN，控制口不启动（不会裸奔监听）");
    return null;
  }

  const port = options.port ?? DEFAULT_CONTROL_PORT;
  const startedAt = Date.now();
  const { adapter } = options;
  const configStore = options.config;
  const applyConfig = options.applyConfig;

  function requireConfigStore(): ConfigStore {
    if (!configStore) throw new ControlError(501, "本进程未启用运行时配置文件");
    return configStore;
  }

  /** 只接受白名单字段；有笔误就直接报错，别把垃圾键悄悄写进文件。 */
  function knownPatch(body: Record<string, unknown>): Record<string, unknown> {
    const unknown = Object.keys(body).filter((k) => !(QQ_CONFIG_KEYS as readonly string[]).includes(k));
    if (unknown.length) throw new ControlError(400, `不认识的配置字段：${unknown.join(" / ")}`);
    if (Object.keys(body).length === 0) throw new ControlError(400, "请求体不能是空对象");
    return body;
  }

  /** 应用副作用并回传生效后的配置。 */
  function applied(config: QqConfig): QqConfig {
    applyConfig?.(config);
    return config;
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      const status = error instanceof ControlError ? error.status : 500;
      const message = error instanceof ControlError ? error.message : "控制口内部错误";
      if (!(error instanceof ControlError)) console.error("[control] 未处理异常：", error);
      if (!res.headersSent) sendJson(res, status, { ok: false, error: message });
      else res.end();
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const pathname = pathnameOf(req);
    const provided = String(req.headers["x-control-token"] ?? "").trim();
    if (!provided || !tokenEquals(provided, token)) {
      throw new ControlError(401, "缺少或错误的 X-Control-Token");
    }

    const route = `${req.method ?? "GET"} ${pathname}`;
    switch (route) {
      case "GET /internal/health":
        sendJson(res, 200, {
          ok: true,
          at: new Date().toISOString(),
          uptimeSec: Math.round((Date.now() - startedAt) / 1000),
          online: adapter.isOnline(),
        });
        return;

      case "GET /internal/state":
        sendJson(res, 200, { ok: true, ...adapter.status });
        return;

      case "POST /internal/probe":
        sendJson(res, 200, {
          ok: true,
          at: new Date().toISOString(),
          uptimeSec: Math.round((Date.now() - startedAt) / 1000),
          ...adapter.status,
        });
        return;

      case "POST /internal/send-private": {
        const body = await readJsonBody(req);
        const to = Number(body.to);
        const text = String(body.text ?? "");
        if (!Number.isInteger(to) || to <= 0) throw new ControlError(400, "to 必须是合法 QQ 号");
        if (!text.trim()) throw new ControlError(400, "text 不能为空");
        if (text.length > MAX_TEXT_CHARS) throw new ControlError(400, `text 超过 ${MAX_TEXT_CHARS} 字上限`);
        if (to !== adapter.ownerQQ) throw new ControlError(403, "只允许给主人本人发私聊");
        const delivered = adapter.sendPrivate(to, text);
        sendJson(res, 200, { ok: delivered, delivered, to });
        return;
      }

      case "POST /internal/send": {
        if (!options.send) throw new ControlError(501, "本进程未启用主动发送");
        const reply = await options.send(await readJsonBody(req));
        sendJson(res, reply.status, reply.payload);
        return;
      }

      case "GET /internal/missed": {
        if (!options.missed) throw new ControlError(501, "本进程未启用漏回检测");
        const raw = Number(queryOf(req).get("hours") ?? "");
        const hours = Number.isFinite(raw) && raw > 0 ? Math.min(Math.floor(raw), 72) : 12;
        const reply = await options.missed(hours);
        sendJson(res, reply.status, reply.payload);
        return;
      }

      case "POST /internal/answer-missed": {
        if (!options.answerMissed) throw new ControlError(501, "本进程未启用漏回补答");
        const body = await readJsonBody(req);
        const raw = body.limit === undefined ? 2 : Number(body.limit);
        if (!Number.isInteger(raw) || raw < 1 || raw > 5) {
          throw new ControlError(400, "limit 必须是 1–5 的整数");
        }
        const reply = await options.answerMissed(raw);
        sendJson(res, reply.status, reply.payload);
        return;
      }

      case "GET /internal/config": {
        const store = requireConfigStore();
        sendJson(res, 200, { ok: true, path: store.path, config: store.get() });
        return;
      }

      case "POST /internal/config": {
        const store = requireConfigStore();
        const patch = knownPatch(await readJsonBody(req));
        const before = store.get();
        const next = store.save(patch);
        if (!next) throw new ControlError(500, "配置写盘失败，未生效");
        // retentionDays 决定逐字落盘窗口，改它要重建 store，按下次启动生效。
        const restartRequired =
          next.retentionDays === before.retentionDays ? [] : ["retentionDays 改动按下次启动生效"];
        sendJson(res, 200, { ok: true, config: applied(next), restartRequired });
        return;
      }

      case "POST /internal/reload": {
        const store = requireConfigStore();
        sendJson(res, 200, { ok: true, config: applied(store.reload()) });
        return;
      }

      default:
        throw new ControlError(404, `没有这个接口：${route}`);
    }
  }

  server.on("error", (error) => {
    console.error("[control] 监听失败：", error.message);
  });
  server.listen(port, "127.0.0.1", () => {
    log(`[control] QQ 控制口已启动：http://127.0.0.1:${port}（需 X-Control-Token）`);
  });

  return { server, port };
}