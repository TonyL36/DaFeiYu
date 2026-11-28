import { describe, it, expect } from "vitest";
import { route, candidatesForCategory, fallbackChain, escalate } from "../src/route";
import type { Registry } from "../src/config";

const registry: Registry = {
  tiers: {
    L1: { providers: ["free-chat", "free-vision"] },
    L2: { providers: ["qwen-coding", "qwen-complex", "qwen-fallback"] },
  },
  providers: {
    "free-chat": {
      name: "free-chat",
      base_url: "https://free.example/v1",
      api_key_env: "FREE_API_KEY",
      model: "free-chat-1",
      tier: "L1",
      category: "chat",
    },
    "free-vision": {
      name: "free-vision",
      base_url: "https://free.example/v1",
      api_key_env: "FREE_API_KEY",
      model: "free-vision-1",
      tier: "L1",
      category: "vision",
    },
    "qwen-coding": {
      name: "qwen-coding",
      base_url: "https://qwen.example/v1",
      api_key_env: "QWEN_API_KEY",
      model: "deepseek-coding",
      tier: "L2",
      category: "coding",
      priority: 1,
    },
    "qwen-complex": {
      name: "qwen-complex",
      base_url: "https://qwen.example/v1",
      api_key_env: "QWEN_API_KEY",
      model: "qwen-max",
      tier: "L2",
      category: "complex",
      priority: 1,
    },
    "qwen-fallback": {
      name: "qwen-fallback",
      base_url: "https://qwen.example/v1",
      api_key_env: "QWEN_API_KEY",
      model: "glm-5.3",
      tier: "L2",
      category: "complex",
      priority: 10,
    },
  },
};

describe("route", () => {
  it("picks the L1 chat provider for short chit-chat", () => {
    const d = route({ text: "在吗" }, registry, { env: { FREE_API_KEY: "k" } });
    expect(d.tier).toBe("L1");
    expect(d.category).toBe("chat");
    expect(d.provider.name).toBe("free-chat");
  });

  it("picks the L1 vision provider for image messages", () => {
    const d = route({ text: "看图", hasImage: true }, registry, { env: { FREE_API_KEY: "k" } });
    expect(d.category).toBe("vision");
    expect(d.provider.name).toBe("free-vision");
  });

  it("picks the coding provider for coding keywords", () => {
    const d = route({ text: "写代码实现快速排序" }, registry, { env: { QWEN_API_KEY: "k" } });
    expect(d.category).toBe("coding");
    expect(d.provider.name).toBe("qwen-coding");
  });

  it("picks the complex provider for long input", () => {
    const d = route({ text: "啊".repeat(201) }, registry, { env: { QWEN_API_KEY: "k" } });
    expect(d.category).toBe("complex");
    expect(d.provider.name).toBe("qwen-complex");
  });

  it("requireKey skips providers whose key is missing from env", () => {
    // Only qwen-coding has a key; qwen-complex does not, so coding should
    // still succeed (it has its own key) but complex would fall back.
    const d = route({ text: "写代码" }, registry, {
      env: { QWEN_API_KEY: "k" },
      requireKey: true,
    });
    expect(d.provider.name).toBe("qwen-coding");
  });

  it("requireKey throws when no provider in the category has a key", () => {
    expect(() =>
      route({ text: "在吗" }, registry, { env: {}, requireKey: true }),
    ).toThrow(/no provider available for category chat/);
  });

  it("throws when no provider is available for the category", () => {
    const empty: Registry = { tiers: { L1: { providers: [] }, L2: { providers: [] } }, providers: {} };
    expect(() => route({ text: "在吗" }, empty, { env: {} })).toThrow(
      /no provider available for category chat/,
    );
  });
});

describe("candidatesForCategory", () => {
  it("returns providers matching the category, sorted by priority", () => {
    expect(candidatesForCategory(registry, "complex", "L2").map((p) => p.name)).toEqual([
      "qwen-complex",
      "qwen-fallback",
    ]);
  });
});

describe("fallbackChain", () => {
  it("returns same-category providers first, then same-tier, deduplicated", () => {
    const decision = route({ text: "在吗" }, registry, { env: { FREE_API_KEY: "k", QWEN_API_KEY: "k" } });
    const chain = fallbackChain(decision, registry, { FREE_API_KEY: "k", QWEN_API_KEY: "k" });
    const names = chain.map((p) => p.name);
    // same category (chat) first, then same tier L1, then L2
    expect(names[0]).toBe("free-chat");
    expect(names).toContain("free-vision");
    expect(names).toContain("qwen-complex");
  });
});

describe("escalate", () => {
  it("escalates L1 to L2", () => {
    expect(escalate("L1")).toBe("L2");
  });

  it("has nowhere to go from L2", () => {
    expect(escalate("L2")).toBeNull();
  });
});
