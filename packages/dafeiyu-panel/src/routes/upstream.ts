/**
 * 只读/受控上游探测（B 站插件 / QQ 控制口）。
 *
 * 统一返回结构，前端只按 reachable / ok 渲染，不自行推断结论：
 *   { ok, reachable, upstreamStatus?, data?, error?, at }
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { sendJson } from "../http.js";
import { loopbackFetch, type LoopbackInit, type LoopbackTarget } from "../loopback.js";
import { redactDeep } from "../redact.js";

export type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

export interface UpstreamResult {
  ok: boolean;
  reachable: boolean;
  /** 仅在「面板侧缺配置、根本没发出请求」时为 false。 */
  configured?: boolean;
  upstreamStatus?: number;
  data?: unknown;
  error?: string;
  at: string;
}

export async function readUpstream(
  target: LoopbackTarget,
  path: string,
  init: LoopbackInit = {},
): Promise<UpstreamResult> {
  const at = new Date().toISOString();
  try {
    const response = await loopbackFetch(target, path, init);
    return {
      ok: response.ok,
      reachable: true,
      upstreamStatus: response.status,
      data: redactDeep(response.json ?? { raw: response.body }),
      at,
    };
  } catch (error) {
    return {
      ok: false,
      reachable: false,
      error: error instanceof Error ? error.message : String(error),
      at,
    };
  }
}

/** 把上游探测结果直接作为 200 响应体（读取失败也是「真实状态」，不伪造）。 */
export function replyUpstream(res: ServerResponse, result: UpstreamResult): void {
  sendJson(res, 200, result);
}