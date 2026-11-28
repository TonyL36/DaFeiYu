import { classify, type RouteInput, type ClassifyOptions, type Tier, type Category } from "./classify";
import { hasKey, type ProviderConfig, type Registry } from "./config";

export interface RouteDecision {
  tier: Tier;
  category: Category;
  provider: ProviderConfig;
  reason: string;
}

export interface RouteOptions extends ClassifyOptions {
  env?: NodeJS.ProcessEnv;
  requireKey?: boolean;
}

/**
 * Return all candidates for a category, in priority order.
 * A provider matches when its `category` equals the requested one, or when
 * it has no category declared and its `tier` matches (legacy compatibility).
 */
export function candidatesForCategory(
  registry: Registry,
  category: Category,
  tier: Tier,
): ProviderConfig[] {
  return Object.values(registry.providers)
    .filter((p) => p.enabled !== false)
    .filter((p) => {
      if (p.category) return p.category === category;
      return p.tier === tier;
    })
    .sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100));
}

export function route(
  input: RouteInput,
  registry: Registry,
  options: RouteOptions = {},
): RouteDecision {
  const env = options.env ?? process.env;
  const { tier, category, reason } = classify(input, options);

  let candidates = candidatesForCategory(registry, category, tier);
  if (options.requireKey) {
    candidates = candidates.filter((p) => hasKey(p, env));
  }

  if (candidates.length === 0) {
    throw new Error(`no provider available for category ${category} (tier ${tier})`);
  }

  return { tier, category, provider: candidates[0], reason };
}

/**
 * Build the ordered fallback chain for a decision:
 *   1. same category (best match)
 *   2. same tier (other categories in the same cost band)
 *   3. the other tier (escalate L1→L2 or de-escalate L2→L1) as last resort
 * so a 429/5xx can be retried against the next-best option.
 */
export function fallbackChain(
  decision: RouteDecision,
  registry: Registry,
  env: NodeJS.ProcessEnv = process.env,
): ProviderConfig[] {
  const sameCategory = candidatesForCategory(registry, decision.category, decision.tier).filter((p) =>
    hasKey(p, env),
  );
  const sameTier = Object.values(registry.providers)
    .filter((p) => p.enabled !== false && p.tier === decision.tier)
    .filter((p) => hasKey(p, env))
    .sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100));

  const otherTier: Tier = decision.tier === "L1" ? "L2" : "L1";
  const otherTierProviders = Object.values(registry.providers)
    .filter((p) => p.enabled !== false && p.tier === otherTier)
    .filter((p) => hasKey(p, env))
    .sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100));

  const seen = new Set<string>();
  const chain: ProviderConfig[] = [];
  for (const p of [...sameCategory, ...sameTier, ...otherTierProviders]) {
    if (!seen.has(p.name)) {
      seen.add(p.name);
      chain.push(p);
    }
  }
  return chain;
}

export function escalate(tier: Tier): Tier | null {
  if (tier === "L1") return "L2";
  return null;
}
