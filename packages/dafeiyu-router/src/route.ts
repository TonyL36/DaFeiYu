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
 *
 * Within the chain, providers that speak to a *different* upstream base_url
 * are tried before other providers of the same base_url. This means a 429 from
 * one vendor immediately falls through to the next vendor rather than burning
 * retries on the vendor that is already rate-limiting us.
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
  const ordered: ProviderConfig[] = [];
  for (const p of [...sameCategory, ...sameTier, ...otherTierProviders]) {
    if (!seen.has(p.name)) {
      seen.add(p.name);
      ordered.push(p);
    }
  }

  // Re-order so that each base_url is tried once before any base_url is retried.
  return interleaveByBaseUrl(ordered);
}

/**
 * Given a list of providers, return a new list where providers are ordered so
 * that we visit each distinct base_url once before revisiting any base_url.
 * E.g. [A1, A2, B1, B2, C1] → [A1, B1, C1, A2, B2].
 */
function interleaveByBaseUrl(providers: ProviderConfig[]): ProviderConfig[] {
  // Bucket providers by base_url, preserving first-seen order of buckets.
  const buckets = new Map<string, ProviderConfig[]>();
  for (const p of providers) {
    const arr = buckets.get(p.base_url) ?? [];
    arr.push(p);
    buckets.set(p.base_url, arr);
  }
  const result: ProviderConfig[] = [];
  let placed = 0;
  while (placed < providers.length) {
    for (const arr of buckets.values()) {
      if (arr.length > 0) {
        result.push(arr.shift()!);
        placed++;
      }
    }
  }
  return result;
}

export function escalate(tier: Tier): Tier | null {
  if (tier === "L1") return "L2";
  return null;
}
