/**
 * 微信进程内部控制口（计划 §W3）。
 * ============================================================================
 * 与 QQ 侧 `packages/dafeiyu-qq/src/control.ts` 同构：只监听 127.0.0.1、必须带
 * `DAFEIYU_WECHAT_CONTROL_TOKEN`、缺 token 就不启动（不静默裸奔）。
 *
 * 暴露面刻意做窄：
 *   GET  /internal/health        进程存活
 *   GET  /internal/state         在线状态 / 身份 / 人设来源 / 监听状态 / 已启用插件
 *   POST /internal/probe         探针快照（掉线诊断用，无副作用）
 *   POST /internal/reconnect     一键重连：重新探活 sidecar → 成功则重启 listener
 *   POST /internal/send-private  仅允许发给主人自己
 *   POST /internal/ingest        sidecar 推送消息的入口（同样要求 X-Control-Token）
 *   POST /internal/window        按配置几何定位并置前微信窗口
 *   GET  /internal/config        读运行时配置
 *   POST /internal/config        合并写入并即时生效（不重启进程）
 *   POST /internal/reload        从磁盘重读配置并即时生效
 *
 * 面板按上述路由 + `X-Control-Token` 调用。
 */
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { WeChatAdapter } from "./adapter";
import { WECHAT_CONFIG_KEYS, type ConfigStore, type WeChatConfig } from "./config";
import type { SidecarMessage } from "./types";

export const DEFAULT_CONTROL_PORT = 8083;
const MAX_BODY_BYTES = 8 * 1024;
const MAX_TEXT_CHARS = 2000;

export interface ControlServerOptions {
  adapter: WeChatAdapter;
  port?: number;
  token?: string;
  /** 运行时配置（面板读写）。不传时相关路由返回 501，其余路由照常。 */
  config?: ConfigStore;
  /** 配置变更后的副作用（重建限流参数、日志）。每次应用后调用一次。 */
  applyConfig?: (config: WeChatConfig) => void;
  /** 一键重连：重新探活 sidecar、必要时重启 listener。不传时 `/internal/reconnect` 返回 501。 */
  reconnect?: () => Promise<{ ok: boolean; reason?: string } & Record<string, unknown>>;
  log?: (message: string) => void;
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

/**
 * 跨站防护：浏览器发起的跨站请求会带 Origin，只放行回环来源。
 * 没有 Origin（curl / sidecar / 服务端调用）照常放行，靠 token 鉴权。
 */
function assertLocalOrigin(req: IncomingMessage): void {
  const origin = String(req.headers.origin ?? "").trim();
  if (!origin) return;
  let host = "";
  try {
    host = new URL(origin).hostname;
  } catch {
    throw new ControlError(403, "Origin 不合法");
  }
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
    throw new ControlError(403, "只接受回环来源的请求");
  }
}

async function readJsonBody(
  req: IncomingMessage,
  options: { optional?: boolean } = {},
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new ControlError(400, "请求体超过上限");
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) {
    if (options.optional) return {};
    throw new ControlError(400, "请求体不能为空");
  }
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

/** 把 sidecar 推来的原始消息校验成 `SidecarMessage`。只校验形状，不解释语义。 */
function toSidecarMessage(body: Record<string, unknown>): SidecarMessage {
  const session = String(body.session ?? "").trim();
  const senderWxid = String(body.senderWxid ?? "").trim();
  const type = String(body.type ?? "").trim();
  const localId = body.localId;
  if (!session) throw new ControlError(400, "session 不能为空");
  if (!senderWxid) throw new ControlError(400, "senderWxid 不能为空");
  if (!type) throw new ControlError(400, "type 不能为空");
  if (typeof localId !== "number" && typeof localId !== "string") {
    throw new ControlError(400, "localId 必须是数字或字符串");
  }
  return {
    session,
    localId,
    shard: body.shard === undefined ? undefined : String(body.shard),
    sortSeq: Number(body.sortSeq ?? 0),
    type,
    senderWxid,
    senderName: body.senderName === undefined ? undefined : String(body.senderName),
    content: String(body.content ?? ""),
    createTime: Number(body.createTime ?? 0),
    // 白名单放行：sidecar 解密落盘的图片路径（不在这里放行会被静默丢掉）。
    imagePath: body.imagePath === undefined ? undefined : String(body.imagePath),
  };
}

export function startControlServer(options: ControlServerOptions): StartResult | null {
  const log = options.log ?? ((message: string) => console.log(message));
  const disabled = /^(0|off|false|no)$/i.test(String(process.env.DAFEIYU_WECHAT_CONTROL ?? "").trim());
  if (disabled) {
    log("[control] DAFEIYU_WECHAT_CONTROL=0，微信控制口未启动");
    return null;
  }

  const token = String(options.token ?? "").trim();
  if (!token) {
    log("[control] 未设置 DAFEIYU_WECHAT_CONTROL_TOKEN，控制口不启动（不会裸奔监听）");
    return null;
  }

  const port = options.port ?? DEFAULT_CONTROL_PORT;
  const startedAt = Date.now();
  const { adapter } = options;
  const configStore = options.config;
  const applyConfig = options.applyConfig;
  const reconnect = options.reconnect;
  // ingest 串行链：sidecar 只等 20s 的 ACK，但 Agent/格物班点评可能跑几十秒到几分钟。
  // 同步等会超时 → sidecar 重放 → 同一条消息被重复处理；这里先 ACK、后台按顺序处理。
  let ingestChain: Promise<unknown> = Promise.resolve();

  function requireConfigStore(): ConfigStore {
    if (!configStore) throw new ControlError(501, "本进程未启用运行时配置文件");
    return configStore;
  }

  /** 只接受白名单字段；有笔误就直接报错，别把垃圾键悄悄写进文件。 */
  function knownPatch(body: Record<string, unknown>): Record<string, unknown> {
    const unknown = Object.keys(body).filter(
      (k) => !(WECHAT_CONFIG_KEYS as readonly string[]).includes(k),
    );
    if (unknown.length) throw new ControlError(400, `不认识的配置字段：${unknown.join(" / ")}`);
    if (Object.keys(body).length === 0) throw new ControlError(400, "请求体不能是空对象");
    return body;
  }

  /** 应用副作用并回传生效后的配置。 */
  function applied(config: WeChatConfig): WeChatConfig {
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
    assertLocalOrigin(req);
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
          online: adapter.status.online,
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

      case "POST /internal/reconnect": {
        if (!reconnect) throw new ControlError(501, "本进程未启用重连回调");
        const result = await reconnect();
        sendJson(res, 200, { ...result, at: new Date().toISOString(), state: adapter.status });
        return;
      }

      case "POST /internal/send-private": {
        const body = await readJsonBody(req);
        const to = String(body.to ?? "").trim();
        const text = String(body.text ?? "");
        if (!to) throw new ControlError(400, "to 不能为空（需要 wxid）");
        if (!text.trim()) throw new ControlError(400, "text 不能为空");
        if (text.length > MAX_TEXT_CHARS) {
          throw new ControlError(400, `text 超过 ${MAX_TEXT_CHARS} 字上限`);
        }
        if (to !== adapter.ownerWxid) throw new ControlError(403, "只允许给主人本人发私聊");
        const sent = await adapter.send({ scene: "private", id: to }, text);
        sendJson(res, 200, { ok: sent.ok, delivered: sent.ok, to, reason: sent.reason });
        return;
      }

      case "POST /internal/ingest": {
        const message = toSidecarMessage(await readJsonBody(req));
        // 先回 ACK：sidecar 的 urllib 超时是 20s，而这一条可能触发几分钟的 Agent 回复。
        // 同步 await 会让 sidecar 判定失败并重放，导致重复回复/重复点评。
        ingestChain = ingestChain
          .then(() => adapter.ingest(message))
          .then((result) => {
            if (result && result.action === "failed") {
              console.warn(`[dafeiyu-wechat] ingest 处理失败：${result.reason ?? "未知原因"}`);
            }
          })
          .catch((err) => {
            console.error("[dafeiyu-wechat] ingest 处理异常：", err);
          });
        sendJson(res, 200, { ok: true, accepted: true });
        return;
      }

      case "POST /internal/window": {
        // 按配置里的窗口几何定位并置前微信窗口（面板「应用窗口位置」用）。
        const result = await adapter.prepareWindow();
        sendJson(res, 200, { ok: result.ok === true, ...result });
        return;
      }

      case "GET /internal/groups": {
        // 面板勾选白名单用：列机器人在的所有群（id + 群名 + 是否已白名单）。
        sendJson(res, 200, { ok: true, groups: await adapter.listGroups() });
        return;
      }

      case "POST /internal/gewu/check": {
        // 手动查漏：回扫格物班群消息，把漏掉的心得补录；补点评只给 10 分钟内的。
        // 可带 {"since": 10 位 Unix 秒} 指定回扫起点（一次性补历史，不推进水位）。
        const body = await readJsonBody(req, { optional: true });
        const sinceRaw = Number(body.since ?? 0);
        const since = Number.isFinite(sinceRaw) && sinceRaw > 0 ? Math.floor(sinceRaw) : undefined;
        // 跟实时 ingest 排同一条队：查漏也在读改写 archive.json，
        // 不串行会和刚进来的新心得互相覆盖（sentAt 被写丢过）。
        const run = ingestChain.then(() => adapter.checkGewu({ since }));
        ingestChain = run.catch(() => {});
        const result = await run;
        sendJson(res, 200, result);
        return;
      }

      case "POST /internal/gewu/backfill": {
        // 补发某天「有点评但没发进群」的点评（按群限流，一次最多 5 条）。
        const body = await readJsonBody(req);
        const date = String(body.date ?? "").trim();
        if (!date) throw new ControlError(400, "date 不能为空（如 2026年12月8日）");
        const result = await adapter.backfillGewu(date, Number(body.max ?? 2));
        sendJson(res, 200, result);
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
        const next = store.save(patch);
        if (!next) throw new ControlError(500, "配置写盘失败，未生效");
        sendJson(res, 200, { ok: true, config: applied(next), restartRequired: [] });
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
    log(`[control] 微信控制口已启动：http://127.0.0.1:${port}（需 X-Control-Token）`);
  });

  return { server, port };
}