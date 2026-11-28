export type Tier = "L1" | "L2";

export interface RouteInput {
  text: string;
  needsTools?: boolean;
  forceTier?: Tier;
}

export interface ClassifyOptions {
  lengthThreshold?: number;
  l2Keywords?: string[];
}

export interface ClassifyResult {
  tier: Tier;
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

export const DEFAULT_LENGTH_THRESHOLD = 200;

export function classify(input: RouteInput, options: ClassifyOptions = {}): ClassifyResult {
  const threshold = options.lengthThreshold ?? DEFAULT_LENGTH_THRESHOLD;
  const keywords = options.l2Keywords ?? DEFAULT_L2_KEYWORDS;

  if (input.forceTier) return { tier: input.forceTier, reason: "forced" };
  if (input.needsTools) return { tier: "L2", reason: "needs-tools" };

  const text = (input.text ?? "").trim();
  if (text.length > threshold) return { tier: "L2", reason: "long-input" };

  const hit = keywords.find((k) => text.includes(k));
  if (hit) return { tier: "L2", reason: `keyword:${hit}` };

  return { tier: "L1", reason: "default-short" };
}
