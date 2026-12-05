import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildAgentTask,
  ensureAgentOverlay,
  ensureRestrictedOverlay,
  resolveDshBin,
  QqAgent,
  AGENT_INSTRUCTIONS,
  AgentTimeoutError,
  agentFailureNotice,
  clampTimeoutMs,
  formatDurationMs,
  DEFAULT_GUEST_TIMEOUT_MS,
  DEFAULT_OWNER_TIMEOUT_MS,
  MAX_AGENT_TIMEOUT_MS,
  MIN_AGENT_TIMEOUT_MS,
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

describe("ensureRestrictedOverlay", () => {
  it("禁用全部 9 类会改动系统的工具", () => {
    const home = mkdtempSync(join(tmpdir(), "dsh-home-"));
    const file = ensureRestrictedOverlay(home, "dafeiyu-router", "qwen4-max");
    const text = readFileSync(file, "utf-8");
    for (const id of [
      "tool-pwsh",
      "tool-bash",
      "tool-fs",
      "tool-subagent",
      "tool-subagent-fork",
      "tool-agent-team",
      "tool-workflow",
      "tool-plugin-manager",
      "tool-skill",
    ]) {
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

describe("QqAgent 权限 fail-closed", () => {
  it("受限身份拿不到 overlay 时拒绝启动（否则会以全工具运行）", () => {
    expect(() => new QqAgent({ persona: "人设", restricted: true, env: { DSH_HOME: "" } })).toThrow(
      /受限 Agent 缺少 overlay/,
    );
  });

  it("主人身份没有 DSH_HOME 时不报这条错（全工具不涉及提权）", () => {
    expect(
      () =>
        new QqAgent({
          persona: "人设",
          env: {
            DSH_HOME: "",
            DAFEIYU_DSH_BIN: join(tmpdir(), "definitely-missing", "bin.js"),
            APPDATA: "",
            ProgramFiles: "",
            LOCALAPPDATA: "",
          },
        }),
    ).toThrow(/找不到 dsh/);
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

describe("单轮超时", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("主人默认 15 分钟、非主人 2 分钟，越界值夹到 1 分钟–1 小时", () => {
    expect(DEFAULT_OWNER_TIMEOUT_MS).toBe(15 * 60_000);
    expect(DEFAULT_GUEST_TIMEOUT_MS).toBe(2 * 60_000);
    expect(clampTimeoutMs(undefined)).toBe(DEFAULT_OWNER_TIMEOUT_MS);
    expect(clampTimeoutMs("nope")).toBe(DEFAULT_OWNER_TIMEOUT_MS);
    expect(clampTimeoutMs(1_000)).toBe(MIN_AGENT_TIMEOUT_MS);
    expect(clampTimeoutMs(99 * 60 * 60_000)).toBe(MAX_AGENT_TIMEOUT_MS);
    expect(clampTimeoutMs(600_000)).toBe(600_000);
  });

  it("QqAgent 按身份取默认值，setTimeoutMs 收口且不认非法值", () => {
    const owner = new QqAgent({ persona: "人设", runner: async () => "嗯" });
    expect(owner.timeout).toBe(DEFAULT_OWNER_TIMEOUT_MS);
    expect(owner.setTimeoutMs(600_000)).toBe(600_000);
    expect(owner.setTimeoutMs(Number.NaN)).toBe(600_000);
    expect(owner.setTimeoutMs(1_000)).toBe(MIN_AGENT_TIMEOUT_MS);

    const guest = new QqAgent({ persona: "人设", restricted: true, runner: async () => "嗯" });
    expect(guest.timeout).toBe(DEFAULT_GUEST_TIMEOUT_MS);
  });

  it("跑太久时掐断子进程并抛出 AgentTimeoutError（假时钟，不真等 1 分钟）", async () => {
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), "dsh-home-"));
    const bin = join(dir, "fake-dsh.js");
    // 假装是 dsh：什么都不干，等着被杀。
    writeFileSync(bin, "setTimeout(() => {}, 60_000)");
    const agent = new QqAgent({
      persona: "人设",
      dshBin: bin,
      env: { ...process.env, DSH_HOME: dir },
      timeoutMs: MIN_AGENT_TIMEOUT_MS,
    });

    const pending = agent.ask("在吗");
    const assertion = expect(pending).rejects.toBeInstanceOf(AgentTimeoutError);
    await vi.advanceTimersByTimeAsync(MIN_AGENT_TIMEOUT_MS + 10);
    await assertion;
  });

  it("失败告知说清「超时多久」和「下面的回答没查证」", () => {
    const timedOut = agentFailureNotice(new AgentTimeoutError(DEFAULT_OWNER_TIMEOUT_MS), 0);
    expect(timedOut).toContain("超时");
    expect(timedOut).toContain("15 分钟");
    expect(timedOut).toContain("没查证");

    const crashed = agentFailureNotice(new Error("spawn dsh ENOENT\nsecond line"), DEFAULT_OWNER_TIMEOUT_MS);
    expect(crashed).toContain("没跑成");
    expect(crashed).toContain("spawn dsh ENOENT second line"); // 压成一行再截断
    expect(crashed).toContain("没查证");

    // 空答案（没有错误）也要能说清楚，不能崩在 undefined 上。
    expect(agentFailureNotice(undefined, DEFAULT_OWNER_TIMEOUT_MS)).toContain("没跑成");
    expect(formatDurationMs(90_000)).toBe("90 秒");
  });
});
