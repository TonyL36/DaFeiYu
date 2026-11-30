/**
 * QQ 侧状态（只读）：代理 QQ 进程控制口的 GET /internal/state。
 *
 * 控制口需要 DAFEIYU_QQ_CONTROL_TOKEN；面板侧同名环境变量没配时如实显示「未配置」，不伪造在线。
 */
import { readUpstream, replyUpstream, type Handler, type UpstreamResult } from "./upstream.js";

/** QQ 控制口令牌；面板侧没配就是空串（不伪造在线）。 */
export function qqControlToken(): string {
  return String(process.env.DAFEIYU_QQ_CONTROL_TOKEN ?? "").trim();
}

/** 读一次 QQ 控制口状态；缺 token 时直接返回 configured:false，不发任何请求。 */
export async function readQQState(): Promise<UpstreamResult> {
  const token = qqControlToken();
  if (!token) {
    return {
      ok: false,
      reachable: false,
      configured: false,
      error: "面板未配置 DAFEIYU_QQ_CONTROL_TOKEN，无法访问 QQ 控制口",
      at: new Date().toISOString(),
    };
  }
  return readUpstream("qq", "/internal/state", { headers: { "X-Control-Token": token } });
}

export const handleQQState: Handler = async (_req, res) => {
  replyUpstream(res, await readQQState());
};