/**
 * 受控动作面（设计 §9「动作」行）。
 *
 * - POST /api/bili/run        让 B 站插件立刻跑一轮（60s 冷却 + 并发 1）
 * - POST /api/qq/send-owner   给主人本人发私聊（收件人由服务端决定，请求体只接受 text）
 *
 * 没有 shell、没有任意 URL、没有任意收件人；每个动作都写审计。
 */
import { HttpError } from "../errors.js";
import { sendJson } from "../http.js";
import { readJsonObject, RateLimiter } from "../middleware/limits.js";
import type { AuditLog } from "../store/audit.js";
import { qqControlToken } from "./qq.js";
import { readUpstream, replyUpstream, type Handler, type UpstreamResult } from "./upstream.js";

export const BILI_RUN_COOLDOWN_MS = 60_000;
export const SEND_OWNER_TEXT_MAX = 2_000;

const RUN_PATH = "/api/bili-duty/run";
const SEND_PRIVATE_PATH = "/internal/send-private";
const QQ_STATE_PATH = "/internal/state";

type Probe = (target: "dsh" | "qq", path: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<UpstreamResult>;

export interface ActionRoutes {
  biliRun: Handler;
  sendOwner: Handler;
}

async function record(audit: AuditLog, action: string, target: string, result: string): Promise<void> {
  try {
    await audit.append({ actor: "owner", action, target, result });
  } catch (error) {
    console.error("[panel] 审计写入失败：", error);
  }
}

export function actionRoutes(
  audit: AuditLog,
  limiter: RateLimiter = new RateLimiter(),
  probe: Probe = readUpstream,
): ActionRoutes {
  /** 同一时刻只允许一轮，避免手动连点把插件跑成并发任务。 */
  let running = false;

  const biliRun: Handler = async (_req, res) => {
    if (running) throw new HttpError(409, "已经有一轮在跑，等它结束再点");
    if (!limiter.check("bili.run", BILI_RUN_COOLDOWN_MS)) {
      const waitSec = Math.max(1, Math.ceil(limiter.remaining("bili.run", BILI_RUN_COOLDOWN_MS) / 1000));
      await record(audit, "bili.run", `dsh:${RUN_PATH}`, "cooldown");
      throw new HttpError(429, `刚跑过一轮，请 ${waitSec} 秒后再试`);
    }

    running = true;
    try {
      const result = await probe("dsh", RUN_PATH, { method: "POST" });
      await record(
        audit,
        "bili.run",
        `dsh:${RUN_PATH}`,
        result.ok ? "ok" : `reachable=${result.reachable} upstream=${result.upstreamStatus ?? "-"}`,
      );
      replyUpstream(res, result);
    } finally {
      running = false;
    }
  };

  const sendOwner: Handler = async (req, res) => {
    const body = await readJsonObject(req, 4 * 1024);
    const unknown = Object.keys(body).filter((key) => key !== "text");
    if (unknown.length) throw new HttpError(400, `只接受 text 字段，不认识的字段：${unknown.join(" / ")}`);
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) throw new HttpError(400, "text 不能为空");
    if (text.length > SEND_OWNER_TEXT_MAX) throw new HttpError(400, `text 超过 ${SEND_OWNER_TEXT_MAX} 字上限`);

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

    // 收件人由 QQ 控制口的状态给出，请求体里没有收件人字段（C7）。
    const state = await probe("qq", QQ_STATE_PATH, { headers: { "X-Control-Token": token } });
    const ownerId = Number((state.data as { ownerId?: unknown } | undefined)?.ownerId);
    if (!state.ok || !Number.isInteger(ownerId) || ownerId <= 0) {
      await record(audit, "qq.send-owner", `qq:${QQ_STATE_PATH}`, "owner-unknown");
      replyUpstream(res, {
        ok: false,
        reachable: state.reachable,
        upstreamStatus: state.upstreamStatus,
        error: "取不到主人 QQ 号，未发送",
        at: new Date().toISOString(),
      });
      return;
    }

    const result = await probe("qq", SEND_PRIVATE_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Control-Token": token },
      body: JSON.stringify({ to: ownerId, text }),
    });
    await record(
      audit,
      "qq.send-owner",
      `qq:${SEND_PRIVATE_PATH}`,
      result.ok ? "ok" : `reachable=${result.reachable} upstream=${result.upstreamStatus ?? "-"}`,
    );
    replyUpstream(res, result);
  };

  return { biliRun, sendOwner };
}