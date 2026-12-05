import { route, fallbackChain, type RouteDecision } from "./route";
import { loadRegistry, hasKey, type ProviderConfig, type Registry } from "./config";
import type { Category } from "./classify";
import { applySelection, type Selection } from "./selection";

/** OpenAI chat-completions request body (the subset we care about). */
export interface ChatCompletionBody {
  model?: string;
  messages?: Array<{ role?: string; content?: unknown }>;
  stream?: boolean;
  [key: string]: unknown;
}

/** Pull the last user-role message text out of a chat-completions body. */
export function extractUserText(body: ChatCompletionBody): string {
  const messages = body.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === "user") {
      const c = m.content;
      if (typeof c === "string") return c;
      if (Array.isArray(c)) {
        const textParts = c
          .map((p) => (p && typeof p === "object" && "text" in p ? String((p as { text: unknown }).text) : ""))
          .filter(Boolean);
        if (textParts.length) return textParts.join("\n");
      }
      return String(c ?? "");
    }
  }
  return "";
}

/** Whether the last user message carries an image (content part with image_url). */
export function hasImage(body: ChatCompletionBody): boolean {
  const messages = body.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === "user" && Array.isArray(m.content)) {
      return m.content.some(
        (p) => p && typeof p === "object" && ("image_url" in p || (p as { type?: string }).type === "image_url"),
      );
    }
  }
  return false;
}

/** Decide which provider should handle this request (运行时选择覆盖后)。 */
export function decide(
  body: ChatCompletionBody,
  registry: Registry,
  env: NodeJS.ProcessEnv = process.env,
  selection: Selection | null = null,
): RouteDecision {
  const text = extractUserText(body);
  const decision = route({ text, hasImage: hasImage(body) }, registry, { env, requireKey: true });
  return applySelection(decision, selection, registry, env);
}

/**
 * Build the real upstream request: swap model for the provider's model,
 * inject the real API key, and point at the provider's base_url.
 */
export function buildUpstreamRequest(
  body: ChatCompletionBody,
  provider: ProviderConfig,
  env: NodeJS.ProcessEnv = process.env,
): { url: string; headers: Record<string, string>; body: ChatCompletionBody } {
  const key = env[provider.api_key_env] ?? "";
  const upstreamBody: ChatCompletionBody = { ...body, model: provider.model };
  const url = joinUrl(provider.base_url, "chat/completions");
  return {
    url,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${key}`,
    },
    body: upstreamBody,
  };
}

function joinUrl(base: string, path: string): string {
  const b = base.replace(/\/+$/, "");
  const p = path.replace(/^\/+/, "");
  return `${b}/${p}`;
}

/** HTTP status codes that should trigger a fallback to the next provider. */
export const FALLBACK_STATUSES = new Set([429, 500, 502, 503, 504]);

/**
 * Forward a chat-completions request, trying providers in fallback-chain order
 * when the upstream returns a retryable status (429 / 5xx). Returns the first
 * non-retryable response.
 */
export async function forwardChatCompletion(
  body: ChatCompletionBody,
  decision: RouteDecision,
  registry: Registry,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ response: Response; provider: ProviderConfig }> {
  const chain = fallbackChain(decision, registry, env);
  let lastResp: Response | null = null;

  for (const provider of chain) {
    const { url, headers, body: upstreamBody } = buildUpstreamRequest(body, provider, env);
    const resp = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(upstreamBody),
    });
    if (!FALLBACK_STATUSES.has(resp.status)) {
      return { response: resp, provider };
    }
    lastResp = resp;
    // drain the body so the connection can be reused/freed
    try { await resp.arrayBuffer(); } catch { /* ignore */ }
  }

  // All providers failed with retryable statuses; return the last one.
  return { response: lastResp!, provider: chain[chain.length - 1] };
}

export interface RouterContext {
  registry: Registry;
  env: NodeJS.ProcessEnv;
}

export function loadContext(configPath: string, env: NodeJS.ProcessEnv = process.env): RouterContext {
  return { registry: loadRegistry(configPath), env };
}

export { hasKey };
export type { Category };
