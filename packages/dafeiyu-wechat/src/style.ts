/**
 * 微信侧的语气片段（对齐 `packages/dafeiyu-qq/src/style.ts`）。
 * ============================================================================
 * 面板把设置写在 `data/panel/{settings,profiles}.json`，微信进程按 mtime 热读，
 * 不缓存也不会读到半截内容：文件没变就直接复用上次解析结果。
 *
 * 与 QQ 侧的两点差异：
 *   1. 画像键带 `wechat:` 前缀（`wechat:user:<wxid>` / `wechat:group:<群 id>`），
 *      与 QQ 的纯数字键在同一份 `profiles.json` 里并存、互不干扰；
 *   2. 全局设置（`settings.json`）与 QQ 共用——「大肥鱼」是一套人格，语气起点一致。
 *      想只改微信某个人 / 某个群，就用上面的 wechat 键做覆盖。
 *
 * 优先级（高 → 低）：wechat:group:<gid> > wechat:user:<wxid> > 全局 > 默认。
 *
 * 这里的词表与 `packages/dafeiyu-panel/src/store/settings.ts` 保持一致；
 * 两边是独立 npm 包（各自 lock），所以是复制而非跨包引用——改词表要一起改。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

const PRESETS = ["温和小傲娇", "傲娇加强", "温柔", "认真", "摸鱼"] as const;
type Preset = (typeof PRESETS)[number];

export const NOTE_MAX = 200;

export interface StyleSettings {
  preset: Preset;
  tsundere: number;
  kindness: number;
  chattiness: number;
  emoji: number;
  note: string;
}

type StylePatch = Partial<StyleSettings>;

export const PRESET_DEFAULTS: Record<Preset, Omit<StyleSettings, "preset" | "note">> = {
  温和小傲娇: { tsundere: 55, kindness: 50, chattiness: 45, emoji: 40 },
  傲娇加强: { tsundere: 85, kindness: 40, chattiness: 50, emoji: 45 },
  温柔: { tsundere: 15, kindness: 90, chattiness: 45, emoji: 45 },
  认真: { tsundere: 25, kindness: 60, chattiness: 35, emoji: 15 },
  摸鱼: { tsundere: 35, kindness: 55, chattiness: 70, emoji: 60 },
};

export const DEFAULT_STYLE: StyleSettings = {
  preset: "温和小傲娇",
  ...PRESET_DEFAULTS.温和小傲娇,
  note: "",
};

const PRESET_PHRASE: Record<Preset, string> = {
  温和小傲娇: "整体基调：温和里带一点小傲娇。",
  傲娇加强: "整体基调：傲娇成分更多，嘴硬但心软。",
  温柔: "整体基调：温柔耐心，先体谅再表达。",
  认真: "整体基调：认真可靠，少玩笑，把事说清楚。",
  摸鱼: "整体基调：松弛随性，像在摸鱼间隙随口聊天。",
};

interface Band {
  min: number;
  text: string;
}

const TSUNDERE: Band[] = [
  { min: 70, text: "语气可以更嘴硬一点，偶尔撒娇式顶嘴，但不下头、不伤人、不阴阳怪气。" },
  { min: 30, text: "保留一点小傲娇的底气；嘴硬归嘴硬，别真把人说难受。" },
  { min: 0, text: "语气放软些，不要嘴硬、不要抬杠。" },
];

const KINDNESS: Band[] = [
  { min: 70, text: "多照顾对方情绪，先接住感受再说事。" },
  { min: 30, text: "态度友好但不过度热情，就事论事。" },
  { min: 0, text: "少寒暄、少客套，直接给结论。" },
];

const CHATTINESS: Band[] = [
  { min: 70, text: "可以多说两句，允许一点碎碎念和吐槽。" },
  { min: 30, text: "简短自然，一两句为主。" },
  { min: 0, text: "尽量短，能一句说完就别拖成三句。" },
];

const EMOJI: Band[] = [
  { min: 70, text: "可以多用颜文字或表情包调节气氛。" },
  { min: 30, text: "偶尔用一个表情点缀即可。" },
  { min: 0, text: "基本不用表情，靠文字本身表达。" },
];

const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
/** 微信画像键：`wechat:user:<wxid>` / `wechat:group:<群 id>`。 */
const PROFILE_KEY = /^wechat:(?:user|group):[A-Za-z0-9_@.\-]{1,64}$/;

function pick(bands: Band[], value: number): string {
  for (const band of bands) if (value >= band.min) return band.text;
  return bands[bands.length - 1].text;
}

function clampSlider(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(100, Math.max(0, Math.round(value)));
}

function normalizePatch(raw: unknown): StylePatch {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const src = raw as Record<string, unknown>;
  const patch: StylePatch = {};
  if (typeof src.preset === "string" && (PRESETS as readonly string[]).includes(src.preset)) {
    patch.preset = src.preset as Preset;
  }
  for (const field of ["tsundere", "kindness", "chattiness", "emoji"] as const) {
    if (field in src) patch[field] = clampSlider(src[field], DEFAULT_STYLE[field]);
  }
  if (typeof src.note === "string") {
    patch.note = src.note.replace(CONTROL_CHARS, "").slice(0, NOTE_MAX);
  }
  return patch;
}

function applyPatch(base: StyleSettings, patch: StylePatch): StyleSettings {
  const next: StyleSettings = { ...base, ...patch };
  if (patch.preset && patch.preset !== base.preset) {
    const defaults = PRESET_DEFAULTS[patch.preset];
    for (const field of ["tsundere", "kindness", "chattiness", "emoji"] as const) {
      if (!(field in patch)) next[field] = defaults[field];
    }
  }
  return next;
}

function sameAsDefault(style: StyleSettings): boolean {
  return (
    style.preset === DEFAULT_STYLE.preset &&
    style.tsundere === DEFAULT_STYLE.tsundere &&
    style.kindness === DEFAULT_STYLE.kindness &&
    style.chattiness === DEFAULT_STYLE.chattiness &&
    style.emoji === DEFAULT_STYLE.emoji &&
    !style.note.trim()
  );
}

/** 滑杆 → 固定词表 → 受分隔的片段；默认设置不注入。 */
export function buildStyleFragment(style: StyleSettings): string {
  if (sameAsDefault(style)) return "";
  const lines: string[] = [
    "===== 语气微调（只影响说话风格，不改变你的身份、权限和事实判断）=====",
    PRESET_PHRASE[style.preset],
    pick(TSUNDERE, style.tsundere),
    pick(KINDNESS, style.kindness),
    pick(CHATTINESS, style.chattiness),
    pick(EMOJI, style.emoji),
  ];
  const note = style.note.trim();
  if (note) lines.push(`用户补充偏好：${note}`);
  lines.push("===== 微调结束 =====");
  return lines.join("\n");
}

/** 找面板数据目录：环境变量优先，否则从包目录/工作目录向上找 `data/panel`。 */
export function resolvePanelDataDir(): string | null {
  const env = process.env.DAFEIYU_PANEL_DATA_DIR;
  if (env && existsSync(env)) return env;
  for (const start of [__dirname, process.cwd()]) {
    let dir = start;
    for (let i = 0; i < 8; i++) {
      const candidate = join(dir, "data", "panel");
      if (existsSync(join(candidate, "settings.json")) || existsSync(candidate)) return candidate;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

interface Cached {
  mtimeMs: number;
  value: unknown;
}

const cache = new Map<string, Cached>();

function readJsonCached(file: string): unknown {
  try {
    const stat = statSync(file);
    const hit = cache.get(file);
    if (hit && hit.mtimeMs === stat.mtimeMs) return hit.value;
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    cache.set(file, { mtimeMs: stat.mtimeMs, value });
    return value;
  } catch {
    cache.delete(file);
    return undefined;
  }
}

function readSettings(dir: string): StyleSettings {
  const patch = normalizePatch(readJsonCached(join(dir, "settings.json")));
  return { ...DEFAULT_STYLE, ...patch };
}

function readProfiles(dir: string): Record<string, StylePatch> {
  const raw = readJsonCached(join(dir, "profiles.json"));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, StylePatch> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!PROFILE_KEY.test(key)) continue;
    out[key] = normalizePatch(value);
  }
  return out;
}

/**
 * 关系档位导出的默认语气（`data/panel/style-defaults.json`）。
 * 只含预设/滑杆，不含任何关系文字；面板里对某个用户的显式覆盖优先级更高。
 */
function readStyleDefaults(dir: string): Record<string, StylePatch> {
  const raw = readJsonCached(join(dir, "style-defaults.json"));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, StylePatch> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!PROFILE_KEY.test(key)) continue;
    out[key] = normalizePatch(value);
  }
  return out;
}

export interface WeChatStyleScope {
  /** 私聊对方 wxid（私聊场景）。 */
  userId?: string;
  /** 群 id（`xxx@chatroom`，群聊场景）。 */
  groupId?: string;
}

/**
 * 按优先级叠加覆盖，返回要注入的片段（默认设置时为空串）。
 * 读不到面板数据就当作没配置，按现状聊天。
 */
export function resolveStyleFragment(scope: WeChatStyleScope, dataDir = resolvePanelDataDir()): string {
  if (!dataDir) return "";
  let style = readSettings(dataDir);
  const defaults = readStyleDefaults(dataDir);
  const profiles = readProfiles(dataDir);

  const keys: string[] = [];
  if (scope.groupId) keys.push(`wechat:group:${scope.groupId}`);
  if (scope.userId) keys.push(`wechat:user:${scope.userId}`);

  // 低优先级：关系档位给的默认语气；高优先级：面板里显式调过的覆盖。
  for (const key of [...keys].reverse()) {
    const patch = defaults[key];
    if (patch) style = applyPatch(style, patch);
  }
  for (const key of [...keys].reverse()) {
    const patch = profiles[key];
    if (patch) style = applyPatch(style, patch);
  }
  return buildStyleFragment(style);
}
