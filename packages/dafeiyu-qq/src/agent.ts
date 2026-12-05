/**
 * QQ 侧的原生 Agent 接入（一次性 headless 会话）。
 * ============================================================================
 * 之前的 QQ 回复是「单轮转发」：只发人设 + 当前这句，没有历史、也没有搜索，
 * 所以接不住追问，也答不了时效问题。
 *
 * 这里接回 **原生 DSH Agent**（`dsh --profile headless`）：
 *   - 复用原生的人设、工具与联网能力（搜索、网页读取都是原生自带的），
 *   - 由我们把人设 + 最近几轮历史 + 本次问题拼成「任务」，交给它跑一轮，
 *   - stdout 就是最终答案（headless 的契约：默认模式 stdout 只承载最终答案）。
 *
 * 边界：
 *   - 默认**启用**（`DAFEIYU_QQ_AGENT=0` 关闭）；关闭时沿用原来的单轮转发，
 *     行为不变。起不来（找不到 dsh）时由适配器打日志并退回单轮转发。
 *   - 失败（起不来 / 非零退出 / 空答案）时**向上抛**，由适配器决定是否回退单轮；
 *     不把失败包装成「我查到了」。
 *   - 不解析自由文本日志当答案；只读 headless 约定的 stdout / `--json` 的 final。
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/** 单轮上限默认值：主人放宽到 15 分钟；非主人仍是 2 分钟（受限工具集里没什么值得跑久的活）。 */
export const DEFAULT_OWNER_TIMEOUT_MS = 15 * 60_000;
export const DEFAULT_GUEST_TIMEOUT_MS = 2 * 60_000;
/** 可配区间：1 分钟–1 小时。低于 1 分钟连一次搜索都跑不完，高于 1 小时基本等于没护栏。 */
export const MIN_AGENT_TIMEOUT_MS = 60_000;
export const MAX_AGENT_TIMEOUT_MS = 60 * 60_000;

/** 毫秒超时收口：非法值回退到 fallback，越界夹到区间边界。 */
export function clampTimeoutMs(value: unknown, fallback = DEFAULT_OWNER_TIMEOUT_MS): number {
  const n = typeof value === "number" ? value : Number(String(value ?? "").trim());
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.max(Math.round(n), MIN_AGENT_TIMEOUT_MS), MAX_AGENT_TIMEOUT_MS);
}

/** 给用户看的时间：整分钟按分钟说，否则按秒。 */
export function formatDurationMs(ms: number): string {
  const safe = Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_OWNER_TIMEOUT_MS;
  return safe % 60_000 === 0 ? `${safe / 60_000} 分钟` : `${Math.round(safe / 1000)} 秒`;
}

/** 超时专用错误：调用方据此区分「跑太久被掐」与「起不来 / 崩了」。 */
export class AgentTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`agent timeout after ${timeoutMs}ms`);
    this.name = "AgentTimeoutError";
  }
}

/**
 * 主人侧的失败告知文案：一两句纯文本，说清「这轮没跑成、下面的回答没查证」。
 * 不把错误日志原样倒给用户，也不冒充「我查过了」。
 */
export function agentFailureNotice(error: unknown, timeoutMs: number): string {
  const tail = "我下面要是回你，那是没查证的临时话，别当成我查过了。";
  const timedOut =
    error instanceof AgentTimeoutError || (error instanceof Error && error.name === "AgentTimeoutError");
  if (timedOut) {
    const limit = error instanceof AgentTimeoutError ? error.timeoutMs : timeoutMs;
    return (
      `这轮活儿超时被掐了：我的单轮上限是 ${formatDurationMs(limit)}，` +
      `到点进程被结束，活儿没干完，工具调用结果不明。${tail}`
    );
  }
  const reason = (error instanceof Error ? error.message : String(error ?? "")).replace(/\s+/g, " ").trim();
  const detail = reason ? `（${reason.slice(0, 60)}）` : "";
  return `这轮原生 Agent 没跑成${detail}，工具结果不明。${tail}`;
}

export interface AgentTurn {
  role: "user" | "assistant";
  content: string;
}

export interface AgentOptions {
  /** 人设文本（来自 config/persona/dafeiyu.persona.md）。 */
  persona: string;
  /** 每轮超时（毫秒）；缺省按身份取值（主人 15 分钟 / 非主人 2 分钟），可运行时改。 */
  timeoutMs?: number;
  /** 跑 headless 时的工作目录；默认 DSH_HOME（便于 `$DSH_HOME/.env` 后备生效）。 */
  cwd?: string;
  /** dsh 的 bin.js 绝对路径；缺省时自动探测。 */
  dshBin?: string;
  /** overlay（patch）文件路径；缺省时按 DSH_HOME 生成。 */
  overlay?: string;
  /** true 时使用受限 overlay（非主人，禁用写文件/执行命令/派生代理）。 */
  restricted?: boolean;
  /** 环境变量覆盖（测试注入用）。 */
  env?: NodeJS.ProcessEnv;
  /** 运行器：给定完整任务文本，返回答案文本；失败时 reject。默认 spawn dsh headless。 */
  runner?: (task: string) => Promise<string>;
}

/** 拼给 headless 的任务模板（人设 + 历史 + 本次问题 + 输出要求）。 */
export const AGENT_INSTRUCTIONS =
  "要求：\n" +
  "- 只用纯文本回复，不要 markdown（不要 # 标题、**加粗**、- 列表、` 反引号、表格）。\n" +
  "- 像真人聊天，一两句到几句话说清，别写成分点汇报或说明书。\n" +
  "- 涉及最新消息 / 事实且你不确定时，先用搜索工具查证，再说结论并注明来源和时间；查不到就直说没查到，别用旧知识冒充今天。\n" +
  "- 直接输出你要发给用户的回复本身，不要写「回复：」这类标签。\n" +
  "- 可以在回复里插入大肥鱼表情包，用法：在行内写 [sticker:情绪词]，比如 [sticker:开心]、[sticker:摸鱼]、[sticker:生气]。" +
  "情绪词可选：开心、大笑、喜欢、害羞、得意、兴奋、惊讶、疑惑、思考、无语、难过、哭、生气、害怕、疲惫、赞同、拒绝、打招呼、感谢、道歉、卖萌、搞怪、嘲讽、安慰。" +
  "也可以用场景词（如下班、吃瓜、被夸、阴阳怪气）。一条回复最多一个表情，表情补充语气不替代回答；用户在认真解决问题时少发。";

/**
 * 构造 headless 任务文本。顺序（设计 §6.4）：
 * 人设 → 语气片段 → **长期摘要** → 最近逐字历史 → 本轮问题。
 */
export function buildAgentTask(
  persona: string,
  userText: string,
  history: AgentTurn[] = [],
  styleFragment = "",
  longTermSummary = "",
): string {
  const parts: string[] = ["你是「大肥鱼」，现在通过 QQ 私聊和用户聊天。下面是人设，按它说话：", "", persona.trim(), ""];
  const style = styleFragment.trim();
  if (style) parts.push(style, "");
  const memory = longTermSummary.trim();
  if (memory) {
    parts.push(
      "===== 关于这位用户的长期记忆（供你理解他是谁、在意什么，不要复述）=====",
      memory,
      "===== 长期记忆结束 =====",
      "",
    );
  }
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

  // npx 缓存：`_npx/<hash>/node_modules/@deepseek-ai/dsh/lib/bin.js`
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

/**
 * 生成 QQ 专用的 headless overlay：打开托管凭据（搜索要用），并把默认模型指到已验证的路由。
 * 不放 B 站 MCP —— QQ 不需要发布类工具，工具面越小越好。
 * 这是「主人」用的完整 overlay，包含所有工具（可读写文件、执行命令、派生代理）。
 *
 * 失败直接抛错：写不出 overlay 就不该起 Agent（尤其是受限那一路，见 ensureRestrictedOverlay）。
 */
export function ensureAgentOverlay(
  dshHome: string,
  provider: string,
  model: string,
): string {
  const dir = join(dshHome, "qq-agent");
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
    // 主人可用定时能力：把 Host 级 schedule 服务 + 模型侧 schedule 工具插进来。
    // 非主人 overlay 不插（且显式禁用），所以定时只能主人用。
    "- insert:",
    "    - id: schedule",
    "      name: '@deepseek-ai/dsh-schedule'",
    "    - id: tool-schedule",
    "      name: '@deepseek-ai/dsh-tool-schedule'",
    // 主人是机器所有者，放开沙箱到整仓 + 不弹审批，否则写文件/执行命令/写插件
    // 会被卡在 workspace-write 的 .dsh 目录里，或者卡在无应答的审批上（实测超时）。
    "- id: sandbox-policy",
    "  config:",
    "    mode: danger-full-access",
    `    workspaceRoot: ${dirname(dshHome).replace(/\\/g, "/")}`,
    "- id: approval",
    "  config:",
    "    policy: never",
    "",
  ].join("\n");
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, yml, "utf8");
  return file;
}

/**
 * 生成「非主人」用的受限 overlay：保留搜索和对话能力，
 * 禁用会改动系统的工具（文件读写、命令执行、派生代理、插件管理等）。
 * 非主人可以聊天、可以联网搜索，但不能动程序本身。
 *
 * 失败直接抛错，**绝不返回「没有 overlay」**：没有 overlay 的 headless 进程会拿到
 * DSH 的默认全工具集，等于把主人的权限发给陌生人（fail-closed 而不是 fail-open）。
 */
export function ensureRestrictedOverlay(
  dshHome: string,
  provider: string,
  model: string,
): string {
  const dir = join(dshHome, "qq-agent");
  const file = join(dir, "headless-overlay-restricted.yml");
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
    // 禁用会改动系统的工具：非主人不能写文件、执行命令、派生代理、装插件
    "- id: tool-pwsh",
    "  disabled: true",
    "- id: tool-bash",
    "  disabled: true",
    "- id: tool-fs",
    "  disabled: true",
    "- id: tool-subagent",
    "  disabled: true",
    "- id: tool-subagent-fork",
    "  disabled: true",
    "- id: tool-agent-team",
    "  disabled: true",
    "- id: tool-workflow",
    "  disabled: true",
    "- id: tool-plugin-manager",
    "  disabled: true",
    "- id: tool-skill",
    "  disabled: true",
    "- id: schedule",
    "  disabled: true",
    "- id: tool-schedule",
    "  disabled: true",
    "",
  ].join("\n");
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, yml, "utf8");
  return file;
}

/** 默认运行器：`dsh --profile headless --patch <overlay> <task>`，取 stdout 作为答案。 */
function defaultRunner(opts: {
  dshBin: string;
  overlay: string | null;
  cwd: string;
  /** 每次 ask 现读一次：面板改了上限，正在跑的那轮不受影响。 */
  timeoutMs: () => number;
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

      // 上限在每次 ask 时读一次：面板改了配置，正在跑的轮次保持旧上限，下一轮用新的。
      const limit = opts.timeoutMs();
      const timer = setTimeout(() => {
        child.kill();
        reject(new AgentTimeoutError(limit));
      }, limit);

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

/**
 * 一次性 headless Agent 的封装。默认**不**自己决定开关；由适配器按环境变量决定是否启用。
 */
export class QqAgent {
  private readonly persona: string;
  private readonly runner: (task: string) => Promise<string>;
  /** 单轮上限（毫秒）：可在运行时改，面板改配置后不重启进程。 */
  private timeoutMs: number;

  constructor(options: AgentOptions) {
    this.persona = options.persona;
    this.timeoutMs = clampTimeoutMs(
      options.timeoutMs,
      options.restricted ? DEFAULT_GUEST_TIMEOUT_MS : DEFAULT_OWNER_TIMEOUT_MS,
    );
    const env = options.env ?? process.env;
    const dshHome = env.DSH_HOME ?? "";
    const provider = env.DAFEIYU_QQ_AGENT_PROVIDER ?? "dafeiyu-router";
    const model = env.DAFEIYU_QQ_AGENT_MODEL ?? "qwen4-max";
    // 受限身份不认环境变量里的 overlay：否则把 env 指到全工具 overlay 就等于给陌生人开后门。
    const overlay = options.restricted
      ? (options.overlay ?? (dshHome ? ensureRestrictedOverlay(dshHome, provider, model) : null))
      : (options.overlay ??
        env.DAFEIYU_QQ_AGENT_OVERLAY ??
        (dshHome ? ensureAgentOverlay(dshHome, provider, model) : null));

    if (options.runner) {
      this.runner = options.runner;
    } else if (options.restricted && !overlay) {
      // fail-closed：拿不到受限 overlay 就不启动，绝不退回「不带 --patch」的默认全工具进程。
      throw new Error("受限 Agent 缺少 overlay（DSH_HOME 未设置或写盘失败）；拒绝以全工具启动");
    } else {
      const bin = options.dshBin ?? resolveDshBin(env);
      if (!bin) throw new Error("找不到 dsh（@deepseek-ai/dsh/lib/bin.js）；可用 DAFEIYU_DSH_BIN 指定");
      this.runner = defaultRunner({
        dshBin: bin,
        overlay: overlay ?? null,
        cwd: options.cwd ?? (dshHome || process.cwd()),
        timeoutMs: () => this.timeoutMs,
        env,
      });
    }
  }

  /** 当前单轮上限（毫秒）。 */
  get timeout(): number {
    return this.timeoutMs;
  }

  /** 运行时改单轮上限；非法值保持原值。返回生效后的毫秒数。 */
  setTimeoutMs(ms: number): number {
    this.timeoutMs = clampTimeoutMs(ms, this.timeoutMs);
    return this.timeoutMs;
  }

  /** 跑一轮；返回纯文本答案（空答案返回 null）。失败向上抛，由调用方决定回退。 */
  async ask(
    userText: string,
    history: AgentTurn[] = [],
    styleFragment = "",
    longTermSummary = "",
  ): Promise<string | null> {
    const task = buildAgentTask(this.persona, userText, history, styleFragment, longTermSummary);
    const answer = await this.runner(task);
    const text = String(answer ?? "").trim();
    return text ? text : null;
  }
}
