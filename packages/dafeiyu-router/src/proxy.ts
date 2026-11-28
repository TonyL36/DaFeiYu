import { route, type RouteDecision } from "./route";
import { loadRegistry, hasKey, type ProviderConfig, type Registry } from "./config";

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
        // content can be an array of content parts (text / image_url / ...)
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

/** Decide which provider should handle this request. */
export function decide(
  body: ChatCompletionBody,
  registry: Registry,
  env: NodeJS.ProcessEnv = process.env,
): RouteDecision {
  const text = extractUserText(body);
  return route({ text }, registry, { env, requireKey: true });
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
  // strip any leftover key the client might have sent; we re-inject ours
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

/**
 * Forward a chat-completions request to the chosen upstream provider.
 * Returns the upstream Response so the caller can stream it back verbatim.
 */
export async function forwardChatCompletion(
  body: ChatCompletionBody,
  provider: ProviderConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Response> {
  const { url, headers, body: upstreamBody } = buildUpstreamRequest(body, provider, env);
  const resp = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(upstreamBody),
  });
  return resp;
}

export interface RouterContext {
  registry: Registry;
  env: NodeJS.ProcessEnv;
}

export function loadContext(configPath: string, env: NodeJS.ProcessEnv = process.env): RouterContext {
  return { registry: loadRegistry(configPath), env };
}

export { hasKey };
