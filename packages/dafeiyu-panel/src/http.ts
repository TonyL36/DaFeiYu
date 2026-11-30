/**
 * 小型 HTTP 工具：统一 JSON 响应与查询串解析。
 */
import type { IncomingMessage, ServerResponse } from "node:http";

/** 统一 JSON 响应：no-store + nosniff，且不发任何 CORS 头；extraHeaders 用于下发会话 Cookie。 */
export function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(body);
}

/** 只取查询串；pathname 由调用方另行取原始值做安全检查。 */
export function queryOf(req: IncomingMessage): URLSearchParams {
  const raw = req.url ?? "/";
  const index = raw.indexOf("?");
  return new URLSearchParams(index === -1 ? "" : raw.slice(index + 1));
}