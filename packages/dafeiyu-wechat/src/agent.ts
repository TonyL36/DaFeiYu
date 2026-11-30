/**
 * 微信侧的原生 Agent 接入（一次性 headless 会话）。
 * ============================================================================
 * 与 `packages/dafeiyu-qq/src/agent.ts` 同构，差异只有三点：
 *   1. 提示词里说明「通过微信聊天」；
 *   2. overlay 落到 `$DSH_HOME/wechat-agent/`，不覆盖 QQ 的 overlay；
 *   3. provider/model 走 `DAFEIYU_WECHAT_AGENT_*`，与 QQ 解耦。
 *
 * 权限模型（设计 §6）：
 *   - 主人私聊 → `restricted: false`（完整工具）
 *   - 非主人私聊 / 任意群聊 → `restricted: true`（禁用 shell/文件/子代理/工作流/插件/技能）
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

export interface AgentTurn {
  role: "user" | "assistant";
  content: string;
}

export interface AgentOptions {
  persona: string;
  timeoutMs?: number;
  cwd?: string;
  dshBin?: string;
  overlay?: string;
  restricted?: boolean;
  env?: NodeJS.ProcessEnv;
  runner?: (task: string) => Promise<string>;
}

export const AGENT_INSTRUCTIONS =
  "要求：\n" +
  "- 只用纯文本回复，不要 markdown（不要 # 标题、**加粗**、- 列表、` 反引号、表格）。\n" +
  "- 这是微信聊天，像真人一样一两句到几句话说清，别写成分点汇报或说明书。\n" +
  "- 涉及最新消息 / 事实且你不确定时，先用搜索工具查证，再说结论并注明来源和时间；查不到就直说没查到，别用旧知识冒充今天。\n" +
  "- 直接输出你要发给用户的回复本身，不要写「回复：」这类标签。\n" +
  "- 不需要、也无法在微信里发送表情包图片，用文字表达情绪即可。";

/** 构造 headless 任务文本。 */
export function buildAgentTask(
  persona: string,
  userText: string,
  history: AgentTurn[] = [],
  scene: "private" | "group" = "private",
  senderName = "",
): string {
  const where =
    scene === "group" ? `现在通过微信群聊和用户聊天（说话的是「${senderName || "群友"}」）` : "现在通过微信私聊和用户聊天";
  const parts: string[] = [`你是「大肥鱼」，${where}。下面是人设，按它说话：`, "", persona.trim(), ""];
  if (history.length) {
    parts.push("===== 对话历史（供你理解上下文，不要复述）=====");
    for (const m of history) {
      parts.push(`${m.role === "user" ? "用户" : "大肥鱼"}：${m.content}`);
    }
    parts.push("===== 历史结束 =====", "");
  }
  parts.push(`用户这次说：${userText}`, "", AGENT_INSTRUCTIONS);
  return parts.join("\n");
}

/** 查找 dsh 的 bin.js（`@deepseek-ai/dsh/lib/bin.js`）。找不到返回 null。 */
export function resolveDshBin(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.DAFEIYU_DSH_BIN;
  if (explicit && existsSync(explicit)) return explicit;

  try {
    const req = createRequire(import.meta.url);
    for (const spec of ["@deepseek-ai/dsh/lib/bin.js", "@deepseek-ai/dsh"]) {
      try {
        const p = req.resolve(spec);
        if (p && existsSync(p)) return p;
      } catch {
        /* 换下一个 */
      }
    }
  } catch {
    /* 解析器不可用就跳过 */
  }

  const candidates = [
    join(env.APPDATA ?? "", "npm", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"),
    join(env.ProgramFiles ?? "", "nodejs", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"),
  ].filter(Boolean);
  for (const c of candidates) if (existsSync(c)) return c;

  try {
    const npxRoot = join(env.LOCALAPPDATA ?? "", "npm-cache", "_npx");
    for (const hash of readdirSync(npxRoot)) {
      const bin = join(npxRoot, hash, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
      if (existsSync(bin)) return bin;
    }
  } catch {
    /* 没有就算了 */
  }
  return null;
}

/** 主人用的完整 overlay（全部工具可用）。 */
export function ensureAgentOverlay(dshHome: string, provider: string, model: string): string | null {
  const dir = join(dshHome, "wechat-agent");
  const file = join(dir, "headless-overlay.yml");
  const yml = [
    "- id: credentials",
    "  disabled: false",
    "- id: authorization",
    "  disabled: false",
    "- id: deepseek-account",
    "  disabled: false",
    "- id: agent-default-model",
    "  config:",
    `    provider: ${provider}`,
    `    model: ${model}`,
    "",
  ].join("\n");
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, yml, "utf8");
    return file;
  } catch {
    return null;
  }
}

/**
 * 非主人用的受限 overlay：保留聊天与只读联网，禁用会改动系统的工具。
 * 与 QQ 侧禁用清单保持一致，避免两条通道权限口径漂移。
 */
export function ensureRestrictedOverlay(dshHome: string, provider: string, model: string): string | null {
  const dir = join(dshHome, "wechat-agent");
  const file = join(dir, "headless-overlay-restricted.yml");
  const disabledTools = [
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
  const yml = [
    "- id: credentials",
    "  disabled: false",
    "- id: authorization",
    "  disabled: false",
    "- id: deepseek-account",
    "  disabled: false",
    "- id: agent-default-model",
    "  config:",
    `    provider: ${provider}`,
    `    model: ${model}`,
    ...disabledTools.flatMap((id) => [`- id: ${id}`, "  disabled: true"]),
    "",
  ].join("\n");
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, yml, "utf8");
    return file;
  } catch {
    return null;
  }
}

function defaultRunner(opts: {
  dshBin: string;
  overlay: string | null;
  cwd: string;
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
}): (task: string) => Promise<string> {
  return (task: string) =>
    new Promise<string>((resolve, reject) => {
      const args = [opts.dshBin, "--profile", "headless"];
      if (opts.overlay) args.push("--patch", opts.overlay);
      args.push(task);

      const child = spawn(process.execPath, args, {
        cwd: opts.cwd,
        env: opts.env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let out = "";
      let err = "";
      child.stdout?.on("data", (b) => (out += b.toString("utf-8")));
      child.stderr?.on("data", (b) => (err += b.toString("utf-8")));

      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`agent timeout after ${opts.timeoutMs}ms`));
      }, opts.timeoutMs);

      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(out.trim());
        else reject(new Error(`agent exit ${code}: ${err.slice(-200)}`));
      });
    });
}

export class WeChatAgent {
  private readonly persona: string;
  private readonly runner: (task: string) => Promise<string>;

  constructor(options: AgentOptions) {
    this.persona = options.persona;
    const env = options.env ?? process.env;
    const dshHome = env.DSH_HOME ?? "";
    const provider = env.DAFEIYU_WECHAT_AGENT_PROVIDER ?? env.DAFEIYU_QQ_AGENT_PROVIDER ?? "dafeiyu-router";
    const model = env.DAFEIYU_WECHAT_AGENT_MODEL ?? env.DAFEIYU_QQ_AGENT_MODEL ?? "qwen4-max";
    const overlay =
      options.overlay ??
      env.DAFEIYU_WECHAT_AGENT_OVERLAY ??
      (dshHome
        ? options.restricted
          ? ensureRestrictedOverlay(dshHome, provider, model)
          : ensureAgentOverlay(dshHome, provider, model)
        : null);

    if (options.runner) {
      this.runner = options.runner;
    } else {
      const bin = options.dshBin ?? resolveDshBin(env);
      if (!bin) throw new Error("找不到 dsh（@deepseek-ai/dsh/lib/bin.js）；可用 DAFEIYU_DSH_BIN 指定");
      this.runner = defaultRunner({
        dshBin: bin,
        overlay: overlay ?? null,
        cwd: options.cwd ?? (dshHome || process.cwd()),
        timeoutMs: options.timeoutMs ?? 120_000,
        env,
      });
    }
  }

  async ask(
    userText: string,
    history: AgentTurn[] = [],
    scene: "private" | "group" = "private",
    senderName = "",
  ): Promise<string | null> {
    const task = buildAgentTask(this.persona, userText, history, scene, senderName);
    const answer = await this.runner(task);
    const text = String(answer ?? "").trim();
    return text ? text : null;
  }
}