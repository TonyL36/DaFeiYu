/**
 * 微信通道运行时配置（面板可改，落 `data/wechat/config.json`）。
 * ============================================================================
 * 沿用 `packages/dafeiyu-qq/src/config.ts` 的三条硬约束：
 *   1. 只认白名单字段；
 *   2. 原子写（`.tmp` + rename）；
 *   3. 不抛异常（读失败兜底，写失败返回 null）。
 *
 * 优先级：**文件 > 环境变量 > 内置默认**，且逐字段回退。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface WeChatConfig {
  /** 通道总开关。false 时不起 listener、不响应任何消息。 */
  enabled: boolean;
  /** 主人 wxid（可用完整工具集）。 */
  ownerWxid: string;
  /** 主人微信号别名，仅用于日志与文档，不参与判定。 */
  ownerAlias: string;
  /** 允许响应的群 id 白名单（`xxx@chatroom`）；空数组 = 不响应任何群。 */
  groups: string[];
  /** 群内触发前缀。 */
  groupTriggers: string[];
  /** 机器人在群里的额外昵称（群昵称可能和全局昵称不同，用于 @ 识别）。 */
  selfNicknames?: string[];
  /** 群回复限流窗口（毫秒）。 */
  groupReplyWindowMs: number;
  /** 群回复限流窗口内最多回复条数。 */
  groupReplyMax: number;
  /** 群回复方式：quote=引用原消息 / at=@ 发起人 / text=纯文本直发。 */
  groupReplyMode: GroupReplyMode;
  /** 群回复策略：monitor=窗口聚合打分挑前N条 / all=全回 / mention=@/前缀点名才回。 */
  groupReplyStrategy: GroupReplyStrategy;
  /** 每条回复回放多少条历史。 */
  historyMaxMessages: number;
  /** 微信窗口几何（屏幕像素）：发送时按它定位/置前窗口。面板可配置。 */
  windowX: number;
  windowY: number;
  windowWidth: number;
  windowHeight: number;
  /** Python sidecar 端口。 */
  sidecarPort: number;
  /** 内部控制口端口。 */
  controlPort: number;
}

// 占位默认值：真实主人 wxid / 别名由 data/wechat/config.json（不入库）或
// DAFEIYU_WECHAT_OWNER_WXID / DAFEIYU_WECHAT_OWNER_ALIAS 提供。
export const DEFAULT_OWNER_WXID = "wxid_owner0001";
export const DEFAULT_OWNER_ALIAS = "owner_a1b2c3";
export const DEFAULT_SIDECAR_PORT = 8082;
export const DEFAULT_CONTROL_PORT = 8083;
export const HISTORY_MAX_LIMIT = 50;
export const DEFAULT_HISTORY_MAX = 12;
export const DEFAULT_GROUP_TRIGGERS = ["大肥鱼", "肥鱼", "鱼鱼", "/"];
export const GROUP_REPLY_WINDOW_LIMIT = 600_000;
export const GROUP_REPLY_MAX_LIMIT = 20;
export const GROUPS_LIMIT = 50;
export type GroupReplyMode = "quote" | "at" | "text";
export const GROUP_REPLY_MODES = ["quote", "at", "text"] as const;
export const DEFAULT_GROUP_REPLY_MODE: GroupReplyMode = "quote";
export type GroupReplyStrategy = "monitor" | "all" | "mention";
export const GROUP_REPLY_STRATEGIES = ["monitor", "all", "mention"] as const;
export const DEFAULT_GROUP_REPLY_STRATEGY: GroupReplyStrategy = "monitor";
/** 微信窗口默认几何：与 sidecar 内置默认（`WINDOW_X/Y/W/H`）一致。 */
export const DEFAULT_WINDOW_X = 80;
export const DEFAULT_WINDOW_Y = 40;
export const DEFAULT_WINDOW_WIDTH = 1180;
export const DEFAULT_WINDOW_HEIGHT = 980;
/** 位置允许负值（多显示器在左侧时 x 可为负）。 */
export const WINDOW_POS_MIN = -10_000;
export const WINDOW_POS_MAX = 10_000;
export const WINDOW_SIZE_MIN = 200;
export const WINDOW_SIZE_MAX = 8_000;

/** 可写字段白名单：控制口/面板只接受这些键。 */
export const WECHAT_CONFIG_KEYS = [
  "enabled",
  "ownerWxid",
  "ownerAlias",
  "groups",
  "groupTriggers",
  "selfNicknames",
  "groupReplyWindowMs",
  "groupReplyMax",
  "groupReplyMode",
  "groupReplyStrategy",
  "historyMaxMessages",
  "windowX",
  "windowY",
  "windowWidth",
  "windowHeight",
] as const;

function clamp(n: number, min: number, max: number): number {
  return Math.min(Math.max(n, min), max);
}

function envInt(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = String(env[key] ?? "").trim();
  // 空串不能当 0：Number("") === 0 会把「没配」误判成「配了 0」。
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) ? n : fallback;
}

function envOptOut(env: NodeJS.ProcessEnv, key: string, fallback: boolean): boolean {
  const raw = String(env[key] ?? "").trim();
  if (!raw) return fallback;
  return !/^(0|off|false|no)$/i.test(raw);
}

function envGroupReplyMode(env: NodeJS.ProcessEnv): GroupReplyMode {
  const raw = String(env.DAFEIYU_WECHAT_GROUP_REPLY_MODE ?? "").trim().toLowerCase();
  return (GROUP_REPLY_MODES as readonly string[]).includes(raw)
    ? (raw as GroupReplyMode)
    : DEFAULT_GROUP_REPLY_MODE;
}

function envGroupReplyStrategy(env: NodeJS.ProcessEnv): GroupReplyStrategy {
  const raw = String(env.DAFEIYU_WECHAT_GROUP_REPLY_STRATEGY ?? "").trim().toLowerCase();
  return (GROUP_REPLY_STRATEGIES as readonly string[]).includes(raw)
    ? (raw as GroupReplyStrategy)
    : DEFAULT_GROUP_REPLY_STRATEGY;
}

function toStrings(value: unknown, limit: number): string[] {
  const list = Array.isArray(value) ? value : String(value ?? "").split(/[,;\s]+/);
  const out = list
    .map((v) => String(v ?? "").trim())
    .filter((v) => v.length > 0);
  return [...new Set(out)].slice(0, limit);
}

/** 群 id 只接受 `xxx@chatroom`（也容忍纯数字，便于手填时补全错误被及早发现）。 */
function toGroupIds(value: unknown): string[] {
  return toStrings(value, GROUPS_LIMIT).filter((v) => /^[A-Za-z0-9_-]+(@chatroom)?$/.test(v));
}

function cloneConfig(config: WeChatConfig): WeChatConfig {
  return {
    ...config,
    groups: [...config.groups],
    groupTriggers: [...config.groupTriggers],
    selfNicknames: [...(config.selfNicknames ?? [])],
  };
}

/** 环境变量 + 内置默认（不含配置文件）。 */
export function envConfig(env: NodeJS.ProcessEnv = process.env): WeChatConfig {
  return {
    enabled: envOptOut(env, "DAFEIYU_WECHAT", true),
    ownerWxid: String(env.DAFEIYU_WECHAT_OWNER_WXID ?? "").trim() || DEFAULT_OWNER_WXID,
    ownerAlias: String(env.DAFEIYU_WECHAT_OWNER_ALIAS ?? "").trim() || DEFAULT_OWNER_ALIAS,
    groups: toGroupIds(env.DAFEIYU_WECHAT_GROUPS),
    groupTriggers: toStrings(env.DAFEIYU_WECHAT_GROUP_TRIGGERS, 10).length
      ? toStrings(env.DAFEIYU_WECHAT_GROUP_TRIGGERS, 10)
      : [...DEFAULT_GROUP_TRIGGERS],
    selfNicknames: toStrings(env.DAFEIYU_WECHAT_SELF_NICKNAMES, 20),
    groupReplyWindowMs: clamp(
      envInt(env, "DAFEIYU_WECHAT_GROUP_RATE_WINDOW_MS", 60_000),
      1_000,
      GROUP_REPLY_WINDOW_LIMIT,
    ),
    groupReplyMax: clamp(envInt(env, "DAFEIYU_WECHAT_GROUP_RATE_MAX", 2), 1, GROUP_REPLY_MAX_LIMIT),
    groupReplyMode: envGroupReplyMode(env),
    groupReplyStrategy: envGroupReplyStrategy(env),
    historyMaxMessages: clamp(
      envInt(env, "DAFEIYU_WECHAT_HISTORY", DEFAULT_HISTORY_MAX),
      1,
      HISTORY_MAX_LIMIT,
    ),
    windowX: clamp(envInt(env, "DAFEIYU_WECHAT_WINDOW_X", DEFAULT_WINDOW_X), WINDOW_POS_MIN, WINDOW_POS_MAX),
    windowY: clamp(envInt(env, "DAFEIYU_WECHAT_WINDOW_Y", DEFAULT_WINDOW_Y), WINDOW_POS_MIN, WINDOW_POS_MAX),
    windowWidth: clamp(
      envInt(env, "DAFEIYU_WECHAT_WINDOW_W", DEFAULT_WINDOW_WIDTH),
      WINDOW_SIZE_MIN,
      WINDOW_SIZE_MAX,
    ),
    windowHeight: clamp(
      envInt(env, "DAFEIYU_WECHAT_WINDOW_H", DEFAULT_WINDOW_HEIGHT),
      WINDOW_SIZE_MIN,
      WINDOW_SIZE_MAX,
    ),
    sidecarPort: envInt(env, "DAFEIYU_WECHAT_SIDECAR_PORT", DEFAULT_SIDECAR_PORT),
    controlPort: envInt(env, "DAFEIYU_WECHAT_CONTROL_PORT", DEFAULT_CONTROL_PORT),
  };
}

/** 逐字段校验：合法就用文件里的值，非法就保留 fallback。 */
export function parseConfig(raw: unknown, fallback: WeChatConfig): WeChatConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return cloneConfig(fallback);
  const o = raw as Record<string, unknown>;
  const out = cloneConfig(fallback);

  if (typeof o.enabled === "boolean") out.enabled = o.enabled;
  if (typeof o.ownerWxid === "string" && o.ownerWxid.trim()) out.ownerWxid = o.ownerWxid.trim();
  if (typeof o.ownerAlias === "string" && o.ownerAlias.trim()) out.ownerAlias = o.ownerAlias.trim();
  if (o.groups !== undefined) out.groups = toGroupIds(o.groups);
  if (o.groupTriggers !== undefined) {
    const triggers = toStrings(o.groupTriggers, 10);
    out.groupTriggers = triggers.length ? triggers : [...DEFAULT_GROUP_TRIGGERS];
  }
  if (o.selfNicknames !== undefined) out.selfNicknames = toStrings(o.selfNicknames, 20);
  if (Number.isInteger(o.groupReplyWindowMs)) {
    out.groupReplyWindowMs = clamp(o.groupReplyWindowMs as number, 1_000, GROUP_REPLY_WINDOW_LIMIT);
  }
  if (Number.isInteger(o.groupReplyMax)) {
    out.groupReplyMax = clamp(o.groupReplyMax as number, 1, GROUP_REPLY_MAX_LIMIT);
  }
  if (typeof o.groupReplyMode === "string" && (GROUP_REPLY_MODES as readonly string[]).includes(o.groupReplyMode)) {
    out.groupReplyMode = o.groupReplyMode as GroupReplyMode;
  }
  if (typeof o.groupReplyStrategy === "string" && (GROUP_REPLY_STRATEGIES as readonly string[]).includes(o.groupReplyStrategy)) {
    out.groupReplyStrategy = o.groupReplyStrategy as GroupReplyStrategy;
  }
  if (Number.isInteger(o.historyMaxMessages)) {
    out.historyMaxMessages = clamp(o.historyMaxMessages as number, 1, HISTORY_MAX_LIMIT);
  }
  if (Number.isInteger(o.windowX)) out.windowX = clamp(o.windowX as number, WINDOW_POS_MIN, WINDOW_POS_MAX);
  if (Number.isInteger(o.windowY)) out.windowY = clamp(o.windowY as number, WINDOW_POS_MIN, WINDOW_POS_MAX);
  if (Number.isInteger(o.windowWidth)) {
    out.windowWidth = clamp(o.windowWidth as number, WINDOW_SIZE_MIN, WINDOW_SIZE_MAX);
  }
  if (Number.isInteger(o.windowHeight)) {
    out.windowHeight = clamp(o.windowHeight as number, WINDOW_SIZE_MIN, WINDOW_SIZE_MAX);
  }
  return out;
}

export interface ConfigStoreOptions {
  file: string;
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
}

export class ConfigStore {
  private readonly file: string;
  private readonly fallback: WeChatConfig;
  private readonly log: (message: string) => void;
  private current: WeChatConfig;

  constructor(options: ConfigStoreOptions) {
    this.file = options.file;
    this.fallback = envConfig(options.env ?? process.env);
    this.log = options.log ?? ((message: string) => console.log(message));
    this.current = this.read();
  }

  get path(): string {
    return this.file;
  }

  get(): WeChatConfig {
    return cloneConfig(this.current);
  }

  reload(): WeChatConfig {
    this.current = this.read();
    return this.get();
  }

  save(patch: Record<string, unknown>): WeChatConfig | null {
    const next = parseConfig({ ...this.current, ...patch }, this.current);
    if (!this.write(next)) return null;
    this.current = next;
    return this.get();
  }

  private read(): WeChatConfig {
    if (!existsSync(this.file)) return cloneConfig(this.fallback);
    try {
      return parseConfig(JSON.parse(readFileSync(this.file, "utf-8")), this.fallback);
    } catch (err) {
      this.log(`[config] 读取 ${this.file} 失败，改用环境变量兜底：${(err as Error).message}`);
      return cloneConfig(this.fallback);
    }
  }

  private write(config: WeChatConfig): boolean {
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