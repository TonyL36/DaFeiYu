import { classify, type RouteInput, type ClassifyOptions, type Tier } from "./classify";
import { hasKey, type ProviderConfig, type Registry } from "./config";

export interface RouteDecision {
  tier: Tier;
  provider: ProviderConfig;
  reason: string;
}

export interface RouteOptions extends ClassifyOptions {
  env?: NodeJS.ProcessEnv;
  requireKey?: boolean;
}

export function candidatesForTier(registry: Registry, tier: Tier): ProviderConfig[] {
  const names = registry.tiers?.[tier]?.providers ?? [];
  return names
    .map((n) => registry.providers[n])
    .filter((p): p is ProviderConfig => Boolean(p))
    .filter((p) => p.enabled !== false)
    .sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100));
}

export function route(
  input: RouteInput,
  registry: Registry,
  options: RouteOptions = {},
): RouteDecision {
  const env = options.env ?? process.env;
  const { tier, reason } = classify(input, options);

  let candidates = candidatesForTier(registry, tier);
  if (options.requireKey) {
    candidates = candidates.filter((p) => hasKey(p, env));
  }

  if (candidates.length === 0) {
    throw new Error(`no provider available for tier ${tier}`);
  }

  return { tier, provider: candidates[0], reason };
}

export function escalate(tier: Tier): Tier | null {
  if (tier === "L1") return "L2";
  return null;
}
