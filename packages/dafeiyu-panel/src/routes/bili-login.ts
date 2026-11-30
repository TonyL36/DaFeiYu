/**
 * B 站扫码重登（只代理，不接触凭证）。
 *
 * - POST /api/bili/login/start：代理 POST /api/bili-duty/login/start，qr 以 data:image/png;base64 原样透传
 * - POST /api/bili/login/poll ：请求体只接受 { key }，代理 POST /api/bili-duty/login/poll
 *
 * 两条都受限流约束（U9）：发起 3s、轮询 1s；超频 429 并写审计。
 * 发起事件与「成功/过期」结果写审计；凭证由插件写盘，面板不读取、不回显。
 */
import { HttpError } from "../errors.js";
import type { LoopbackInit } from "../loopback.js";
import { readJsonObject, RateLimiter } from "../middleware/limits.js";
import type { AuditLog } from "../store/audit.js";
import { readUpstream, replyUpstream, type Handler, type UpstreamResult } from "./upstream.js";

export const LOGIN_START_MIN_INTERVAL_MS = 3_000;
export const LOGIN_POLL_MIN_INTERVAL_MS = 1_000;

/** 上游 key 是随机串；只放行保守字符集，杜绝把用户输入拼进别处。 */
const KEY_SHAPE = /^[A-Za-z0-9_-]{1,128}$/;

const START_PATH = "/api/bili-duty/login/start";
const POLL_PATH = "/api/bili-duty/login/poll";

type Probe = (target: "dsh", path: string, init?: LoopbackInit) => Promise<UpstreamResult>;

export interface BiliLoginRoutes {
  start: Handler;
  poll: Handler;
}

export function biliLoginRoutes(
  audit: AuditLog,
  limiter: RateLimiter = new RateLimiter(),
  probe: Probe = readUpstream,
): BiliLoginRoutes {
  /** 同一个 key 的终态只上报一次，避免每轮轮询重复刷审计。 */
  const reported = new Set<string>();

  async function record(action: string, target: string, result: string): Promise<void> {
    try {
      await audit.append({ actor: "owner", action, target, result });
    } catch (error) {
      console.error("[panel] 审计写入失败：", error);
    }
  }

  function throttle(key: string, minIntervalMs: number, label: string): void {
    if (limiter.check(key, minIntervalMs)) return;
    const waitSec = Math.max(1, Math.ceil(limiter.remaining(key, minIntervalMs) / 1000));
    throw new HttpError(429, `${label} 过于频繁，请 ${waitSec} 秒后再试`);
  }

  const start: Handler = async (_req, res) => {
    try {
      throttle("bili.login.start", LOGIN_START_MIN_INTERVAL_MS, "登录发起");
    } catch (error) {
      await record("bili.login.start", `dsh:${START_PATH}`, "throttled");
      throw error;
    }
    reported.clear();
    const result = await probe("dsh", START_PATH, { method: "POST" });
    await record(
      "bili.login.start",
      `dsh:${START_PATH}`,
      result.ok ? "ok" : `reachable=${result.reachable} upstream=${result.upstreamStatus ?? "-"}`,
    );
    replyUpstream(res, result);
  };

  const poll: Handler = async (req, res) => {
    const body = await readJsonObject(req, 2 * 1024);
    const extra = Object.keys(body).filter((key) => key !== "key");
    if (extra.length) throw new HttpError(400, `请求体只接受 key，不认识的字段：${extra.join(" / ")}`);
    const key = body.key;
    if (typeof key !== "string" || !KEY_SHAPE.test(key)) {
      throw new HttpError(400, "key 必须是 1-128 位字母、数字、下划线或连字符");
    }

    try {
      throttle("bili.login.poll", LOGIN_POLL_MIN_INTERVAL_MS, "轮询");
    } catch (error) {
      await record("bili.login.poll", `dsh:${POLL_PATH}`, "throttled");
      throw error;
    }

    const result = await probe("dsh", POLL_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key }),
    });

    const state = (result.data as { state?: unknown } | undefined)?.state;
    if ((state === "ok" || state === "expired") && !reported.has(key)) {
      reported.add(key);
      await record("bili.login.poll", `dsh:${POLL_PATH}`, String(state));
    }
    replyUpstream(res, result);
  };

  return { start, poll };
}