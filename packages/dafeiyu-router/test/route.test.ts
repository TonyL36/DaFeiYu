import { describe, it, expect } from "vitest";
import { route, candidatesForTier, escalate } from "../src/route";
import type { Registry } from "../src/config";

const registry: Registry = {
  tiers: {
    L1: { providers: ["free-a"] },
    L2: { providers: ["qwen-primary", "deepseek-fallback"] },
  },
  providers: {
    "free-a": {
      name: "free-a",
      base_url: "https://free.example/v1",
      api_key_env: "FREE_API_KEY",
      model: "free-1",
      tier: "L1",
    },
    "qwen-primary": {
      name: "qwen-primary",
      base_url: "https://qwen.example/v1",
      api_key_env: "QWEN_API_KEY",
      model: "qwen-max",
      tier: "L2",
      priority: 1,
    },
    "deepseek-fallback": {
      name: "deepseek-fallback",
      base_url: "https://ds.example/v1",
      api_key_env: "DEEPSEEK_API_KEY",
      model: "deepseek-v4",
      tier: "L2",
      priority: 2,
    },
  },
};

describe("route", () => {
  it("picks the L1 provider for short chit-chat", () => {
    const d = route({ text: "在吗" }, registry, { env: {} });
    expect(d.tier).toBe("L1");
    expect(d.provider.name).toBe("free-a");
  });

  it("picks highest-priority L2 provider for keyword requests", () => {
    const d = route({ text: "写日报" }, registry, { env: {} });
    expect(d.provider.name).toBe("qwen-primary");
  });

  it("skips disabled providers", () => {
    const r: Registry = JSON.parse(JSON.stringify(registry));
    r.providers["qwen-primary"].enabled = false;
    const d = route({ text: "写日报" }, r, { env: {} });
    expect(d.provider.name).toBe("deepseek-fallback");
  });

  it("requireKey skips providers whose key is missing from env", () => {
    const d = route({ text: "写日报" }, registry, {
      env: { DEEPSEEK_API_KEY: "x" },
      requireKey: true,
    });
    expect(d.provider.name).toBe("deepseek-fallback");
  });

  it("throws when no provider is available for the tier", () => {
    const empty: Registry = { tiers: { L1: { providers: [] }, L2: { providers: [] } }, providers: {} };
    expect(() => route({ text: "在吗" }, empty, { env: {} })).toThrow(
      /no provider available for tier L1/,
    );
  });
});

describe("candidatesForTier", () => {
  it("returns providers sorted by priority", () => {
    expect(candidatesForTier(registry, "L2").map((p) => p.name)).toEqual([
      "qwen-primary",
      "deepseek-fallback",
    ]);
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
