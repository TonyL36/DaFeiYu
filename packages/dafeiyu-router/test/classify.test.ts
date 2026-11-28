import { describe, it, expect } from "vitest";
import { classify } from "../src/classify";

describe("classify", () => {
  it("routes short chit-chat to L1", () => {
    expect(classify({ text: "在吗" })).toEqual({ tier: "L1", reason: "default-short" });
  });

  it("routes tool-needing requests to L2", () => {
    expect(classify({ text: "看下今天的B站日报", needsTools: true })).toEqual({
      tier: "L2",
      reason: "needs-tools",
    });
  });

  it("routes long input to L2", () => {
    const text = "啊".repeat(201);
    expect(classify({ text })).toEqual({ tier: "L2", reason: "long-input" });
  });

  it("routes keyword-triggered requests to L2", () => {
    expect(classify({ text: "帮我写代码" })).toEqual({ tier: "L2", reason: "keyword:写代码" });
  });

  it("honors forceTier over everything else", () => {
    expect(classify({ text: "在吗", forceTier: "L2" })).toEqual({ tier: "L2", reason: "forced" });
  });
});
