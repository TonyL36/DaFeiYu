import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { decide, forwardChatCompletion, loadContext, type ChatCompletionBody } from "./proxy";
import { loadDshCredentials, type Registry } from "./config";

const DEFAULT_PORT = 8787;
const DEFAULT_CONFIG = "dafeiyu.providers.yml";

export interface ServerOptions {
  port?: number;
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  registry?: Registry; // for tests; overrides configPath
  dshCredentialsPath?: string; // optional: load keys from DSH's .credentials.yaml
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
  const env = { ...(options.env ?? process.env) } as NodeJS.ProcessEnv;

  // Reuse keys already stored in DSH so we never duplicate secrets.
  const credPath = options.dshCredentialsPath ?? process.env.DAFEIYU_DSH_CREDENTIALS;
  if (credPath) {
    try {
      Object.assign(env, loadDshCredentials(credPath));
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(`[dafeiyu-router] could not load DSH credentials from ${credPath}: ${(err as Error).message}`);
    }
  }

  let registry: Registry;
  if (options.registry) {
    registry = options.registry;
  } else {
    const ctx = loadContext(configPath, env);
    registry = ctx.registry;
  }

  const server = createServer((req, res) => handleRequest(req, res, registry, env));

  server.listen(port, () => {
    // eslint-disable-next-line no-console
    console.log(`[dafeiyu-router] listening on http://localhost:${port}`);
  });

  return server;
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  registry: Registry,
  env: NodeJS.ProcessEnv,
) {
  const url = req.url ?? "/";

  if (req.method === "GET" && (url === "/health" || url === "/v1/health")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (req.method === "GET" && url === "/v1/models") {
    // Return the union of models from the registry so the client's model picker
    // shows something. The proxy ignores the client's model choice anyway.
    const models = Object.values(registry.providers).map((p) => ({
      id: p.model,
      object: "model",
      owned_by: p.name,
    }));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: models }));
    return;
  }

  if (req.method === "POST" && url.endsWith("/chat/completions")) {
    await handleChatCompletion(req, res, registry, env);
    return;
  }

  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { message: `not found: ${req.method} ${url}`, type: "not_found" } }));
}

async function handleChatCompletion(
  req: IncomingMessage,
  res: ServerResponse,
  registry: Registry,
  env: NodeJS.ProcessEnv,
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

    const decision = decide(body, registry, env);
    const { response: upstream } = await forwardChatCompletion(body, decision, registry, env);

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
