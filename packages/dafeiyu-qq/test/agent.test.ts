import { describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildAgentTask,
  ensureAgentOverlay,
  resolveDshBin,
  QqAgent,
  AGENT_INSTRUCTIONS,
} from "../src/agent";

describe("buildAgentTask", () => {
  it("includes the persona, the user text and the output rules", () => {
    const task = buildAgentTask("人设XYZ", "今天有啥新闻", []);
    expect(task).toContain("人设XYZ");
    expect(task).toContain("今天有啥新闻");
    expect(task).toContain(AGENT_INSTRUCTIONS);
  });

  it("includes recent history, not the whole chat", () => {
    const task = buildAgentTask("p", "那中美关系呢", [
      { role: "user", content: "俄乌那边怎么样" },
      { role: "assistant", content: "我看一下" },
    ]);
    expect(task).toContain("俄乌那边怎么样");
    expect(task).toContain("那中美关系呢");
  });

  it("插在人设之后、历史之前，且默认不注入", () => {
    const fragment = "===== 语气微调 =====\n温柔一点\n===== 微调结束 =====";
    const withStyle = buildAgentTask("人设XYZ", "在吗", [{ role: "user", content: "旧消息" }], fragment);
    const personaAt = withStyle.indexOf("人设XYZ");
    const styleAt = withStyle.indexOf("语气微调");
    const historyAt = withStyle.indexOf("旧消息");
    expect(personaAt).toBeGreaterThanOrEqual(0);
    expect(styleAt).toBeGreaterThan(personaAt);
    expect(historyAt).toBeGreaterThan(styleAt);

    const plain = buildAgentTask("人设XYZ", "在吗", [], "");
    expect(plain).not.toContain("语气微调");
  });
});

describe("ensureAgentOverlay", () => {
  it("writes an overlay that enables credentials and pins the model", () => {
    const home = mkdtempSync(join(tmpdir(), "dsh-home-"));
    const file = ensureAgentOverlay(home, "dafeiyu-router", "qwen4-max");
    expect(file).toBeTruthy();
    const text = readFileSync(file!, "utf-8");
    expect(text).toContain("id: credentials");
    expect(text).toContain("provider: dafeiyu-router");
    expect(text).toContain("model: qwen4-max");
    // QQ 不该拿到 B 站发布类工具的入口
    expect(text).not.toContain("bili");
  });
});

describe("resolveDshBin", () => {
  it("honours the explicit env override when the file exists", () => {
    const dir = mkdtempSync(join(tmpdir(), "dsh-bin-"));
    const bin = join(dir, "bin.js");
    writeFileSync(bin, "//");
    expect(resolveDshBin({ DAFEIYU_DSH_BIN: bin })).toBe(bin);
  });

  it("returns null when the override points nowhere and no candidate exists", () => {
    expect(
      resolveDshBin({
        DAFEIYU_DSH_BIN: join(tmpdir(), "definitely-missing", "bin.js"),
        APPDATA: "",
        ProgramFiles: "",
        LOCALAPPDATA: "",
      }),
    ).toBeNull();
  });
});

describe("QqAgent.ask", () => {
  it("passes the task to the injected runner and trims the answer", async () => {
    let seen = "";
    const agent = new QqAgent({
      persona: "人设",
      runner: async (task) => {
        seen = task;
        return "  我是大肥鱼  \n";
      },
    });
    const reply = await agent.ask("在吗", []);
    expect(reply).toBe("我是大肥鱼");
    expect(seen).toContain("在吗");
  });

  it("returns null when the agent yields an empty answer", async () => {
    const agent = new QqAgent({ persona: "人设", runner: async () => "   " });
    expect(await agent.ask("在吗", [])).toBeNull();
  });

  it("把语气片段带进任务文本", async () => {
    let seen = "";
    const agent = new QqAgent({
      persona: "人设",
      runner: async (task) => {
        seen = task;
        return "嗯";
      },
    });
    await agent.ask("在吗", [], "===== 语气微调 =====\n温柔\n===== 微调结束 =====");
    expect(seen).toContain("语气微调");
    expect(seen).toContain("温柔");
  });
});
