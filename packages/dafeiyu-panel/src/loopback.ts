/**
 * 回环子请求（设计 §5 出站控制 / C14）。
 *
 * 只允许访问五个硬编码目标，不接受任何外部传入的 host/URL：
 *   - dsh    ：B 站值班插件 HTTP API（127.0.0.1:3080，回环访问零 token）
 *   - qq     ：QQ 进程内部控制口（127.0.0.1:8081，需 control token）
 *   - napcat ：NapCat WebUI API（127.0.0.1:6099，需 WebUI 令牌换 Credential）
 *   - router ：模型路由代理（127.0.0.1:8787，仅供人设提案调模型，设计 §9 R-7）
 *   - wechat ：微信通道内部控制口（127.0.0.1:8083，需 control token）
 *
 * 统一 5s 超时 + 1 MiB 响应上限，超限或非白名单一律抛错。
 */

export type LoopbackTarget = "dsh" | "qq" | "napcat" | "router" | "wechat";

export const LOOPBACK_BASE: Record<LoopbackTarget, string> = {
  dsh: "http://127.0.0.1:3080",
  qq: "http://127.0.0.1:8081",
  napcat: "http://127.0.0.1:6099",
  router: "http://127.0.0.1:8787",
  wechat: "http://127.0.0.1:8083",
};

export const LOOPBACK_TIMEOUT_MS = 5_000;
export const LOOPBACK_MAX_BYTES = 1024 * 1024;

export interface LoopbackResponse {
  status: number;
  ok: boolean;
  contentType: string;
  body: string;
  json?: unknown;
}

export interface LoopbackInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  /**
   * 覆盖默认超时。默认 5s 面向「本机读状态」；调模型这类慢操作要显式放宽
   * （见 `routes/persona.ts`），否则真实推理会被当成「连不上」。
   */
  timeoutMs?: number;
}

function assertTarget(target: string): asserts target is LoopbackTarget {
  if (!(target in LOOPBACK_BASE)) {
    throw new Error(`回环目标 ${target} 不在白名单（只允许 dsh / qq / napcat / router / wechat）`);
  }
}

function assertPath(path: string): void {
  if (!path.startsWith("/")) throw new Error("回环路径必须以 / 开头");
  if (path.length > 1024) throw new Error("回环路径过长");
  if (/[\\\0]|\.\./.test(path)) throw new Error(`回环路径含非法片段：${path}`);
}

/** 发起一次受限的回环请求。非白名单目标、超时、超大响应都会抛错。 */
export async function loopbackFetch(
  target: LoopbackTarget,
  path: string,
  init: LoopbackInit = {},
): Promise<LoopbackResponse> {
  assertTarget(target);
  assertPath(path);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), init.timeoutMs ?? LOOPBACK_TIMEOUT_MS);
  try {
    const res = await fetch(LOOPBACK_BASE[target] + path, {
      method: init.method ?? "GET",
      headers: init.headers,
      body: init.body,
      signal: controller.signal,
      redirect: "error",
    });

    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.byteLength > LOOPBACK_MAX_BYTES) {
      throw new Error(`回环响应超过 ${LOOPBACK_MAX_BYTES} 字节上限`);
    }

    const contentType = res.headers.get("content-type") ?? "";
    const body = buffer.toString("utf8");
    let json: unknown;
    if (contentType.includes("application/json")) {
      try {
        json = JSON.parse(body);
      } catch {
        json = undefined;
      }
    }

    return { status: res.status, ok: res.ok, contentType, body, json };
  } finally {
    clearTimeout(timer);
  }
}