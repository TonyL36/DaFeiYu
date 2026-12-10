/**
 * 通道运维 / 一键修复（总览页「通道运维」卡的后端）。
 *
 *   GET  /api/ops/status            只读自检：8 个端口、QQ / NapCat 进程数、适配器在线、QQ 版本、
 *                                   目录完整性、待应用热更新 + 人话 warnings（不需要 sudo）
 *   POST /api/ops/restart-qq-adapter  重启 QQ 适配器（node/tsx），轮询 8081 最多 60 秒
 *   POST /api/ops/restart-napcat      关掉本机 QQ 进程后重启 NapCat，轮询 6099 最多 90 秒
 *   POST /api/ops/fix-hotupdate       清空 QQ 热更新待应用标记（readyVersion / readyType / unzipRetryCount）
 *   POST /api/ops/fix-integrity       把 D:\DaFeiYu 与 napcat-shell 的完整性级别修回 Medium
 *
 * 硬约束：
 *   - 只有固定命令，不接受任何用户输入拼接（NapCat 的 QQ 号只允许纯数字）；
 *   - 不暴露任意命令执行：`OpsDeps` 里的每个动作都是本文件写死的；
 *   - 响应里不回显控制口令牌；所有 POST 由 `server.ts` 挂 sudo 第五道闸并落审计；
 *   - 所有探测在无权限 / 超时 / 文件缺失时都返回「如实状态」，不伪造在线。
 */
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import type { PanelConfig } from "../config.js";
import { HttpError } from "../errors.js";
import { sendJson } from "../http.js";
import { readJsonObject } from "../middleware/limits.js";
import { redactLine } from "../redact.js";
import type { AuditLog } from "../store/audit.js";
import { readTail } from "../tail.js";
import { qqControlToken } from "./qq.js";
import { readUpstream, type Handler, type UpstreamResult } from "./upstream.js";

/* ---------- 常量 ---------- */

/** 适配器重启后等 8081 监听的上限。 */
export const ADAPTER_RESTART_TIMEOUT_MS = 60_000;
/** NapCat 重启后等 6099 监听的上限（QQ 自检 + 注入比适配器慢）。 */
export const NAPCAT_RESTART_TIMEOUT_MS = 90_000;
/** 端口轮询间隔。 */
export const PORT_POLL_INTERVAL_MS = 500;
/** 单次端口探测超时。 */
export const PORT_PROBE_TIMEOUT_MS = 300;

export const QQ_ADAPTER_PORT = 8080;
export const QQ_CONTROL_PORT = 8081;
export const NAPCAT_WEBUI_PORT = 6099;

/** 日志尾行条数（重启适配器后回给前端看「为什么没起来」）。 */
export const ADAPTER_LOG_TAIL_LINES = 5;

/**
 * 8 个端口：8787 router / 8080 qq-adapter / 8081 qq-control / 6099 napcat-webui /
 * 8790 panel / 3080 dsh / 8082 wechat-sidecar / 8083 wechat-adapter。
 * panel 的实际端口用 config.port 替换（默认就是 8790）。
 */
export const OPS_PORT_SPEC: { name: string; port: number }[] = [
  { name: "router", port: 8787 },
  { name: "qq-adapter", port: QQ_ADAPTER_PORT },
  { name: "qq-control", port: QQ_CONTROL_PORT },
  { name: "napcat-webui", port: NAPCAT_WEBUI_PORT },
  { name: "panel", port: 0 },
  { name: "dsh", port: 3080 },
  { name: "wechat-sidecar", port: 8082 },
  { name: "wechat-adapter", port: 8083 },
];

/** 微信看护任务（可选）：面板上的开关直接装/卸这个计划任务。 */
export const WECHAT_WATCHDOG_TASK = "DaFeiYu-WeChat-Watchdog";
export const WECHAT_WATCHDOG_DEFAULT_MINUTES = 5;
/** 允许的间隔范围（分钟）：太密会反复抢焦点，本来就是打断来源。 */
export const WECHAT_WATCHDOG_MIN_MINUTES = 1;
export const WECHAT_WATCHDOG_MAX_MINUTES = 24 * 60;

/**
 * 查询任务状态的固定 PowerShell 片段（不接受任何用户输入）。
 * 输出一行 JSON：{ installed, state, lastRun, lastResult, nextRun, interval }。
 */
const WATCHDOG_QUERY_SCRIPT = [
  "$ErrorActionPreference='SilentlyContinue'",
  `$n='${WECHAT_WATCHDOG_TASK}'`,
  "$t=Get-ScheduledTask -TaskName $n",
  "if(-not $t){ '{\"installed\":false}'; exit 0 }",
  "$i=Get-ScheduledTaskInfo -TaskName $n",
  "$iv=''",
  "if($t.Triggers.Count -gt 0 -and $t.Triggers[0].Repetition){ $iv=[string]$t.Triggers[0].Repetition.Interval }",
  "$last=''",
  "if($i -and $i.LastRunTime){ $last=$i.LastRunTime.ToString('yyyy-MM-dd HH:mm:ss') }",
  "$next=''",
  "if($i -and $i.NextRunTime){ $next=$i.NextRunTime.ToString('yyyy-MM-dd HH:mm:ss') }",
  "$res=-1",
  "if($i){ $res=$i.LastTaskResult }",
  "[pscustomobject]@{installed=$true; state=[string]$t.State; lastRun=$last; lastResult=$res; nextRun=$next; interval=$iv} | ConvertTo-Json -Compress",
].join("; ");

/** 把计划任务的 ISO8601 重复间隔（PT5M / PT1H / P1D）换算成分钟；认不出返回 null。 */
export function parseRepetitionMinutes(interval: unknown): number | null {
  if (typeof interval !== "string") return null;
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/i.exec(interval.trim());
  if (!m) return null;
  const days = Number(m[1] ?? 0);
  const hours = Number(m[2] ?? 0);
  const minutes = Number(m[3] ?? 0);
  const total = days * 24 * 60 + hours * 60 + minutes;
  return total > 0 ? total : null;
}

export type IntegrityLevel = "Medium" | "Low" | "Unknown";

export interface PortStatus {
  name: string;
  port: number;
  listening: boolean;
}

export interface HotUpdateView {
  readyVersion: string;
  readyType: string;
  unzipRetryCount: number;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface OpsPaths {
  /** 仓库根：默认 D:\DaFeiYu。 */
  repoRoot: string;
  /** `packages/dafeiyu-qq`（适配器 cwd）。 */
  qqAdapterDir: string;
  /** `napcat-shell`（NapCat 启动器 cwd）。 */
  napcatShellDir: string;
  /** `logs`（qq.out.log 等）。 */
  logDir: string;
  /** `data/qq`。 */
  dataQqDir: string;
  controlTokenFile: string;
  botAccountFile: string;
  /** QQ 安装目录里的 QQ.exe（读 FileVersion）。 */
  qqExe: string;
  /** QQ 安装目录里的热更新待应用配置。 */
  hotUpdateFile: string;
  /** 微信看护脚本（`deploy/windows/wechat-watchdog.ps1`）与它的状态文件。 */
  wechatWatchdogScript: string;
  wechatWatchdogPauseFile: string;
  wechatWatchdogLog: string;
}

/**
 * 可注入依赖：路由层只通过它摸系统，测试里全部换成假实现（不真起进程、不真启 powershell）。
 */
export interface OpsDeps {
  paths: OpsPaths;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  probePort: (port: number) => Promise<boolean>;
  /** 按镜像名数进程（tasklist CSV）。失败可抛错，调用方会降级成 null。 */
  processCount: (image: string) => Promise<number | null>;
  qqVersion: () => Promise<string | null>;
  directoryIntegrity: () => Promise<IntegrityLevel>;
  readHotUpdateReady: () => Promise<string>;
  /** 控制口令牌：环境变量优先，回退读 data/qq/control-token.txt；都没有返回 null。 */
  controlToken: () => Promise<string | null>;
  /** GET /internal/health 的 online 字段；连不上返回 false。 */
  adapterHealth: (token: string) => Promise<boolean>;
  /** 读 bot-account.txt，只接受纯数字；读不到 / 不是数字返回 null。 */
  readBotAccount: () => Promise<string | null>;
  /** 读 qq.out.log 尾 N 行（已脱敏）。 */
  readAdapterLogTail: (lines: number) => Promise<string[]>;
  /** 执行一条固定命令（kill / taskkill / icacls 都由路由层拼好参数，不接受用户输入）。 */
  execFileText: (file: string, args: string[], timeoutMs: number) => Promise<ExecResult>;
  /** 后台起进程（cmd.exe / npm start / launcher-user.bat）；测试里换成记录调用的假实现。 */
  spawnDetached: (
    file: string,
    args: string[],
    options: { cwd: string; env: NodeJS.ProcessEnv },
  ) => void;
}

/** 允许测试只覆盖部分依赖（paths 可只改一个路径）。 */
export type OpsDepsOverrides = Partial<Omit<OpsDeps, "paths">> & { paths?: Partial<OpsPaths> };

export interface OpsRoutes {
  status: Handler;
  restartQqAdapter: Handler;
  restartNapcat: Handler;
  fixHotupdate: Handler;
  fixIntegrity: Handler;
  /** 微信看护开关：GET 查状态，POST 装/卸（POST 由 server.ts 挂 sudo + 审计）。 */
  wechatWatchdog: Handler;
  setWechatWatchdog: Handler;
}

/* ---------- 默认路径与系统实现 ---------- */

/**
 * QQ 安装目录：环境变量 > 本机实际位置（C:\Tencent\QQNT）> 旧位置（D:\Tencent\QQNT）。
 * 2026-12-07 仓库与安装从 D: 迁到 C: 后，写死 D: 会让「QQ 版本 / 热更新」整张卡失效。
 */
function qqInstallDir(): string {
  const override = String(process.env.DAFEIYU_QQ_INSTALL_DIR ?? "").trim();
  if (override) return override;
  for (const candidate of ["C:\\Tencent\\QQNT", "D:\\Tencent\\QQNT"]) {
    if (existsSync(join(candidate, "QQ.exe"))) return candidate;
  }
  return "C:\\Tencent\\QQNT";
}

export function opsPaths(config: PanelConfig): OpsPaths {
  const repoRoot = config.repoRoot;
  const dataQqDir = join(repoRoot, "data", "qq");
  const installDir = qqInstallDir();
  return {
    repoRoot,
    qqAdapterDir: join(repoRoot, "packages", "dafeiyu-qq"),
    napcatShellDir: join(repoRoot, "napcat-shell"),
    logDir: join(repoRoot, "logs"),
    dataQqDir,
    controlTokenFile: join(dataQqDir, "control-token.txt"),
    botAccountFile: join(dataQqDir, "bot-account.txt"),
    qqExe: join(installDir, "QQ.exe"),
    hotUpdateFile: join(installDir, "versions", "config.json"),
    wechatWatchdogScript: join(repoRoot, "deploy", "windows", "wechat-watchdog.ps1"),
    wechatWatchdogPauseFile: join(repoRoot, "data", "wechat", "watchdog-paused"),
    wechatWatchdogLog: join(repoRoot, "logs", "wechat-watchdog.log"),
  };
}

/** net 连一下 127.0.0.1:port：连上 true、超时 / 拒绝 false（300ms 上限）。 */
export function probeTcpPort(port: number, timeoutMs: number = PORT_PROBE_TIMEOUT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = createConnection({ host: "127.0.0.1", port });
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

/** 固定命令执行：失败也 resolve（exitCode 非 0），从不抛错。 */
function execText(file: string, args: string[], timeoutMs: number): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        let exitCode = 0;
        let stderrText = String(stderr ?? "");
        if (error) {
          const raw = (error as NodeJS.ErrnoException & { code?: number | string }).code;
          exitCode = typeof raw === "number" ? raw : 1;
          if (!stderrText) stderrText = error.message;
        }
        resolve({
          exitCode,
          stdout: String(stdout ?? ""),
          stderr: stderrText,
          timedOut: Boolean(error && (error as { killed?: boolean }).killed),
        });
      },
    );
  });
}

/** 后台起进程（detached + 不接管 stdio），失败只打日志，不让 HTTP 请求炸掉。 */
function spawnDetached(
  file: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): void {
  const child = spawn(file, args, {
    cwd: options.cwd,
    env: options.env,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.on("error", (error) => console.error("[panel] 后台进程启动失败：", error));
  child.unref();
}

/**
 * 杀适配器进程的固定 PowerShell（无用户输入）：
 * 命令行同时含 dafeiyu-qq 与 src/cli.ts 的 node.exe。
 * 注意 tsx 实际把入口写成 `src/cli.ts`（正斜杠），这里有意识两种分隔符都匹配，
 * 否则按 `src\cli.ts` 单条匹配会漏杀、导致新进程抢不到 8081。
 */
const KILL_ADAPTER_PS = [
  "Get-CimInstance Win32_Process -Filter \"Name = 'node.exe'\"",
  "| Where-Object { $_.CommandLine -like '*dafeiyu-qq*' -and ($_.CommandLine -like '*src/cli.ts*' -or $_.CommandLine -like '*src\\cli.ts*') }",
  "| ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
].join(" ");

/** PowerShell 单引号字符串里只需要把 ' 双写。 */
function psQuote(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 解析 icacls 输出里的 Mandatory Label；读不到 / 超时一律 Unknown。 */
export function parseIntegrity(output: string): IntegrityLevel {
  const match = /Mandatory Label\\(High|Medium|Low) Mandatory Level/i.exec(output);
  if (!match) return "Unknown";
  const label = match[1].toLowerCase();
  if (label === "low") return "Low";
  if (label === "high") return "Medium";
  return "Medium";
}

export function createOpsDeps(config: PanelConfig): OpsDeps {
  const paths = opsPaths(config);
  const adapterOutLog = join(paths.logDir, "qq.out.log");

  async function controlToken(): Promise<string | null> {
    const fromEnv = qqControlToken();
    if (fromEnv) return fromEnv;
    try {
      const text = (await readFile(paths.controlTokenFile, "utf8")).trim();
      return text || null;
    } catch {
      return null;
    }
  }

  return {
    paths,
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    probePort: (port) => probeTcpPort(port),
    processCount: async (image) => {
      // 镜像名只允许本文件里的常量；多一道保险，避免把任意字符串拼进命令行。
      if (!/^[A-Za-z0-9._-]+$/.test(image)) return null;
      const result = await execText(
        "tasklist",
        ["/FI", `IMAGENAME eq ${image}`, "/FO", "CSV", "/NH"],
        5_000,
      );
      const prefix = `"${image.toLowerCase()}",`;
      return result.stdout
        .split(/\r?\n/)
        .filter((line) => line.trim().toLowerCase().startsWith(prefix)).length;
    },
    qqVersion: async () => {
      const script = `(Get-Item -LiteralPath ${psQuote(paths.qqExe)}).VersionInfo.FileVersion`;
      const result = await execText(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", script],
        6_000,
      );
      if (result.exitCode !== 0) return null;
      const version = result.stdout.trim().split(/\r?\n/).pop()?.trim() ?? "";
      return /^\d+(\.\d+){2,3}$/.test(version) ? version : null;
    },
    directoryIntegrity: async () => {
      const result = await execText("icacls", [paths.repoRoot], 6_000);
      if (result.exitCode !== 0) return "Unknown";
      return parseIntegrity(result.stdout);
    },
    readHotUpdateReady: async () => (await loadHotUpdate(paths.hotUpdateFile)).view.readyVersion,
    controlToken,
    adapterHealth: async (token) => {
      const result: UpstreamResult = await readUpstream("qq", "/internal/health", {
        headers: { "X-Control-Token": token },
        timeoutMs: 3_000,
      });
      return result.ok && Boolean((result.data as { online?: unknown } | undefined)?.online);
    },
    readBotAccount: async () => {
      try {
        const raw = (await readFile(paths.botAccountFile, "utf8")).trim();
        return /^\d{1,20}$/.test(raw) ? raw : null;
      } catch {
        return null;
      }
    },
    readAdapterLogTail: async (lines) => {
      try {
        const tail = await readTail(adapterOutLog, lines);
        return tail.lines.map((line) => redactLine(line));
      } catch {
        return [];
      }
    },
    execFileText: execText,
    spawnDetached,
  };
}

/* ---------- 热更新配置读写 ---------- */

const EMPTY_HOT_UPDATE: HotUpdateView = { readyVersion: "", readyType: "", unzipRetryCount: 0 };

interface HotUpdateDocument {
  view: HotUpdateView;
  raw: Record<string, unknown> | null;
  error?: string;
}

function viewOfHotUpdate(raw: Record<string, unknown>): HotUpdateView {
  return {
    readyVersion: typeof raw.readyVersion === "string" ? raw.readyVersion : "",
    readyType: typeof raw.readyType === "string" ? raw.readyType : "",
    unzipRetryCount:
      typeof raw.unzipRetryCount === "number" && Number.isFinite(raw.unzipRetryCount)
        ? raw.unzipRetryCount
        : 0,
  };
}

/** 读 QQ 热更新配置；任何失败都返回人话 error（不抛），供 status 与 fix 共用。 */
async function loadHotUpdate(file: string): Promise<HotUpdateDocument> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      view: EMPTY_HOT_UPDATE,
      raw: null,
      error:
        code === "ENOENT"
          ? `热更新配置文件不存在：${file}（QQ 安装目录可能不一样，可用 DAFEIYU_QQ_INSTALL_DIR 覆盖）`
          : `读不了热更新配置文件（${code ?? "未知错误"}）：${file}`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { view: EMPTY_HOT_UPDATE, raw: null, error: `热更新配置文件不是合法 JSON：${file}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { view: EMPTY_HOT_UPDATE, raw: null, error: `热更新配置文件格式不对（应为 JSON 对象）：${file}` };
  }
  const raw = parsed as Record<string, unknown>;
  return { view: viewOfHotUpdate(raw), raw };
}

/** 原子清除：写同目录 .tmp 再 rename（QQ 那边读不到半份文件）。 */
async function clearHotUpdate(file: string, raw: Record<string, unknown>): Promise<void> {
  const next = { ...raw, readyVersion: "", readyType: "", unzipRetryCount: 0 };
  const temp = `${file}.panel-tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    await rename(temp, file);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

/* ---------- 通用小工具 ---------- */

/** 探测失败降级成 fallback，不让一条探测失败掀翻整个 status。 */
async function attempt<T>(task: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await task();
  } catch {
    return fallback;
  }
}

async function record(
  audit: AuditLog,
  action: string,
  target: string,
  result: string,
  before?: unknown,
  after?: unknown,
): Promise<void> {
  try {
    await audit.append({ actor: "owner", action, target, before, after, result });
  } catch (error) {
    console.error("[panel] 审计写入失败：", error);
  }
}

/** 轮询等某个端口监听；返回实际等待时长（毫秒）。 */
async function waitForPort(
  deps: OpsDeps,
  port: number,
  timeoutMs: number,
): Promise<{ ok: boolean; waitedMs: number }> {
  const started = deps.now();
  for (;;) {
    if (await attempt(() => deps.probePort(port), false)) {
      return { ok: true, waitedMs: deps.now() - started };
    }
    const elapsed = deps.now() - started;
    if (elapsed >= timeoutMs) return { ok: false, waitedMs: elapsed };
    await deps.sleep(PORT_POLL_INTERVAL_MS);
  }
}

/* ---------- 路由 ---------- */

export function opsRoutes(
  config: PanelConfig,
  audit: AuditLog,
  overrides: OpsDepsOverrides = {},
): OpsRoutes {
  const base = createOpsDeps(config);
  const deps: OpsDeps = {
    ...base,
    ...overrides,
    paths: { ...base.paths, ...(overrides.paths ?? {}) },
  };

  const portSpec = OPS_PORT_SPEC.map((item) =>
    item.name === "panel" ? { ...item, port: config.port } : item,
  );

  const status: Handler = async (_req, res) => {
    const at = new Date().toISOString();
    const [listening, qqProcs, napcatProcs, version, integrity, hotUpdateReady, token] = await Promise.all([
      Promise.all(portSpec.map((item) => attempt(() => deps.probePort(item.port), false))),
      attempt(() => deps.processCount("QQ.exe"), null),
      attempt(() => deps.processCount("NapCatWinBootMain.exe"), null),
      attempt(() => deps.qqVersion(), null),
      attempt(() => deps.directoryIntegrity(), "Unknown" as IntegrityLevel),
      attempt(() => deps.readHotUpdateReady(), ""),
      attempt(() => deps.controlToken(), null),
    ]);

    const ports: PortStatus[] = portSpec.map((item, index) => ({
      name: item.name,
      port: item.port,
      listening: listening[index] === true,
    }));
    const isListening = (port: number): boolean =>
      ports.some((item) => item.port === port && item.listening);

    const adapterListening = isListening(QQ_CONTROL_PORT);
    const adapterOnline =
      Boolean(token) && adapterListening
        ? await attempt(() => deps.adapterHealth(token as string), false)
        : false;

    const warnings: string[] = [];
    if (!adapterListening) warnings.push("QQ 适配器未就绪，可一键重启");
    if (!isListening(NAPCAT_WEBUI_PORT)) warnings.push("NapCat 未运行，可一键重启");
    if (adapterListening && token && !adapterOnline) warnings.push("适配器在线但 NapCat 未连上");
    if (integrity === "Low") warnings.push("目录完整性被降级，点修复（需管理员）");
    if (hotUpdateReady) {
      warnings.push(`有待应用的热更新 ${hotUpdateReady}，会破坏 NapCat 兼容，点修复清除`);
    }
    if (!token) warnings.push("面板未配置 QQ 控制口令牌，无法判断适配器在线");

    sendJson(res, 200, {
      ok: true,
      at,
      ports,
      processes: { qq: qqProcs, napcatBoot: napcatProcs },
      qq: {
        adapterOnline,
        napcatWebui: isListening(NAPCAT_WEBUI_PORT),
        version,
        integrity,
        hotUpdateReady,
        configured: Boolean(token),
      },
      warnings,
    });
  };

  const restartQqAdapter: Handler = async (_req, res) => {
    const started = deps.now();
    let killNote = "";
    try {
      const killed = await deps.execFileText(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", KILL_ADAPTER_PS],
        20_000,
      );
      killNote = `killExit=${killed.exitCode}`;
    } catch (error) {
      killNote = `killError=${messageOf(error)}`;
    }

    const token = await attempt(() => deps.controlToken(), null);
    const env: NodeJS.ProcessEnv = { ...process.env, DSH_HOME: join(deps.paths.repoRoot, ".dsh") };
    if (token) env.DAFEIYU_QQ_CONTROL_TOKEN = token;
    // 固定命令：cwd 是适配器目录，stdout/stderr 重定向到 logs（不拼接任何用户输入）。
    const command = `npm start 1> "${join(deps.paths.logDir, "qq.out.log")}" 2> "${join(deps.paths.logDir, "qq.err.log")}"`;
    try {
      deps.spawnDetached("cmd.exe", ["/c", command], { cwd: deps.paths.qqAdapterDir, env });
    } catch (error) {
      await record(audit, "ops.restart-qq-adapter", `127.0.0.1:${QQ_CONTROL_PORT}`, "spawn-failed");
      sendJson(res, 200, {
        ok: false,
        waitedMs: deps.now() - started,
        health: null,
        logTail: [],
        error: `适配器没能启动：${messageOf(error)}`,
      });
      return;
    }

    const wait = await waitForPort(deps, QQ_CONTROL_PORT, ADAPTER_RESTART_TIMEOUT_MS);
    const online =
      wait.ok && token ? await attempt(() => deps.adapterHealth(token as string), false) : false;
    const health = token ? { online } : null;
    const logTail = await attempt(() => deps.readAdapterLogTail(ADAPTER_LOG_TAIL_LINES), []);

    await record(
      audit,
      "ops.restart-qq-adapter",
      `127.0.0.1:${QQ_CONTROL_PORT}`,
      `${wait.ok ? "ok" : "timeout"} waitedMs=${wait.waitedMs} ${killNote}`,
      undefined,
      { waitedMs: wait.waitedMs, online: token ? online : null },
    );

    const timeoutSec = Math.round(ADAPTER_RESTART_TIMEOUT_MS / 1000);
    sendJson(res, 200, {
      ok: wait.ok,
      waitedMs: wait.waitedMs,
      health,
      logTail,
      ...(wait.ok
        ? {}
        : {
            error: `${timeoutSec} 秒内 8081 仍未监听：适配器可能没起来，请查看 logs/qq.out.log / logs/qq.err.log`,
          }),
    });
  };

  const restartNapcat: Handler = async (_req, res) => {
    const botQQ = await attempt(() => deps.readBotAccount(), null);
    if (!botQQ) {
      throw new HttpError(
        400,
        "读不到机器人 QQ 号：请确认 data/qq/bot-account.txt 存在、只有一行数字（命令只接受纯数字账号）",
      );
    }
    if (!/^\d{1,20}$/.test(botQQ)) {
      throw new HttpError(400, "机器人 QQ 号不是纯数字，已拒绝执行（只允许数字账号）");
    }

    const started = deps.now();
    let killExitCode: number | null = null;
    try {
      const killed = await deps.execFileText(
        "taskkill",
        ["/F", "/IM", "QQ.exe", "/IM", "NapCatWinBootMain.exe"],
        20_000,
      );
      killExitCode = killed.exitCode;
    } catch (error) {
      killExitCode = -1;
      console.error("[panel] 结束 QQ 进程失败：", error);
    }

    try {
      // botQQ 已通过 /^\d{1,20}$/ 校验，拼进固定模板也不会带出命令注入。
      deps.spawnDetached("cmd.exe", ["/c", `echo.| launcher-user.bat -q ${botQQ}`], {
        cwd: deps.paths.napcatShellDir,
        env: { ...process.env },
      });
    } catch (error) {
      await record(audit, "ops.restart-napcat", `127.0.0.1:${NAPCAT_WEBUI_PORT}`, "spawn-failed");
      sendJson(res, 200, {
        ok: false,
        waitedMs: deps.now() - started,
        qqProcs: null,
        webui: false,
        note: "会先关掉本机 QQ 进程，重启后可能需要在 NapCat WebUI 扫码",
        error: `NapCat 没能启动：${messageOf(error)}`,
      });
      return;
    }

    const wait = await waitForPort(deps, NAPCAT_WEBUI_PORT, NAPCAT_RESTART_TIMEOUT_MS);
    const qqProcs = await attempt(() => deps.processCount("QQ.exe"), null);
    const timeoutSec = Math.round(NAPCAT_RESTART_TIMEOUT_MS / 1000);

    await record(
      audit,
      "ops.restart-napcat",
      `127.0.0.1:${NAPCAT_WEBUI_PORT}`,
      `${wait.ok ? "ok" : "timeout"} waitedMs=${wait.waitedMs} killExit=${killExitCode ?? "-"}`,
      undefined,
      { waitedMs: wait.waitedMs, qqProcs },
    );

    sendJson(res, 200, {
      ok: wait.ok,
      waitedMs: wait.waitedMs,
      qqProcs,
      webui: wait.ok,
      note: "会先关掉本机 QQ 进程，重启后可能需要在 NapCat WebUI 扫码",
      killExitCode,
      ...(wait.ok
        ? {}
        : {
            error: `${timeoutSec} 秒内 6099 仍未监听：NapCat 可能没起来，或被 QQ 自检把注入打掉了；看 logs/napcat.out.log`,
          }),
    });
  };

  const fixHotupdate: Handler = async (_req, res) => {
    const file = deps.paths.hotUpdateFile;
    const doc = await loadHotUpdate(file);
    if (!doc.raw) {
      const error = doc.error ?? "读不到热更新配置文件";
      await record(audit, "ops.fix-hotupdate", file, "unreadable");
      sendJson(res, 200, { ok: false, error });
      return;
    }

    const before = doc.view;
    try {
      await clearHotUpdate(file, doc.raw);
    } catch (error) {
      const message = `写不进去（可能没有权限，或文件被 QQ 占用）：${messageOf(error)}`;
      await record(audit, "ops.fix-hotupdate", file, "write-failed", before);
      sendJson(res, 200, { ok: false, error: message });
      return;
    }

    const after: HotUpdateView = { readyVersion: "", readyType: "", unzipRetryCount: 0 };
    await record(audit, "ops.fix-hotupdate", file, "ok", before, after);
    sendJson(res, 200, { ok: true, before, after });
  };

  const fixIntegrity: Handler = async (_req, res) => {
    const fixCommands = [
      {
        name: "根目录",
        target: deps.paths.repoRoot,
        args: [deps.paths.repoRoot, "/setintegritylevel", "(OI)(CI)M"],
      },
      {
        name: "napcat-shell",
        target: deps.paths.napcatShellDir,
        args: [deps.paths.napcatShellDir, "/setintegritylevel", "(OI)(CI)M", "/T"],
      },
    ];

    const results: { name: string; target: string; exitCode: number; output: string }[] = [];
    for (const command of fixCommands) {
      try {
        const raw = await deps.execFileText("icacls", command.args, 20_000);
        results.push({
          name: command.name,
          target: command.target,
          exitCode: raw.exitCode,
          output: [raw.stdout, raw.stderr].filter((part) => part.trim()).join("\n").trim().slice(0, 2_000),
        });
      } catch (error) {
        results.push({
          name: command.name,
          target: command.target,
          exitCode: -1,
          output: messageOf(error),
        });
      }
    }

    const ok = results.every((row) => row.exitCode === 0);
    const error = ok
      ? undefined
      : "修复失败：需要管理员权限，请右键以管理员运行面板或启动器（当前进程权限不够时 icacls 会拒绝）";
    await record(
      audit,
      "ops.fix-integrity",
      deps.paths.repoRoot,
      ok ? "ok" : `failed:${results.map((row) => row.exitCode).join(",")}`,
      undefined,
      { exitCodes: results.map((row) => row.exitCode) },
    );
    sendJson(res, 200, { ok, results, ...(error ? { error } : {}) });
  };

  /**
   * 微信看护任务状态：只查计划任务，不装不卸。
   * 面板进程权限不够 / powershell 不可用时返回 ok:false + 原因，不伪造。
   */
  async function watchdogStatus(): Promise<{
    ok: boolean;
    task: string;
    installed: boolean;
    state?: string;
    lastRun?: string;
    lastResult?: number;
    nextRun?: string;
    intervalMinutes?: number | null;
    paused: boolean;
    scriptPresent: boolean;
    error?: string;
  }> {
    const paused = existsSync(deps.paths.wechatWatchdogPauseFile);
    const scriptPresent = existsSync(deps.paths.wechatWatchdogScript);
    const base = { task: WECHAT_WATCHDOG_TASK, paused, scriptPresent };
    try {
      const run = await deps.execFileText(
        "powershell",
        ["-NoProfile", "-NonInteractive", "-Command", WATCHDOG_QUERY_SCRIPT],
        20_000,
      );
      const text = (run.stdout ?? "").trim();
      const parsed = (text ? JSON.parse(text) : {}) as Record<string, unknown>;
      return {
        ok: true,
        installed: parsed.installed === true,
        intervalMinutes: parseRepetitionMinutes(parsed.interval),
        ...base,
        ...(typeof parsed.state === "string" ? { state: parsed.state } : {}),
        ...(typeof parsed.lastRun === "string" && parsed.lastRun ? { lastRun: parsed.lastRun } : {}),
        ...(typeof parsed.lastResult === "number" ? { lastResult: parsed.lastResult } : {}),
        ...(typeof parsed.nextRun === "string" && parsed.nextRun ? { nextRun: parsed.nextRun } : {}),
      };
    } catch (error) {
      return { ok: false, installed: false, intervalMinutes: null, error: messageOf(error), ...base };
    }
  }

  const wechatWatchdog: Handler = async (_req, res) => {
    sendJson(res, 200, await watchdogStatus());
  };

  /** 装 / 卸看护任务：参数只决定开关与间隔，命令固定，不拼接用户输入。 */
  const setWechatWatchdog: Handler = async (req, res) => {
    const body = await readJsonObject(req, 4 * 1024);
    const unknown = Object.keys(body).filter((key) => key !== "enabled" && key !== "intervalMinutes");
    if (unknown.length) {
      throw new HttpError(400, `只接受 enabled / intervalMinutes，不认识的字段：${unknown.join(" / ")}`);
    }
    if (typeof body.enabled !== "boolean") throw new HttpError(400, "enabled 必须是 true / false");

    let interval = WECHAT_WATCHDOG_DEFAULT_MINUTES;
    if (body.intervalMinutes !== undefined) {
      const n = body.intervalMinutes;
      if (typeof n !== "number" || !Number.isFinite(n) || !Number.isInteger(n)) {
        throw new HttpError(400, "intervalMinutes 必须是整数分钟");
      }
      if (n < WECHAT_WATCHDOG_MIN_MINUTES || n > WECHAT_WATCHDOG_MAX_MINUTES) {
        throw new HttpError(400, `intervalMinutes 必须在 ${WECHAT_WATCHDOG_MIN_MINUTES}–${WECHAT_WATCHDOG_MAX_MINUTES} 之间`);
      }
      interval = n;
    }

    const script = deps.paths.wechatWatchdogScript;
    if (!existsSync(script)) throw new HttpError(500, `找不到看护脚本：${script}`);

    const args = [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      script,
      body.enabled ? "-Install" : "-Uninstall",
    ];
    if (body.enabled) args.push("-IntervalMinutes", String(interval));

    const run = await deps.execFileText("powershell", args, 60_000);
    const output = [run.stdout, run.stderr]
      .filter((part) => part && part.trim())
      .join("\n")
      .trim()
      .slice(0, 2_000);
    const ok = run.exitCode === 0;
    await record(
      audit,
      "ops.wechat-watchdog",
      WECHAT_WATCHDOG_TASK,
      ok ? (body.enabled ? "enabled" : "disabled") : `failed:${run.exitCode}`,
    );
    if (!ok) {
      sendJson(res, 500, {
        ok: false,
        error: "看护任务操作失败（注册计划任务要管理员权限：用管理员身份运行面板/启动器）",
        output,
      });
      return;
    }
    const statusAfter = await watchdogStatus();
    sendJson(res, 200, { ...statusAfter, ok: true, enabled: body.enabled, output });
  };

  return {
    status,
    restartQqAdapter,
    restartNapcat,
    fixHotupdate,
    fixIntegrity,
    wechatWatchdog,
    setWechatWatchdog,
  };
}
