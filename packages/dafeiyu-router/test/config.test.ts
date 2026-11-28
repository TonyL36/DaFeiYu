import { describe, it, expect } from "vitest";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRegistry, hasKey } from "../src/config";

describe("loadRegistry", () => {
  it("loads a valid registry yaml", () => {
    const dir = mkdtempSync(join(tmpdir(), "dafeiyu-"));
    const file = join(dir, "providers.yml");
    writeFileSync(
      file,
      [
        "tiers:",
        "  L1: { providers: [free-a] }",
        "  L2: { providers: [qwen-primary] }",
        "providers:",
        '  free-a: { name: free-a, base_url: "https://free.example/v1", api_key_env: FREE_API_KEY, model: free-1, tier: L1 }',
        '  qwen-primary: { name: qwen-primary, base_url: "https://qwen.example/v1", api_key_env: QWEN_API_KEY, model: qwen-max, tier: L2 }',
      ].join("\n"),
    );
    const r = loadRegistry(file);
    expect(r.tiers.L1.providers).toEqual(["free-a"]);
    expect(r.providers["qwen-primary"].model).toBe("qwen-max");
  });

  it("throws on an empty file", () => {
    const dir = mkdtempSync(join(tmpdir(), "dafeiyu-"));
    const file = join(dir, "empty.yml");
    writeFileSync(file, "");
    expect(() => loadRegistry(file)).toThrow(/invalid registry file/);
  });
});

describe("hasKey", () => {
  it("detects a non-empty key and rejects a missing one", () => {
    const p = { name: "x", base_url: "", api_key_env: "K", model: "m", tier: "L1" as const };
    expect(hasKey(p, { K: "abc" })).toBe(true);
    expect(hasKey(p, {})).toBe(false);
  });
});
