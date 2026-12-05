/**
 * 微信通道（只读状态 + 运行时配置写面 + 受控动作），与 `routes/qq.ts` / `routes/account.ts` 同构。
 *
 * - GET  /api/wechat/state       代理微信控制口 GET /internal/state（在线/身份/监听/插件）
 * - GET  /api/wechat/config      代理 GET /internal/config（改之前是什么）
 * - GET  /api/wechat/groups      代理 GET /internal/groups（全部群列表，白名单勾选用）
 * - POST /api/wechat/config      白名单合并写入 POST /internal/config（需 sudo，落审计 before/after）
 * - POST /api/wechat/send-owner  给主人本人发一条私聊（收件人由服务端从 /internal/state 取）
 * - POST /api/wechat/window      按当前配置几何重新定位并置前微信窗口（需 sudo，落审计）
 *
 * 控制口需要 DAFEIYU_WECHAT_CONTROL_TOKEN；面板侧同名环境变量没配时如实返回 configured:false，
 * 不伪造在线、也不发任何请求。真源是微信进程的 `data/wechat/config.json`（`ConfigStore` 原子写），
 * 面板只转发 + 审计，不落盘。
 */
import { HttpError } from "../errors.js";
import { sendJson } from "../http.js";
import { readJsonObject } from "../middleware/limits.js";
import type { AuditLog } from "../store/audit.js";
import { readUpstream, replyUpstream, type Handler, type UpstreamResult } from "./upstream.js";

/** 微信控制口的读写入口。 */
export const WECHAT_STATE_PATH = "/internal/state";
export const WECHAT_CONFIG_PATH = "/internal/config";
export const WECHAT_SEND_PRIVATE_PATH = "/internal/send-private";
/** 按配置几何定位并置前微信窗口（面板「应用窗口位置」用）。 */
export const WECHAT_WINDOW_PATH = "/internal/window";
/** 一键重连：重新探活 sidecar、必要时重启 listener（面板「重新连接」用）。 */
export const WECHAT_RECONNECT_PATH = "/internal/reconnect";
/** 全部群列表（含名称与是否已白名单，面板「加载所有群」勾选用）。 */
export const WECHAT_GROUPS_PATH = "/internal/groups";

export const WECHAT_SEND_TEXT_MAX = 2_000;

/** 与 `packages/dafeiyu-wechat/src/config.ts` 对齐的上限（面板不依赖那个包，故此处重复声明）。 */
export const WECHAT_GROUPS_LIMIT = 50;
export const WECHAT_TRIGGERS_LIMIT = 10;
export const WECHAT_HISTORY_LIMIT = 50;
export const WECHAT_GROUP_WINDOW_MIN_MS = 1_000;
export const WECHAT_GROUP_WINDOW_MAX_MS = 600_000;
export const WECHAT_GROUP_REPLY_MAX = 20;
/** 窗口位置允许负值（多显示器在左侧时 x 可为负）；与微信侧 config.ts 对齐。 */
export const WECHAT_WINDOW_POS_MIN = -10_000;
export const WECHAT_WINDOW_POS_MAX = 10_000;
export const WECHAT_WINDOW_SIZE_MIN = 200;
export const WECHAT_WINDOW_SIZE_MAX = 8_000;

/**
 * 微信侧的占位主人 wxid（`DEFAULT_OWNER_WXID`）：真配置没填时状态里就是它。
 * 拿它当收件人只会白发一次，故在面板侧直接判为「主人未知」。
 */
const OWNER_PLACEHOLDER = "wxid_owner0001";

/** 可写字段白名单：与微信侧 `WECHAT_CONFIG_KEYS` 一致（端口类不可写）。 */
type FieldKind =
  | "bool"
  | "wxid"
  | "alias"
  | "groups"
  | "triggers"
  | "window"
  | "reply"
  | "history"
  | "windowPos"
  | "windowSize"
  | "replyMode"
  | "replyStrategy";

export const WECHAT_CONFIG_FIELDS: Record<string, FieldKind> = {
  enabled: "bool",
  ownerWxid: "wxid",
  ownerAlias: "alias",
  groups: "groups",
  groupTriggers: "triggers",
  groupReplyWindowMs: "window",
  groupReplyMax: "reply",
  groupReplyMode: "replyMode",
  groupReplyStrategy: "replyStrategy",
  historyMaxMessages: "history",
  windowX: "windowPos",
  windowY: "windowPos",
  windowWidth: "windowSize",
  windowHeight: "windowSize",
};

function assertText(name: string, value: unknown, max: number): string {
  if (typeof value !== "string") throw new HttpError(400, `${name} 必须是字符串`);
  const text = value.trim();
  if (!text) throw new HttpError(400, `${name} 不能为空`);
  if (text.length > max) throw new HttpError(400, `${name} 超过 ${max} 字上限`);
  if (/[\u0000-\u001f\u007f]/.test(text)) throw new HttpError(400, `${name} 不能包含控制字符`);
  return text;
}

function assertStrings(name: string, value: unknown, limit: number, maxChars: number, allowEmpty: boolean): string[] {
  if (!Array.isArray(value)) throw new HttpError(400, `${name} 必须是字符串数组`);
  if (!value.length && !allowEmpty) throw new HttpError(400, `${name} 不能为空数组（微信侧会回落到内置默认值）`);
  if (value.length > limit) throw new HttpError(400, `${name} 最多 ${limit} 项`);
  return value.map((item, index) => assertText(`${name}[${index}]`, item, maxChars));
}

function assertInt(name: string, value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value)) throw new HttpError(400, `${name} 必须是整数`);
  if (value < min || value > max) throw new HttpError(400, `${name} 必须在 ${min}–${max} 之间`);
  return value;
}

function assertField(name: string, kind: FieldKind, value: unknown): unknown {
  switch (kind) {
    case "bool":
      if (typeof value !== "boolean") throw new HttpError(400, `${name} 必须是布尔值`);
      return value;
    case "wxid":
      return assertText(name, value, 64);
    case "alias":
      // 别名只用于日志与文档；微信侧忽略空值，所以空串在面板这层就拒掉，免得「改了没生效」。
      return assertText(name, value, 64);
    case "groups": {
      // 空数组是合法值：= 不响应任何群（本期默认就留空）。
      // 白名单现在既收群 id（xxx@chatroom），也收群名（如「群聊测试」）；
      // 群 id 不允许空白字符，群名也按同一口径收紧了（有空格的名字先改名再加白名单）。
      const items = [...new Set(assertStrings(name, value, WECHAT_GROUPS_LIMIT, 64, true))];
      for (const item of items) {
        if (/\s/.test(item)) throw new HttpError(400, `${name} 不能包含空白字符：${item}`);
      }
      return items;
    }
    case "triggers":
      return assertStrings(name, value, WECHAT_TRIGGERS_LIMIT, 20, false);
    case "window":
      return assertInt(name, value, WECHAT_GROUP_WINDOW_MIN_MS, WECHAT_GROUP_WINDOW_MAX_MS);
    case "reply":
      return assertInt(name, value, 1, WECHAT_GROUP_REPLY_MAX);
    case "history":
      return assertInt(name, value, 1, WECHAT_HISTORY_LIMIT);
    case "replyMode": {
      const text = assertText(name, value, 16);
      if (text !== "quote" && text !== "at" && text !== "text") {
        throw new HttpError(400, `${name} 只接受 quote / at / text`);
      }
      return text;
    }
    case "replyStrategy": {
      const text = assertText(name, value, 16);
      if (text !== "monitor" && text !== "all" && text !== "mention") {
        throw new HttpError(400, `${name} 只接受 monitor / all / mention`);
      }
      return text;
    }
    case "windowPos":
      // 多显示器在左侧时 x 可为负，故允许负值；越界在面板这层就拒掉，别等微信侧静默 clamp。
      return assertInt(name, value, WECHAT_WINDOW_POS_MIN, WECHAT_WINDOW_POS_MAX);
    case "windowSize":
      return assertInt(name, value, WECHAT_WINDOW_SIZE_MIN, WECHAT_WINDOW_SIZE_MAX);
  }
}

/** 微信控制口令牌；面板侧没配就是空串（不伪造在线）。 */
export function wechatControlToken(): string {
  return String(process.env.DAFEIYU_WECHAT_CONTROL_TOKEN ?? "").trim();
}

function notConfigured(): UpstreamResult {
  return {
    ok: false,
    reachable: false,
    configured: false,
    error: "面板未配置 DAFEIYU_WECHAT_CONTROL_TOKEN，无法访问微信控制口",
    at: new Date().toISOString(),
  };
}

/** 读一次微信控制口状态；缺 token 时直接返回 configured:false，不发任何请求。 */
export async function readWeChatState(): Promise<UpstreamResult> {
  const token = wechatControlToken();
  if (!token) return notConfigured();
  return readUpstream("wechat", WECHAT_STATE_PATH, { headers: { "X-Control-Token": token } });
}

export const handleWeChatState: Handler = async (_req, res) => {
  replyUpstream(res, await readWeChatState());
};

type Probe = (
  target: "wechat",
  path: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<UpstreamResult>;

export interface WeChatRoutes {
  readConfig: Handler;
  readGroups: Handler;
  writeConfig: Handler;
  sendOwner: Handler;
  applyWindow: Handler;
  reconnect: Handler;
}

async function record(audit: AuditLog, action: string, target: string, result: string, before?: unknown, after?: unknown): Promise<void> {
  try {
    await audit.append({ actor: "owner", action, target, before, after, result });
  } catch (error) {
    console.error("[panel] 审计写入失败：", error);
  }
}

export function wechatRoutes(audit: AuditLog, probe: Probe = readUpstream): WeChatRoutes {
  /** 只读：账号页展示「改之前是什么」，不审计。 */
  const readConfig: Handler = async (_req, res) => {
    const token = wechatControlToken();
    if (!token) {
      sendJson(res, 200, notConfigured());
      return;
    }
    replyUpstream(res, await probe("wechat", WECHAT_CONFIG_PATH, { headers: { "X-Control-Token": token } }));
  };

  /** 只读：全部群列表（面板「加载所有群」勾选白名单用），不审计。 */
  const readGroups: Handler = async (_req, res) => {
    const token = wechatControlToken();
    if (!token) {
      sendJson(res, 200, notConfigured());
      return;
    }
    replyUpstream(res, await probe("wechat", WECHAT_GROUPS_PATH, { headers: { "X-Control-Token": token } }));
  };

  const writeConfig: Handler = async (req, res) => {
    const body = await readJsonObject(req, 16 * 1024);

    const unknown = Object.keys(body).filter((key) => !(key in WECHAT_CONFIG_FIELDS));
    if (unknown.length) throw new HttpError(400, `不允许写入的字段：${unknown.join(" / ")}`);

    const patch: Record<string, unknown> = {};
    for (const [name, kind] of Object.entries(WECHAT_CONFIG_FIELDS)) {
      if (!(name in body)) continue;
      patch[name] = assertField(name, kind, body[name]);
    }
    if (!Object.keys(patch).length) throw new HttpError(400, "没有可写入的字段");

    const token = wechatControlToken();
    if (!token) {
      sendJson(res, 200, notConfigured());
      return;
    }

    const before = await probe("wechat", WECHAT_CONFIG_PATH, { headers: { "X-Control-Token": token } });
    const result = await probe("wechat", WECHAT_CONFIG_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Control-Token": token },
      body: JSON.stringify(patch),
    });

    await record(
      audit,
      "wechat.config.update",
      `wechat:${WECHAT_CONFIG_PATH}`,
      result.ok ? "ok" : `reachable=${result.reachable} upstream=${result.upstreamStatus ?? "-"}`,
      (before.data as { config?: unknown } | undefined)?.config,
      { patch, config: (result.data as { config?: unknown } | undefined)?.config },
    );

    replyUpstream(res, result);
  };

  const sendOwner: Handler = async (req, res) => {
    const body = await readJsonObject(req, 4 * 1024);
    const unknown = Object.keys(body).filter((key) => key !== "text");
    if (unknown.length) throw new HttpError(400, `只接受 text 字段，不认识的字段：${unknown.join(" / ")}`);
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) throw new HttpError(400, "text 不能为空");
    if (text.length > WECHAT_SEND_TEXT_MAX) throw new HttpError(400, `text 超过 ${WECHAT_SEND_TEXT_MAX} 字上限`);

    const token = wechatControlToken();
    if (!token) {
      sendJson(res, 200, notConfigured());
      return;
    }

    // 收件人由微信控制口的状态给出，请求体里没有收件人字段（与 QQ 的 C7 一致）。
    const snapshot = await probe("wechat", WECHAT_STATE_PATH, { headers: { "X-Control-Token": token } });
    const ownerWxid = String((snapshot.data as { ownerWxid?: unknown } | undefined)?.ownerWxid ?? "").trim();
    if (!snapshot.ok || !ownerWxid || ownerWxid === OWNER_PLACEHOLDER) {
      await record(
        audit,
        "wechat.send-owner",
        `wechat:${WECHAT_STATE_PATH}`,
        snapshot.ok ? "owner-unknown" : `reachable=${snapshot.reachable} upstream=${snapshot.upstreamStatus ?? "-"}`,
      );
      replyUpstream(res, {
        ok: false,
        reachable: snapshot.reachable,
        upstreamStatus: snapshot.upstreamStatus,
        error: snapshot.ok ? "取不到主人 wxid（微信侧可能仍在用占位值），未发送" : "读不到微信控制口状态，未发送",
        at: new Date().toISOString(),
      });
      return;
    }

    const result = await probe("wechat", WECHAT_SEND_PRIVATE_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Control-Token": token },
      body: JSON.stringify({ to: ownerWxid, text }),
    });
    await record(
      audit,
      "wechat.send-owner",
      `wechat:${WECHAT_SEND_PRIVATE_PATH}`,
      result.ok ? "ok" : `reachable=${result.reachable} upstream=${result.upstreamStatus ?? "-"}`,
    );
    replyUpstream(res, result);
  };

  /**
   * 按当前配置几何重新定位并置前微信窗口（幂等，不改任何持久状态）。
   * 几何真源仍是 `data/wechat/config.json`；这里只是把它「再应用一次」，
   * 用于窗口被手动挪走后一键归位，不必先改一个值再保存。
   */
  const applyWindow: Handler = async (_req, res) => {
    const token = wechatControlToken();
    if (!token) {
      sendJson(res, 200, notConfigured());
      return;
    }
    const result = await probe("wechat", WECHAT_WINDOW_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Control-Token": token },
      body: JSON.stringify({}),
    });
    await record(
      audit,
      "wechat.window.apply",
      `wechat:${WECHAT_WINDOW_PATH}`,
      result.ok ? "ok" : `reachable=${result.reachable} upstream=${result.upstreamStatus ?? "-"}`,
      undefined,
      (result.data as { rect?: unknown } | undefined)?.rect,
    );
    replyUpstream(res, result);
  };

  /**
   * 一键重连：让微信控制口重新探活 sidecar、必要时重启 listener（幂等）。
   * 掉线后由用户手动触发；面板不自动重连（与 QQ 一键重登同口径）。
   */
  const reconnect: Handler = async (_req, res) => {
    const token = wechatControlToken();
    if (!token) {
      sendJson(res, 200, notConfigured());
      return;
    }
    const result = await probe("wechat", WECHAT_RECONNECT_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Control-Token": token },
      body: JSON.stringify({}),
    });
    await record(
      audit,
      "wechat.reconnect",
      `wechat:${WECHAT_RECONNECT_PATH}`,
      result.ok ? "ok" : `reachable=${result.reachable} upstream=${result.upstreamStatus ?? "-"}`,
    );
    replyUpstream(res, result);
  };

  return { readConfig, readGroups, writeConfig, sendOwner, applyWindow, reconnect };
}