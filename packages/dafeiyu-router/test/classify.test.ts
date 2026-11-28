import { describe, it, expect } from "vitest";
import { classify } from "../src/classify";

describe("classify", () => {
  it("routes short chit-chat to L1 chat", () => {
    expect(classify({ text: "在吗" })).toEqual({ tier: "L1", category: "chat", reason: "default-short" });
  });

  it("routes tool-needing requests to L2 complex", () => {
    expect(classify({ text: "看下今天的B站日报", needsTools: true })).toEqual({
      tier: "L2",
      category: "complex",
      reason: "needs-tools",
    });
  });

  it("routes long input to L2 complex", () => {
    const text = "啊".repeat(201);
    expect(classify({ text })).toEqual({ tier: "L2", category: "complex", reason: "long-input" });
  });

  it("routes keyword-triggered requests to L2 complex", () => {
    expect(classify({ text: "帮我总结一下" })).toEqual({ tier: "L2", category: "complex", reason: "keyword:总结" });
  });

  it("routes coding keywords to L2 coding", () => {
    expect(classify({ text: "帮我写代码实现快速排序" })).toEqual({
      tier: "L2",
      category: "coding",
      reason: "coding-keyword:代码",
    });
  });

  it("routes image-bearing messages to L1 vision", () => {
    expect(classify({ text: "这张图里有什么", hasImage: true })).toEqual({
      tier: "L1",
      category: "vision",
      reason: "has-image",
    });
  });

  it("honors forceTier over everything else", () => {
    expect(classify({ text: "在吗", forceTier: "L2" })).toEqual({
      tier: "L2",
      category: "complex",
      reason: "forced",
    });
  });

  it("honors forceCategory", () => {
    expect(classify({ text: "在吗", forceCategory: "coding" })).toEqual({
      tier: "L2",
      category: "coding",
      reason: "forced-category",
    });
  });
});
