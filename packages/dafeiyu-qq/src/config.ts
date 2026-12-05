/**
 * QQ 进程运行时配置（面板可改，落 `data/qq/config.json`）。
 * ============================================================================
 * 之前「主人 QQ / 群白名单 / 日报推送对象」只能靠环境变量，改一次要重启进程。
 * 用户要求这些能在面板里改、改完 reload 即生效，所以落成一份可写配置文件。
 *
 * 优先级：**文件 > 环境变量 > 内置默认**。文件不存在、字段缺失或值非法时，
 * **逐字段**回退到环境变量，再回退默认值——手改坏一行不会把进程带崩。
 *
 * 三条硬约束：
 *   1. **只认白名单字段**：多余字段不写进文件（避免面板一次笔误塞进垃圾键）；
 *   2. **原子写**：先写 `.tmp` 再 rename，写入中途崩溃不会留下半截 JSON；
 *   3. **不抛异常**：读失败用兜底值；写失败返回 null，由调用方如实报错。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DEFAULT_OWNER_TIMEOUT_MS, clampTimeoutMs } from "./agent";

export interface QqConfig {
  /** 主人的 QQ 号（可用完整工具集）。 */
  ownerQQ: number;
  /** 允许响应的群号白名单；空数组 = 不响应任何群。 */
  groups: number[];
  /** B 站日报推送桥总开关。 */
  biliPushEnabled: boolean;
  /** 日报「额外」收件人；**主人 QQ 始终会收到**，这里填的是在主人之外顺带再推给谁；空数组 = 只推主人。 */
  biliPushTargets: number[];
  /** 每条回复回放多少条历史（user + assistant 都算）。 */
  historyMaxMessages: number;
  /** 逐字对话落盘保留天数，超期清理；摘要是长期记忆，不受此限。 */
  retentionDays: number;
  /**
   * 主人每轮原生 Agent 的上限（毫秒），超时进程会被结束并**主动私聊告知**。
   * 非主人不受它影响，固定用 agent.ts 的 DEFAULT_GUEST_TIMEOUT_MS（2 分钟）。
   */
  agentTimeoutMs: number;
  /**
   * 允许「主动发消息」（面板发消息 / 控制口补发）的额外 QQ 号。
   * 主人始终允许；这里填的是主人之外可以发的对象。空数组 = 只能发给主人。
   * 仅限私聊，且必须是有会话往来或主人显式加进来的号，不做群发。
   */
  sendAllowlist: number[];
}

export const HISTORY_MAX_LIMIT = 50;
export const RETENTION_DAYS_LIMIT = 90;
export const DEFAULT_HISTORY_MAX = 12;
export const DEFAULT_RETENTION_DAYS = 10;
// 占位默认值：真实主人 QQ 由 data/qq/config.json（不入库）或 DAFEIYU_QQ_OWNER_ID 提供。
export const DEFAULT_OWNER_QQ = 10001;
export const BILI_PUSH_TARGETS_LIMIT = 20;
/** 「主动发消息」额外收件人上限。 */
export const SEND_ALLOWLIST_LIMIT = 50;

/** 可写字段白名单：面板/控制口只接受这些键。 */
export const QQ_CONFIG_KEYS = [
  "ownerQQ",
  "groups",
  "biliPushEnabled",
  "biliPushTargets",
  "historyMaxMessages",
  "retentionDays",
  "agentTimeoutMs",
  "sendAllowlist",
] as const;

function clamp(n: number, min: number, max: number): number {
  return Math.min(Math.max(n, min), max);
}

function envInt(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = String(env[key] ?? "").trim();
  // 空串不能当 0：Number("") === 0 是整数，会把「没配」误判成「配了 0」。
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) ? n : fallback;
}

function toPositiveInts(value: unknown): number[] {
  const list = Array.isArray(value) ? value : String(value ?? "").split(/[,\s]+/);
  return list
    .map((v) => Number(String(v).trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
}

/** 去重 + 截断到上限的收件人列表。 */
function toUids(value: unknown, limit = BILI_PUSH_TARGETS_LIMIT): number[] {
  return [...new Set(toPositiveInts(value))].slice(0, limit);
}

/** 布尔开关：空串 = 用默认；`0/off/false/no` = 关。 */
function envOptOut(env: NodeJS.ProcessEnv, key: string, fallback: boolean): boolean {
  const raw = String(env[key] ?? "").trim();
  if (!raw) return fallback;
  return !/^(0|off|false|no)$/i.test(raw);
}

/** 深拷贝一层数组字段，避免外部改动污染内部状态。 */
function cloneConfig(config: QqConfig): QqConfig {
  return {
    ...config,
    groups: [...config.groups],
    biliPushTargets: [...config.biliPushTargets],
    sendAllowlist: [...config.sendAllowlist],
  };
}

/** 环境变量 + 内置默认（不含配置文件）。 */
export function envConfig(env: NodeJS.ProcessEnv = process.env): QqConfig {
  return {
    ownerQQ: Math.max(1, envInt(env, "DAFEIYU_QQ_OWNER_ID", DEFAULT_OWNER_QQ)),
    groups: toPositiveInts(env.DAFEIYU_QQ_GROUPS),
    biliPushEnabled: envOptOut(env, "DAFEIYU_BILI_PUSH_ENABLED", true),
    biliPushTargets: toUids(env.DAFEIYU_BILI_PUSH_TARGETS),
    historyMaxMessages: clamp(envInt(env, "DAFEIYU_QQ_HISTORY", DEFAULT_HISTORY_MAX), 1, HISTORY_MAX_LIMIT),
    retentionDays: clamp(
      envInt(env, "DAFEIYU_QQ_RETENTION_DAYS", DEFAULT_RETENTION_DAYS),
      1,
      RETENTION_DAYS_LIMIT,
    ),
    // 主人单轮上限：环境变量可覆盖默认 15 分钟，越界夹到 1 分钟–1 小时。
    agentTimeoutMs: clampTimeoutMs(envInt(env, "DAFEIYU_QQ_AGENT_TIMEOUT_MS", DEFAULT_OWNER_TIMEOUT_MS)),
    sendAllowlist: toUids(env.DAFEIYU_QQ_SEND_ALLOWLIST, SEND_ALLOWLIST_LIMIT),
  };
}

/**
 * 日报实际收件人：
 * - 开关关 → 空（不推送）；
 * - 开关开 → **主人 QQ 始终在内**（主人 QQ 一改，收件人随之改）；
 * - `biliPushTargets` 是「额外收件人」：填了就在主人之外顺带推给他们，空的就只推主人。
 *   与主人重复的 QQ 去重，主人不会因此收到两份。
 */
export function biliRecipients(config: QqConfig): number[] {
  if (!config.biliPushEnabled) return [];
  return [...new Set([config.ownerQQ, ...toUids(config.biliPushTargets)])];
}

/** 逐字段校验：合法就用文件里的值，非法就保留 fallback（环境变量/默认）。 */
export function parseConfig(raw: unknown, fallback: QqConfig): QqConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return cloneConfig(fallback);
  const o = raw as Record<string, unknown>;
  const out = cloneConfig(fallback);

  if (Number.isInteger(o.ownerQQ) && (o.ownerQQ as number) > 0) out.ownerQQ = o.ownerQQ as number;
  if (o.groups !== undefined) out.groups = toPositiveInts(o.groups);
  if (typeof o.biliPushEnabled === "boolean") out.biliPushEnabled = o.biliPushEnabled;
  if (o.biliPushTargets !== undefined) out.biliPushTargets = toUids(o.biliPushTargets);
  if (Number.isInteger(o.historyMaxMessages)) {
    out.historyMaxMessages = clamp(o.historyMaxMessages as number, 1, HISTORY_MAX_LIMIT);
  }
  if (Number.isInteger(o.retentionDays)) {
    out.retentionDays = clamp(o.retentionDays as number, 1, RETENTION_DAYS_LIMIT);
  }
  if (Number.isInteger(o.agentTimeoutMs) && (o.agentTimeoutMs as number) > 0) {
    out.agentTimeoutMs = clampTimeoutMs(o.agentTimeoutMs);
  }
  if (o.sendAllowlist !== undefined) out.sendAllowlist = toUids(o.sendAllowlist, SEND_ALLOWLIST_LIMIT);
  return out;
}

export interface ConfigStoreOptions {
  /** 配置文件路径，如 `<repo>/data/qq/config.json`。 */
  file: string;
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
}

export class ConfigStore {
  private readonly file: string;
  private readonly fallback: QqConfig;
  private readonly log: (message: string) => void;
  private current: QqConfig;

  constructor(options: ConfigStoreOptions) {
    this.file = options.file;
    this.fallback = envConfig(options.env ?? process.env);
    this.log = options.log ?? ((message: string) => console.log(message));
    this.current = this.read();
  }

  get path(): string {
    return this.file;
  }

  get(): QqConfig {
    return cloneConfig(this.current);
  }

  /** 从磁盘重读；文件缺失/损坏时退回环境变量兜底值。 */
  reload(): QqConfig {
    this.current = this.read();
    return this.get();
  }

  /** 合并写入（只落白名单字段）并原子落盘。写失败返回 null。 */
  save(patch: Record<string, unknown>): QqConfig | null {
    const next = parseConfig({ ...this.current, ...patch }, this.current);
    if (!this.write(next)) return null;
    this.current = next;
    return this.get();
  }

  private read(): QqConfig {
    if (!existsSync(this.file)) return cloneConfig(this.fallback);
    try {
      return parseConfig(JSON.parse(readFileSync(this.file, "utf-8")), this.fallback);
    } catch (err) {
      this.log(`[config] 读取 ${this.file} 失败，改用环境变量兜底：${(err as Error).message}`);
      return cloneConfig(this.fallback);
    }
  }

  private write(config: QqConfig): boolean {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(config, null, 2), "utf-8");
      renameSync(tmp, this.file);
      return true;
    } catch (err) {
      this.log(`[config] 写入 ${this.file} 失败：${(err as Error).message}`);
      return false;
    }
  }
}
