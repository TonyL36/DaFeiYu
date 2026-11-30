/**
 * QQ 一键重登（设计 §9 R-3 落地方案：面板代理 NapCat WebUI API，不接管管理面）。
 *
 *   GET  /api/qq/login/state  只读：登录态 + 快速登录账号 + 二维码图片（NapCat 已生成时）
 *   POST /api/qq/login/start  起一轮：`{ quick: <uin> }` 一键快速登录；不带 quick 则取二维码
 *   POST /api/qq/login/poll   取状态；`{ refresh: true }` 时先刷新二维码
 *
 * 限流（U9）：发起 3s、轮询 1s，超频 429 并写审计。终态（登录成功 / 出错）只上报一次，避免刷屏。
 * 二维码图片来自 NapCat 自己写下的 `napcat-shell/cache/qrcode.png`（面板零依赖，不自己画二维码）。
 */
import type { PanelConfig } from "../config.js";
import { HttpError } from "../errors.js";
import { sendJson } from "../http.js";
import { readJsonObject, RateLimiter } from "../middleware/limits.js";
import {
  napcatClient,
  NAPCAT_QRCODE_PATH,
  NAPCAT_QUICK_LIST_PATH,
  NAPCAT_QUICK_SET_PATH,
  NAPCAT_REFRESH_PATH,
  NAPCAT_STATUS_PATH,
  type NapCatClient,
  type NapCatResult,
} from "../napcat.js";
import type { AuditLog } from "../store/audit.js";
import type { Handler } from "./upstream.js";

export const QQ_LOGIN_START_MIN_INTERVAL_MS = 3_000;
export const QQ_LOGIN_POLL_MIN_INTERVAL_MS = 1_000;

export interface QqLoginRoutes {
  state: Handler;
  start: Handler;
  poll: Handler;
}

/** 取登录态与终态判定的字段子集。 */
interface StatusView {
  isLogin?: unknown;
  isOffline?: unknown;
  loginError?: unknown;
  loginPhase?: unknown;
}

export function qqLoginRoutes(
  config: PanelConfig,
  audit: AuditLog,
  client: NapCatClient = napcatClient(config),
  limiter: RateLimiter = new RateLimiter(),
): QqLoginRoutes {
  /** 终态 / 同类失败只上报一次。 */
  const reported = new Set<string>();

  async function recordOnce(key: string, result: string): Promise<void> {
    if (reported.has(key)) return;
    reported.add(key);
    try {
      await audit.append({ actor: "owner", action: "qq.login", target: "napcat", result });
    } catch (error) {
      console.error("[panel] 审计写入失败：", error);
    }
  }

  function throttle(key: string, minIntervalMs: number, label: string): void {
    if (limiter.check(key, minIntervalMs)) return;
    const waitSec = Math.max(1, Math.ceil(limiter.remaining(key, minIntervalMs) / 1000));
    throw new HttpError(429, `${label} 过于频繁，请 ${waitSec} 秒后再试`);
  }

  /** 登录态 + 快速登录账号 + 二维码图片，一次取齐（UI 一次渲染不再补请求）。 */
  async function snapshot(): Promise<NapCatResult> {
    const status = await client.call(NAPCAT_STATUS_PATH, {});
    if (!status.ok) return status;

    const [quick, qr] = await Promise.all([client.call(NAPCAT_QUICK_LIST_PATH, {}), client.qrcodeImage()]);
    return {
      ...status,
      data: {
        status: status.data,
        accounts: quick.ok ? (quick.data ?? []) : [],
        qrcode: qr?.dataUrl ?? null,
        qrcodeAt: qr?.at ?? null,
      },
    };
  }

  /** 登录态里的终态：登录成功 / 掉线 / 明确报错。 */
  function terminalOf(view: unknown): string | null {
    const o = (view ?? {}) as StatusView;
    if (o.isLogin === true) return "online";
    if (typeof o.loginError === "string" && o.loginError) return `error:${o.loginError}`;
    if (o.isOffline === true) return "offline";
    return null;
  }

  const state: Handler = async (_req, res) => {
    sendJson(res, 200, await snapshot());
  };

  const start: Handler = async (req, res) => {
    const body = await readJsonObject(req, 2 * 1024);
    const extra = Object.keys(body).filter((key) => key !== "quick");
    if (extra.length) throw new HttpError(400, `请求体只接受 quick，不认识的字段：${extra.join(" / ")}`);

    let uin: number | null = null;
    if (body.quick !== undefined) {
      if (!Number.isInteger(body.quick) || (body.quick as number) <= 0) {
        throw new HttpError(400, "quick 必须是 QQ 号（正整数）");
      }
      uin = body.quick as number;
    }

    try {
      throttle("qq.login.start", QQ_LOGIN_START_MIN_INTERVAL_MS, "登录发起");
    } catch (error) {
      await recordOnce(`start-throttled:${Math.floor(Date.now() / 60_000)}`, "throttled");
      throw error;
    }
    reported.clear();

    if (uin !== null) {
      const quick = await client.call(NAPCAT_QUICK_SET_PATH, { uin });
      await recordOnce(
        `quick:${uin}:${quick.ok}`,
        quick.ok ? `quick:${uin} ok` : `quick:${uin} reachable=${quick.reachable} message=${quick.message ?? quick.error ?? "-"}`,
      );
      sendJson(res, 200, quick);
      return;
    }

    // 先刷新二维码；刷新不成就退回「生成二维码」（两种上游状态各有一个入口）。
    const refreshed = await client.call(NAPCAT_REFRESH_PATH, {});
    const result = refreshed.ok ? refreshed : await client.call(NAPCAT_QRCODE_PATH, {});
    await recordOnce(`start:${result.ok}`, result.ok ? "qrcode" : `reachable=${result.reachable} message=${result.message ?? result.error ?? "-"}`);
    sendJson(res, 200, result.ok ? await snapshot() : result);
  };

  const poll: Handler = async (req, res) => {
    const body = await readJsonObject(req, 2 * 1024);
    const extra = Object.keys(body).filter((key) => key !== "refresh");
    if (extra.length) throw new HttpError(400, `请求体只接受 refresh，不认识的字段：${extra.join(" / ")}`);

    try {
      throttle("qq.login.poll", QQ_LOGIN_POLL_MIN_INTERVAL_MS, "轮询");
    } catch (error) {
      await recordOnce(`poll-throttled:${Math.floor(Date.now() / 60_000)}`, "throttled");
      throw error;
    }

    if (body.refresh === true) {
      const refreshed = await client.call(NAPCAT_REFRESH_PATH, {});
      if (!refreshed.ok) {
        await recordOnce(`refresh-failed:${refreshed.message ?? refreshed.error ?? "-"}`, `refresh-failed:${refreshed.message ?? refreshed.error ?? "-"}`);
      }
    }

    const result = await snapshot();
    if (result.ok) {
      const terminal = terminalOf((result.data as { status?: unknown } | null)?.status);
      if (terminal) await recordOnce(`terminal:${terminal}`, terminal);
    }
    sendJson(res, 200, result);
  };

  return { state, start, poll };
}
