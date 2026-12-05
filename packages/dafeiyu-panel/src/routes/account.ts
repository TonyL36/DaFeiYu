/**
 * 主人账号写面（设计 §4「账号」行）——只代理 QQ 控制口，不落盘。
 *
 * `GET /api/account`：读回 QQ 侧当前运行时配置（账号页展示「改之前是什么」，只读、不审计）。
 * `POST /api/account/qq`：主人 QQ 号 / 群白名单 / 日报推送开关与收件人 / 历史条数 / 逐字保留天数 / 单轮超时。
 * 真源是 QQ 进程的 `data/qq/config.json`（`ConfigStore` 原子写），面板只转发 + 审计。
 *
 * - 字段白名单外的键一律 400（面板不做「顺手多写一个字段」的事）；
 * - 主人 QQ 号（R-1：撤销了「永久只读」）写入单独落审计并带 before/after；
 * - 该路由在 `server.ts` 里挂了 sudo 闸：改主人账号必须二次密码。
 */
import { HttpError } from "../errors.js";
import { sendJson } from "../http.js";
import { readJsonObject } from "../middleware/limits.js";
import type { AuditLog } from "../store/audit.js";
import { qqControlToken } from "./qq.js";
import { readUpstream, replyUpstream, type Handler, type UpstreamResult } from "./upstream.js";

/** QQ 控制口的读写入口。 */
export const QQ_CONFIG_PATH = "/internal/config";

/** 与 `packages/dafeiyu-qq/src/config.ts` 对齐的上限（面板不依赖那个包，故此处重复声明）。 */
export const HISTORY_MAX_LIMIT = 50;
export const RETENTION_DAYS_LIMIT = 90;
export const BILI_PUSH_TARGETS_LIMIT = 20;
/** 主人单轮上限的合法区间：1 分钟–1 小时（与 dafeiyu-qq 的 agent.ts 一致）。 */
export const AGENT_TIMEOUT_MIN_MS = 60_000;
export const AGENT_TIMEOUT_MAX_MS = 60 * 60_000;

type FieldKind = "owner" | "bool" | "uids" | "list" | "history" | "retention" | "timeout";

export const ACCOUNT_QQ_FIELDS: Record<string, FieldKind> = {
  ownerQQ: "owner",
  groups: "list",
  biliPushEnabled: "bool",
  biliPushTargets: "uids",
  historyMaxMessages: "history",
  retentionDays: "retention",
  agentTimeoutMs: "timeout",
};

function assertField(name: string, kind: FieldKind, value: unknown): void {
  if (kind === "list" || kind === "uids") {
    if (!Array.isArray(value) || value.some((v) => !Number.isInteger(v) || (v as number) <= 0)) {
      throw new HttpError(400, `${name} 必须是正整数数组（QQ 号）`);
    }
    if (kind === "uids" && value.length > BILI_PUSH_TARGETS_LIMIT) {
      throw new HttpError(400, `${name} 最多 ${BILI_PUSH_TARGETS_LIMIT} 个收件人`);
    }
    return;
  }
  if (kind === "bool") {
    if (typeof value !== "boolean") throw new HttpError(400, `${name} 必须是布尔值`);
    return;
  }
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new HttpError(400, `${name} 必须是整数`);
  }
  if (kind === "owner" && value <= 0) throw new HttpError(400, "ownerQQ 必须大于 0");
  if (kind === "history" && (value < 1 || value > HISTORY_MAX_LIMIT)) {
    throw new HttpError(400, `historyMaxMessages 必须在 1–${HISTORY_MAX_LIMIT} 之间`);
  }
  if (kind === "retention" && (value < 1 || value > RETENTION_DAYS_LIMIT)) {
    throw new HttpError(400, `retentionDays 必须在 1–${RETENTION_DAYS_LIMIT} 之间`);
  }
  if (kind === "timeout" && (value < AGENT_TIMEOUT_MIN_MS || value > AGENT_TIMEOUT_MAX_MS)) {
    throw new HttpError(
      400,
      `agentTimeoutMs 必须在 ${AGENT_TIMEOUT_MIN_MS}–${AGENT_TIMEOUT_MAX_MS} 毫秒（1–60 分钟）之间`,
    );
  }
}

type Probe = (
  target: "qq",
  path: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<UpstreamResult>;

export interface AccountRoutes {
  read: Handler;
  updateQq: Handler;
}

export function accountRoutes(audit: AuditLog, probe: Probe = readUpstream): AccountRoutes {
  /**
   * `GET /api/account`：读回 QQ 侧当前运行时配置（主人 QQ / 群白名单 / 推送开关与收件人 / 历史上限 / 保留天数）。
   * 账号页要能展示「改之前是什么」，否则 R-1 的 before/after 二次确认无从谈起。只读，不落盘、不审计。
   */
  const read: Handler = async (_req, res) => {
    const token = qqControlToken();
    if (!token) {
      sendJson(res, 200, {
        ok: false,
        reachable: false,
        configured: false,
        error: "面板未配置 DAFEIYU_QQ_CONTROL_TOKEN，无法访问 QQ 控制口",
        at: new Date().toISOString(),
      });
      return;
    }
    replyUpstream(res, await probe("qq", QQ_CONFIG_PATH, { headers: { "X-Control-Token": token } }));
  };

  const updateQq: Handler = async (req, res) => {
    const body = await readJsonObject(req, 8 * 1024);

    const unknown = Object.keys(body).filter((key) => !(key in ACCOUNT_QQ_FIELDS));
    if (unknown.length) throw new HttpError(400, `不允许写入的字段：${unknown.join(" / ")}`);

    const patch: Record<string, unknown> = {};
    for (const [name, kind] of Object.entries(ACCOUNT_QQ_FIELDS)) {
      if (!(name in body)) continue;
      assertField(name, kind, body[name]);
      patch[name] = body[name];
    }
    if (!Object.keys(patch).length) throw new HttpError(400, "没有可写入的字段");

    const token = qqControlToken();
    if (!token) {
      sendJson(res, 200, {
        ok: false,
        reachable: false,
        configured: false,
        error: "面板未配置 DAFEIYU_QQ_CONTROL_TOKEN，无法访问 QQ 控制口",
        at: new Date().toISOString(),
      });
      return;
    }

    const headers = { "Content-Type": "application/json", "X-Control-Token": token };
    const before = await probe("qq", QQ_CONFIG_PATH, { headers: { "X-Control-Token": token } });
    const result = await probe("qq", QQ_CONFIG_PATH, { method: "POST", headers, body: JSON.stringify(patch) });

    try {
      await audit.append({
        actor: "owner",
        action: "account.qq.update",
        target: `qq:${QQ_CONFIG_PATH}`,
        before: (before.data as { config?: unknown } | undefined)?.config,
        after: { patch, config: (result.data as { config?: unknown } | undefined)?.config },
        result: result.ok ? "ok" : `reachable=${result.reachable} upstream=${result.upstreamStatus ?? "-"}`,
      });
    } catch (error) {
      console.error("[panel] 审计写入失败：", error);
    }

    replyUpstream(res, result);
  };

  return { read, updateQq };
}
