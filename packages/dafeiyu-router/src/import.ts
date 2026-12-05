/**
 * 从 3080（DSH Web profile）的 `llm-pi-ai.providers` 导入供应商到路由。
 *
 * 安全边界：
 *   - 只读 3080 的 cordis.patch.yml，用 js-yaml 的 `load`（v4 起即安全加载，不执行 `!!js`）；
 *     文件里若真出现 `!!js` 标签，`load` 会抛错而不是执行，fail-safe。
 *   - 导入结果写**独立文件** `data/router/imported.yml`，绝不改写手工维护的
 *     `dafeiyu.providers.yml`（后者同名供应商仍优先）。
 *   - 跳过 `dafeiyu-router`（那是路由自身，导进来就是死循环）。
 *   - 去重：与现有注册表「model + base_url」相同的条目不重复导入。
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import yaml from "js-yaml";
import type { ProviderConfig, Registry } from "./config";

/** DSH `llm-pi-ai.providers` 里单个供应商的松散形态（只取我们要的字段）。 */
interface DshProvider {
  baseURL?: string;
  base_url?: string;
  apiKeyEnv?: string;
  models?: Array<{ id?: string; input?: string[] }>;
}

/** 从 cordis.patch.yml 的解析结果里抽出 llm-pi-ai 的 providers。 */
export function extractDshProviders(patch: unknown): Record<string, DshProvider> {
  if (!Array.isArray(patch)) return {};
  for (const entry of patch) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as { id?: string; config?: { providers?: Record<string, DshProvider> } };
    if (e.id === "llm-pi-ai" && e.config && typeof e.config.providers === "object") {
      return e.config.providers;
    }
  }
  return {};
}

/** 把 DSH 供应商转成路由供应商（每个模型一条）；与现有注册表去重。 */
export function convertDshProviders(
  dsh: Record<string, DshProvider>,
  existing: Registry,
): ProviderConfig[] {
  const seen = new Set<string>();
  for (const p of Object.values(existing.providers)) {
    if (p.model && p.base_url) seen.add(`${p.model}|${p.base_url}`);
  }

  const out: ProviderConfig[] = [];
  for (const [key, p] of Object.entries(dsh)) {
    if (key === "dafeiyu-router") continue; // 路由自身
    const base = p.baseURL ?? p.base_url ?? "";
    const apiKeyEnv = p.apiKeyEnv ?? "";
    const models = Array.isArray(p.models) ? p.models : [];
    for (const m of models) {
      const model = m?.id ?? "";
      if (!model || !base || !apiKeyEnv) continue;
      if (seen.has(`${model}|${base}`)) continue;
      seen.add(`${model}|${base}`);
      const isVision = Array.isArray(m?.input) && m.input.includes("image");
      const name = `${key}-${model}`.replace(/[^A-Za-z0-9_.-]/g, "-");
      out.push({
        name,
        base_url: base,
        api_key_env: apiKeyEnv,
        model,
        tier: isVision ? "L1" : "L2",
        category: isVision ? "vision" : "complex",
        priority: 50, // 低于手工配置的 1/10，手工优先
      });
    }
  }
  return out;
}

/** 生成 imported.yml 的注册表（带 tiers，便于阅读；tiers 本身不参与路由决策）。 */
export function buildImportedRegistry(providers: ProviderConfig[]): Registry {
  const byTier: Record<string, string[]> = { L1: [], L2: [] };
  for (const p of providers) {
    if (p.tier === "L1") byTier.L1.push(p.name);
    else byTier.L2.push(p.name);
  }
  const providersMap: Registry["providers"] = {};
  for (const p of providers) providersMap[p.name] = p;
  return { tiers: { L1: { providers: byTier.L1 }, L2: { providers: byTier.L2 } }, providers: providersMap };
}

/**
 * 从 3080 配置导入并写 `imported.yml`。返回导入的供应商数组（空 = 没有可导入的新条目）。
 * 读不到 3080 配置 / 解析失败时抛错，由调用方如实回传。
 */
export function importFrom3080(patchPath: string, existing: Registry, importedPath: string): ProviderConfig[] {
  const raw = yaml.load(readFileSync(patchPath, "utf8")) as unknown;
  const dsh = extractDshProviders(raw);
  const providers = convertDshProviders(dsh, existing);
  mkdirSync(dirname(importedPath), { recursive: true });
  writeFileSync(
    importedPath,
    yaml.dump(buildImportedRegistry(providers), { lineWidth: 120 }),
    "utf8",
  );
  return providers;
}
