export type Tier = "L1" | "L2";

/** Fine-grained routing category; maps 1:1 to a model family. */
export type Category = "chat" | "vision" | "coding" | "complex";

export interface RouteInput {
  text: string;
  hasImage?: boolean;
  needsTools?: boolean;
  forceTier?: Tier;
  forceCategory?: Category;
}

export interface ClassifyOptions {
  lengthThreshold?: number;
  l2Keywords?: string[];
  codingKeywords?: string[];
}

export interface ClassifyResult {
  tier: Tier;
  category: Category;
  reason: string;
}

export const DEFAULT_L2_KEYWORDS = [
  "日报",
  "总结",
  "分析",
  "写代码",
  "代码",
  "规划",
  "方案",
  "研究",
  "论文",
  "深度",
  "详细",
];

/** Keywords that suggest a coding task (routes to the strongest coding model). */
export const DEFAULT_CODING_KEYWORDS = [
  "代码",
  "写代码",
  "程序",
  "函数",
  "算法",
  "bug",
  "报错",
  "调试",
  "重构",
  "接口",
  "api",
  "sql",
  "脚本",
  "编译",
  "运行",
  "实现",
];

export const DEFAULT_LENGTH_THRESHOLD = 200;

export function classify(input: RouteInput, options: ClassifyOptions = {}): ClassifyResult {
  const threshold = options.lengthThreshold ?? DEFAULT_LENGTH_THRESHOLD;
  const keywords = options.l2Keywords ?? DEFAULT_L2_KEYWORDS;
  const codingKw = options.codingKeywords ?? DEFAULT_CODING_KEYWORDS;

  if (input.forceCategory) {
    const tier: Tier = input.forceCategory === "chat" || input.forceCategory === "vision" ? "L1" : "L2";
    return { tier, category: input.forceCategory, reason: "forced-category" };
  }
  if (input.forceTier) return { tier: input.forceTier, category: input.forceTier === "L1" ? "chat" : "complex", reason: "forced" };

  // Vision wins on modality: any image in the user message.
  if (input.hasImage) return { tier: "L1", category: "vision", reason: "has-image" };

  if (input.needsTools) return { tier: "L2", category: "complex", reason: "needs-tools" };

  const text = (input.text ?? "").trim();

  // Coding tasks route to the strongest coding model even when short.
  const codingHit = codingKw.find((k) => text.toLowerCase().includes(k.toLowerCase()));
  if (codingHit) return { tier: "L2", category: "coding", reason: `coding-keyword:${codingHit}` };

  if (text.length > threshold) return { tier: "L2", category: "complex", reason: "long-input" };

  const hit = keywords.find((k) => text.includes(k));
  if (hit) return { tier: "L2", category: "complex", reason: `keyword:${hit}` };

  return { tier: "L1", category: "chat", reason: "default-short" };
}
