import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { decide, forwardChatCompletion, type ChatCompletionBody } from "./proxy";
import { loadDshCredentials, hasKey, loadMergedRegistry, type Registry } from "./config";
import { loadSelection } from "./selection";
import { importFrom3080 } from "./import";

const DEFAULT_PORT = 8787;
const DEFAULT_CONFIG = "dafeiyu.providers.yml";

export interface ServerOptions {
  port?: number;
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  registry?: Registry; // for tests; overrides configPath
  dshCredentialsPath?: string; // optional: load keys from DSH's .credentials.yaml
  selectionPath?: string; // optional: runtime tier→provider selection (JSON)
  importedPath?: string; // optional: auto-imported providers (merged, lower precedence)
  patch3080Path?: string; // optional: DSH web profile cordis.patch.yml (import source)
}

interface RouterState {
  registry: Registry;
  env: NodeJS.ProcessEnv;
}

/**
 * Start the dafeiyu router proxy.
 *
 * DSH points at http://localhost:<port>/v1 as if it were a single OpenAI-
 * compatible provider. The proxy classifies the user's message, picks the
 * right L1/L2 provider from the registry, and forwards the request.
 */
export function startServer(options: ServerOptions = {}) {
  const port = options.port ?? Number(process.env.DAFEIYU_ROUTER_PORT ?? DEFAULT_PORT);
  const configPath = options.configPath ?? process.env.DAFEIYU_ROUTER_CONFIG ?? DEFAULT_CONFIG;
  const baseEnv = { ...(options.env ?? process.env) } as NodeJS.ProcessEnv;

  // Reuse keys already stored in DSH so we never duplicate secrets.
  const credPath = options.dshCredentialsPath ?? process.env.DAFEIYU_DSH_CREDENTIALS;
  const selectionPath = options.selectionPath ?? process.env.DAFEIYU_ROUTER_SELECTION ?? "";
  const importedPath = options.importedPath ?? process.env.DAFEIYU_ROUTER_IMPORTED ?? "";
  const patch3080Path = options.patch3080Path ?? process.env.DAFEIYU_DSH_WEB_PATCH ?? "";

  function loadState(): RouterState {
    const env = { ...baseEnv } as NodeJS.ProcessEnv;
    if (credPath) {
      try {
        Object.assign(env, loadDshCredentials(credPath));
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn(`[dafeiyu-router] could not load DSH credentials from ${credPath}: ${(err as Error).message}`);
      }
    }
    const registry = options.registry ?? loadMergedRegistry(configPath, importedPath);
    return { registry, env };
  }

  let state = loadState();

  /** 热重载 providers.yml + imported.yml + credentials：改完不必重启进程。 */
  function reload(): { ok: boolean; error?: string } {
    if (options.registry) return { ok: true }; // 测试注入的固定 registry，不重载
    try {
      state = loadState();
      // eslint-disable-next-line no-console
      console.log("[dafeiyu-router] providers.yml / imported.yml / credentials 已热重载");
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  const server = createServer((req, res) =>
    handleRequest(req, res, state, { selectionPath, configPath, importedPath, patch3080Path, reload }),
  );

  server.listen(port, () => {
    // eslint-disable-next-line no-console
    console.log(`[dafeiyu-router] listening on http://localhost:${port}`);
  });

  return server;
}

interface RuntimeCtx {
  selectionPath: string;
  configPath: string;
  importedPath: string;
  patch3080Path: string;
  reload: () => { ok: boolean; error?: string };
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  state: RouterState,
  ctx: RuntimeCtx,
) {
  const url = req.url ?? "/";

  if (req.method === "GET" && (url === "/health" || url === "/v1/health")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (req.method === "POST" && (url === "/v1/reload" || url === "/reload")) {
    const result = ctx.reload();
    res.writeHead(result.ok ? 200 : 500, { "content-type": "application/json" });
    res.end(JSON.stringify(result));
    return;
  }

  if (req.method === "POST" && (url === "/v1/import-3080" || url === "/import-3080")) {
    if (!ctx.patch3080Path) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "未配置 3080 cordis.patch.yml 路径" }));
      return;
    }
    try {
      const imported = importFrom3080(ctx.patch3080Path, state.registry, ctx.importedPath);
      const reloadResult = ctx.reload();
      res.writeHead(reloadResult.ok ? 200 : 500, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: reloadResult.ok,
          imported: imported.map((p) => p.name),
          count: imported.length,
          error: reloadResult.error,
        }),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: `import failed: ${message}` }));
    }
    return;
  }

  if (req.method === "GET" && url === "/v1/models") {
    // Return the union of models from the registry so the client's model picker
    // shows something. The proxy ignores the client's model choice anyway.
    const models = Object.values(state.registry.providers).map((p) => ({
      id: p.model,
      object: "model",
      owned_by: p.name,
    }));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: models }));
    return;
  }

  if (req.method === "GET" && url === "/v1/providers") {
    const selection = ctx.selectionPath ? loadSelection(ctx.selectionPath) : null;
    const providers = Object.values(state.registry.providers).map((p) => ({
      name: p.name,
      tier: p.tier,
      category: p.category ?? null,
      model: p.model,
      base_url: p.base_url,
      priority: p.priority ?? null,
      enabled: p.enabled !== false,
      hasKey: hasKey(p, state.env),
      terminal: p.terminal === true,
    }));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", providers, selection }));
    return;
  }

  if (req.method === "POST" && url.endsWith("/chat/completions")) {
    await handleChatCompletion(req, res, state, ctx.selectionPath);
    return;
  }

  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { message: `not found: ${req.method} ${url}`, type: "not_found" } }));
}

async function handleChatCompletion(
  req: IncomingMessage,
  res: ServerResponse,
  state: RouterState,
  selectionPath: string,
) {
  try {
    const raw = await readBody(req);
    let body: ChatCompletionBody;
    try {
      body = JSON.parse(raw) as ChatCompletionBody;
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "invalid JSON body", type: "invalid_request" } }));
      return;
    }

    // 每请求读一次选择文件：改动即时生效，无需重启路由。
    const selection = selectionPath ? loadSelection(selectionPath) : null;
    const decision = decide(body, state.registry, state.env, selection);
    const { response: upstream } = await forwardChatCompletion(body, decision, state.registry, state.env);

    // Pass through status and headers. Drop content-length (we may not know
    // it for streamed responses) and content-encoding (fetch already
    // decompresses the body, so re-announcing an encoding would corrupt it).
    const passHeaders: Record<string, string> = {};
    upstream.headers.forEach((v, k) => {
      const lk = k.toLowerCase();
      if (lk === "content-length" || lk === "content-encoding" || lk === "transfer-encoding") return;
      passHeaders[k] = v;
    });
    res.writeHead(upstream.status, passHeaders);

    if (!upstream.body) {
      res.end();
      return;
    }

    // Stream the upstream body back to the client verbatim.
    const reader = upstream.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(value);
    }
    res.end();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (res.headersSent) {
      // 流式响应中途失败：header 已经发出去，不能再 writeHead（否则抛
      // ERR_HTTP_HEADERS_SENT 且没人接 → 整个 router 进程崩溃）。直接断流。
      res.destroy();
      return;
    }
    res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: `router error: ${message}`, type: "router_error" } }));
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.from(c)));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
