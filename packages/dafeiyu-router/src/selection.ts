/**
 * 运行时「分级选择」覆盖层。
 *
 * `dafeiyu.providers.yml` 是静态注册表（有哪些供应商、各自的 base_url / 模型 / key）。
 * `data/router/selection.json` 是运行时选择（每个 category 用哪家供应商），由控制面板写、
 * 路由代理读。文件不存在或损坏时退回 providers.yml 的默认路由，不报错、不中断。
 *
 * 覆盖规则：只在「所选供应商存在、未禁用、且能读到 key」时才生效，否则保持默认路由
 * （fail-safe：选错/选到没 key 的供应商不会把整条链路打死）。
 */
import { readFileSync } from "node:fs";
import type { Category } from "./classify.js";
import { hasKey, type ProviderConfig, type Registry } from "./config.js";
import type { RouteDecision } from "./route.js";

/** 每个类别 → 供应商名（缺省 = 不覆盖，走默认）。 */
export type Selection = Partial<Record<Category, string>>;

export const SELECTION_CATEGORIES = ["chat", "vision", "coding", "complex"] as const;

/** 读取并校验选择文件；文件缺失/损坏/非法一律返回 null。 */
export function loadSelection(filePath: string): Selection | null {
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const out: Selection = {};
    for (const key of SELECTION_CATEGORIES) {
      const value = (raw as Record<string, unknown>)[key];
      if (typeof value === "string" && value.trim()) out[key] = value.trim();
    }
    return Object.keys(out).length ? out : null;
  } catch {
    return null;
  }
}

/** 归一化并校验一份选择补丁（面板写入时用）；非法字段/值直接抛错。 */
export function normalizeSelectionPatch(input: unknown, registry: Registry): Selection {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("选择必须是对象");
  }
  const raw = input as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!(SELECTION_CATEGORIES as readonly string[]).includes(key)) {
      throw new Error(`不支持的选择类别：${key}`);
    }
  }
  const out: Selection = {};
  for (const key of SELECTION_CATEGORIES) {
    if (!(key in raw)) continue;
    const name = raw[key];
    if (typeof name !== "string" || !name.trim()) throw new Error(`${key} 必须是供应商名字符串`);
    if (!registry.providers[name.trim()]) throw new Error(`供应商不存在：${name}`);
    out[key] = name.trim();
  }
  return out;
}

/**
 * 若选择文件里为当前类别指定了供应商，则返回以它为 provider 的新决策（tier/category
 * 跟随该供应商，保证降级链按它所在档位构建）；否则原样返回原决策。
 */
export function applySelection(
  decision: RouteDecision,
  selection: Selection | null,
  registry: Registry,
  env: NodeJS.ProcessEnv = process.env,
): RouteDecision {
  if (!selection) return decision;
  const name = selection[decision.category];
  if (!name) return decision;
  const chosen: ProviderConfig | undefined = registry.providers[name];
  if (!chosen || chosen.enabled === false) return decision;
  if (!hasKey(chosen, env)) return decision;
  return {
    tier: chosen.tier,
    category: chosen.category ?? decision.category,
    provider: chosen,
    reason: `selection:${name}`,
  };
}
