/**
 * 模型路由「多级选择」写面（设计 §5 路由行）。
 *
 * 真源分层：
 *   - 静态注册表 `dafeiyu.providers.yml`：有哪些供应商、base_url / 模型 / key 环境变量（路由进程读）；
 *   - 运行时选择 `data/router/selection.json`：每个类别用哪家供应商（面板写、路由进程每请求热读）；
 *   - 路由 `/v1/providers`（只读）：面板从这里拿「供应商列表 + 是否有 key + 当前选择」，
 *     避免在面板里重复解析 YAML / 判断 key。
 *
 * 接口：
 *   GET  /api/router/state      只读：供应商列表 + 当前选择 + 路由健康
 *   POST /api/router/selection  写运行时选择（需 sudo，白名单类别 + 供应商名校验）
 *   POST /api/router/test       探活：发一短一长两条样例过路由，回报两级是否可用（需 sudo）
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { HttpError } from "../errors.js";
import { sendJson } from "../http.js";
import { readJsonObject } from "../middleware/limits.js";
import type { PanelConfig } from "../config.js";
import type { AuditLog } from "../store/audit.js";
import { readUpstream, type Handler, type UpstreamResult } from "./upstream.js";

export const SELECTION_CATEGORIES = ["chat", "vision", "coding", "complex"] as const;
export type SelectionCategory = (typeof SELECTION_CATEGORIES)[number];

export interface ProviderView {
  name: string;
  tier: string;
  category: string | null;
  model: string;
  base_url: string;
  priority: number | null;
  enabled: boolean;
  hasKey: boolean;
  /** 降级链的最后一站（DeepSeek 官方），面板里只作展示。 */
  terminal?: boolean;
}

export interface SelectionPatch {
  [category: string]: string;
}

/** 选择文件路径：与 `dafeiyu-router/src/cli.ts` 的 `selectionPath` 保持一致。 */
export function selectionFilePath(config: PanelConfig): string {
  return process.env.DAFEIYU_ROUTER_SELECTION
    ? resolve(process.env.DAFEIYU_ROUTER_SELECTION)
    : resolve(config.repoRoot, "data", "router", "selection.json");
}

function readSelectionFile(file: string): SelectionPatch | null {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const out: SelectionPatch = {};
    for (const key of SELECTION_CATEGORIES) {
      const value = (raw as Record<string, unknown>)[key];
      if (typeof value === "string" && value.trim()) out[key] = value.trim();
    }
    return Object.keys(out).length ? out : null;
  } catch {
    return null;
  }
}

/** 原子写选择文件（先临时文件再改名）。 */
function writeSelectionFile(file: string, patch: SelectionPatch): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(patch, null, 2) + "\n", "utf8");
  renameSync(tmp, file);
}

/** 从路由 /v1/providers 的信封里取 providers + selection。 */
function providerPayload(data: unknown): {
  providers: ProviderView[];
  selection: SelectionPatch | null;
} {
  const d = (data ?? {}) as { providers?: ProviderView[]; selection?: SelectionPatch | null };
  return {
    providers: Array.isArray(d.providers) ? d.providers : [],
    selection: d.selection ?? null,
  };
}

export interface RouterRoutes {
  state: Handler;
  writeSelection: Handler;
  test: Handler;
  import3080: Handler;
}

export function routerRoutes(config: PanelConfig, audit: AuditLog): RouterRoutes {
  const file = selectionFilePath(config);

  const state: Handler = async (_req, res) => {
    const [providers, health] = await Promise.all([
      readUpstream("router", "/v1/providers"),
      readUpstream("router", "/health"),
    ]);
    const { providers: list, selection } = providerPayload(providers.data);
    sendJson(res, 200, {
      ok: true,
      at: new Date().toISOString(),
      providers: list,
      selection: selection ?? readSelectionFile(file),
      health: {
        reachable: health.reachable,
        upstreamStatus: health.upstreamStatus,
        data: health.data,
        error: health.error,
      },
      providersReachable: providers.reachable,
    });
  };

  const writeSelection: Handler = async (req, res) => {
    const body = await readJsonObject(req, 8 * 1024);
    const unknown = Object.keys(body).filter(
      (key) => !(SELECTION_CATEGORIES as readonly string[]).includes(key),
    );
    if (unknown.length) throw new HttpError(400, `不支持的选择类别：${unknown.join(" / ")}`);
    if (!Object.keys(body).length) throw new HttpError(400, "没有可写入的类别");

    for (const [category, value] of Object.entries(body)) {
      if (typeof value !== "string" || !value.trim()) {
        throw new HttpError(400, `${category} 必须是供应商名字符串`);
      }
    }

    // 用路由的 /v1/providers 校验供应商名（真源在路由，不在面板）。
    const upstream = await readUpstream("router", "/v1/providers");
    if (!upstream.reachable || !upstream.ok) {
      throw new HttpError(502, "路由不可达，无法校验供应商名，先检查 8787 是否在跑");
    }
    const { providers } = providerPayload(upstream.data);
    const known = new Set(providers.map((p) => p.name));
    for (const value of Object.values(body)) {
      const name = String(value);
      if (!known.has(name.trim())) throw new HttpError(400, `供应商不存在：${name}`);
    }

    const before = readSelectionFile(file);
    const next: SelectionPatch = { ...(before ?? {}), ...(body as SelectionPatch) };
    writeSelectionFile(file, next);

    try {
      await audit.append({
        actor: "owner",
        action: "router.selection.update",
        target: "data/router/selection.json",
        before: before,
        after: next,
        result: "ok",
      });
    } catch (error) {
      console.error("[panel] 审计写入失败：", error);
    }

    sendJson(res, 200, { ok: true, selection: next });
  };

  const test: Handler = async (_req, res) => {
    // 一短（L1/chat）一长（L2/complex），验证两级路由都通。
    const longText = "这是一段足够长的测试文本，用来确认路由器把长输入分到 L2 复杂档。" + "测试分级路由是否正常。" .repeat(8);
    const results: Record<string, UpstreamResult> = {};
    for (const [label, text] of [
      ["chat", "你好，只回复两个字：正常"],
      ["complex", longText],
    ] as const) {
      results[label] = await readUpstream("router", "/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "dafeiyu",
          messages: [{ role: "user", content: text }],
          stream: false,
        }),
        timeoutMs: 60_000,
      });
    }
    const ok = Object.values(results).every((r) => r.ok);
    sendJson(res, 200, { ok, at: new Date().toISOString(), results });
  };

  const import3080: Handler = async (_req, res) => {
    const result = await readUpstream("router", "/v1/import-3080", { method: "POST", timeoutMs: 30_000 });
    try {
      await audit.append({
        actor: "owner",
        action: "router.import3080",
        target: "router:/v1/import-3080",
        after: result.data,
        result: result.ok ? "ok" : `reachable=${result.reachable} upstream=${result.upstreamStatus ?? "-"}`,
      });
    } catch (error) {
      console.error("[panel] 审计写入失败：", error);
    }
    sendJson(res, result.ok ? 200 : 502, result);
  };

  return { state, writeSelection, test, import3080 };
}
