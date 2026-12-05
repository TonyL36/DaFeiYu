import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { WeChatAgent, ensureRestrictedOverlay } from "../src/agent";

const DISABLED_TOOLS = [
  "tool-pwsh",
  "tool-bash",
  "tool-fs",
  "tool-subagent",
  "tool-subagent-fork",
  "tool-agent-team",
  "tool-workflow",
  "tool-plugin-manager",
  "tool-skill",
];

describe("ensureRestrictedOverlay", () => {
  it("禁用全部 9 类会改动系统的工具", () => {
    const home = mkdtempSync(join(tmpdir(), "dsh-home-"));
    const file = ensureRestrictedOverlay(home, "dafeiyu-router", "qwen4-max");
    const text = readFileSync(file, "utf-8");
    for (const id of DISABLED_TOOLS) {
      expect(text).toContain(`- id: ${id}\n  disabled: true`);
    }
  });

  it("写不出来就抛错，不返回「没有 overlay」", () => {
    // 拿一个「文件」当 DSH_HOME，mkdir 必然失败（跨平台可复现）
    const dir = mkdtempSync(join(tmpdir(), "dsh-home-"));
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "not a directory");
    expect(() => ensureRestrictedOverlay(blocker, "p", "m")).toThrow();
  });
});

describe("WeChatAgent 权限 fail-closed", () => {
  it("受限身份拿不到 overlay 时拒绝启动（否则会以全工具运行）", () => {
    expect(() => new WeChatAgent({ persona: "人设", restricted: true, env: { DSH_HOME: "" } })).toThrow(
      /受限 Agent 缺少 overlay/,
    );
  });

  it("受限身份不认环境变量里的 overlay（避免被指到全工具 overlay）", () => {
    const fullOverlay = join(mkdtempSync(join(tmpdir(), "dsh-home-")), "full.yml");
    writeFileSync(fullOverlay, "- id: credentials\n  disabled: false\n", "utf8");
    expect(
      () =>
        new WeChatAgent({
          persona: "人设",
          restricted: true,
          env: { DSH_HOME: "", DAFEIYU_WECHAT_AGENT_OVERLAY: fullOverlay },
        }),
    ).toThrow(/受限 Agent 缺少 overlay/);
  });
});