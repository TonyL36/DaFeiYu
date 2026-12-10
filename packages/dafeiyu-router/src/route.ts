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
  // 终端兜底（官方 API）不参与「首选」：只有同类别真的没人了才轮到它。
  const primary = candidates.filter((p) => p.terminal !== true);
  if (primary.length) candidates = primary;

  if (candidates.length === 0) {
    throw new Error(`no provider available for category ${category} (tier ${tier})`);
  }

  return { tier, category, provider: candidates[0], reason };
}

/**
 * Build the ordered fallback chain for a decision.
 *
 * 2026-12-10 改版（之前的做法是「按 base_url 交错」，会把官方兜底插到 yuyu 前面，
 * 也会让 L2 任务悄悄降到 L1 的免费小模型）：
 *
 *   1. 同类别供应商（本档位最强的那个先上）；
 *   2. 同档位其他供应商；
 *   3. **只有 L1 才升档**：L1 失败 → L2（通用模型优先，其次编码模型）；
 *      L2 失败**不**降到 L1 —— 复杂任务被免费小模型答掉比报错更糟；
 *   4. 终端（`terminal: true`，即 DeepSeek 官方）永远垫底。
 *
 * 另外按模态过滤：文本请求不会甩给视觉模型，图片请求也不会甩给纯文本模型
 * （后者只会拿到一个 400，白白多打一次上游）。
 */
export function fallbackChain(
  decision: RouteDecision,
  registry: Registry,
  env: NodeJS.ProcessEnv = process.env,
): ProviderConfig[] {
  const byPriority = (a: ProviderConfig, b: ProviderConfig) => (a.priority ?? 100) - (b.priority ?? 100);

  const usable = Object.values(registry.providers)
    .filter((p) => p.enabled !== false && hasKey(p, env))
    .filter((p) => compatibleWith(p, decision.category));

  const terminal = usable.filter((p) => p.terminal === true).sort(byPriority);
  const plain = usable.filter((p) => p.terminal !== true);

  const sameCategory = plain
    .filter((p) => (p.category ? p.category === decision.category : p.tier === decision.tier))
    .sort(byPriority);
  const sameTierOthers = plain
    .filter((p) => p.tier === decision.tier && p.category !== decision.category)
    .sort(byPriority);

  // 只升不降：L1 才去 L2 找；L2 没有更低的档可降。
  const escalated =
    decision.tier === "L1"
      ? plain
          .filter((p) => p.tier === "L2" && p.category !== decision.category)
          .sort(
            (a, b) =>
              affinityRank(a.category, decision.category) - affinityRank(b.category, decision.category) ||
              byPriority(a, b),
          )
      : [];

  const seen = new Set<string>();
  const ordered: ProviderConfig[] = [];
  for (const p of [...sameCategory, ...sameTierOthers, ...escalated, ...terminal]) {
    if (!seen.has(p.name)) {
      seen.add(p.name);
      ordered.push(p);
    }
  }
  return ordered;
}

/** 视觉模型只接图片，纯文本模型只接文字；没写 category 的按「两种都行」处理。 */
function compatibleWith(provider: ProviderConfig, want: Category): boolean {
  if (want === "vision") return provider.category === "vision";
  return provider.category !== "vision";
}

/** 本档位里挑「最接近这次任务性质」的：通用(complex) → 编码(coding) → 闲聊(chat)。 */
function affinityRank(providerCategory: Category | undefined, want: Category): number {
  if (!providerCategory) return 1;
  if (providerCategory === want) return 0;
  if (providerCategory === "complex") return 1;
  if (providerCategory === "coding") return 2;
  if (providerCategory === "chat") return 3;
  return 99; // vision 已经被 compatibleWith 挡掉了，这里只是兜底
}

export function escalate(tier: Tier): Tier | null {
  if (tier === "L1") return "L2";
  return null;
}
