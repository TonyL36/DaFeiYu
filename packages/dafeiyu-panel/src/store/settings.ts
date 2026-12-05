/**
 * 风格设置与按目标画像的读写（设计 §8/§9）。
 *
 * 硬约束：
 *   - 文件名固定，不接受任何路径参数（U2）；
 *   - 字段白名单：出现未知字段即 400；
 *   - 滑杆 0-100 整数；note ≤ 200 字且过滤控制字符；
 *   - preset 只接受枚举值。
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { HttpError } from "../errors.js";

export const PRESETS = ["温和小傲娇", "傲娇加强", "温柔", "认真", "摸鱼"] as const;
export type Preset = (typeof PRESETS)[number];

export const NOTE_MAX = 200;

export interface StyleSettings {
  preset: Preset;
  tsundere: number;
  kindness: number;
  chattiness: number;
  emoji: number;
  note: string;
}

export type StylePatch = Partial<StyleSettings>;

/** 每个预设对应的滑杆起点（供 UI 展示与片段生成复用）。 */
export const PRESET_DEFAULTS: Record<Preset, Omit<StyleSettings, "preset" | "note">> = {
  温和小傲娇: { tsundere: 55, kindness: 50, chattiness: 45, emoji: 40 },
  傲娇加强: { tsundere: 85, kindness: 40, chattiness: 50, emoji: 45 },
  温柔: { tsundere: 15, kindness: 90, chattiness: 45, emoji: 45 },
  认真: { tsundere: 25, kindness: 60, chattiness: 35, emoji: 15 },
  摸鱼: { tsundere: 35, kindness: 55, chattiness: 70, emoji: 60 },
};

export const DEFAULT_SETTINGS: StyleSettings = {
  preset: "温和小傲娇",
  ...PRESET_DEFAULTS.温和小傲娇,
  note: "",
};

const STYLE_FIELDS = ["preset", "tsundere", "kindness", "chattiness", "emoji", "note"] as const;

/**
 * 画像键白名单：
 *   QQ    user:<id> / group:<id> / group:<id>:user:<id>（id 为纯数字）
 *   微信  wechat:user:<wxid> / wechat:group:<群 id>
 * 两个通道共用同一份 `profiles.json`，各自按自己的键取用，互不干扰。
 */
const PROFILE_KEY =
  /^(?:(?:user|group):\d{1,20}(?::user:\d{1,20})?|wechat:(?:user|group):[A-Za-z0-9_@.\-]{1,64})$/;

const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

export function stripControlChars(text: string): string {
  return text.replace(CONTROL_CHARS, "");
}

function assertSlider(field: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 100) {
    throw new HttpError(400, `${field} 必须是 0-100 的整数`);
  }
  return value;
}

/**
 * 校验并清洗一段风格补丁；未知字段一律 400。
 * 传入的字段都会被规范化：滑杆取整、note 去控制字符并截断到 200。
 */
export function normalizeStylePatch(input: unknown): StylePatch {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new HttpError(400, "风格设置必须是对象");
  }
  const raw = input as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!(STYLE_FIELDS as readonly string[]).includes(key)) {
      throw new HttpError(400, `不支持写入字段：${key}`);
    }
  }

  const patch: StylePatch = {};
  if ("preset" in raw) {
    const preset = raw.preset;
    if (typeof preset !== "string" || !(PRESETS as readonly string[]).includes(preset)) {
      throw new HttpError(400, `preset 只能是：${PRESETS.join(" / ")}`);
    }
    patch.preset = preset as Preset;
  }
  for (const field of ["tsundere", "kindness", "chattiness", "emoji"] as const) {
    if (field in raw) patch[field] = assertSlider(field, raw[field]);
  }
  if ("note" in raw) {
    if (typeof raw.note !== "string") throw new HttpError(400, "note 必须是字符串");
    patch.note = stripControlChars(raw.note).slice(0, NOTE_MAX);
  }
  return patch;
}

/** 应用补丁到完整设置上（预设变更时，未显式给出的滑杆跟随预设默认值）。 */
export function applyStylePatch(base: StyleSettings, patch: StylePatch): StyleSettings {
  const next: StyleSettings = { ...base, ...patch };
  if (patch.preset && patch.preset !== base.preset) {
    const defaults = PRESET_DEFAULTS[patch.preset];
    for (const field of ["tsundere", "kindness", "chattiness", "emoji"] as const) {
      if (!(field in patch)) next[field] = defaults[field];
    }
  }
  return next;
}

/** 归一化并校验一个画像键，非法即 400。 */
export function normalizeProfileKey(key: unknown): string {
  if (typeof key !== "string" || !PROFILE_KEY.test(key)) {
    throw new HttpError(400, `画像键不合法：${String(key)}（QQ 用 user:<id> / group:<id> / group:<id>:user:<id>；微信用 wechat:user:<wxid> / wechat:group:<群 id>）`);
  }
  return key;
}

async function readJsonFile(file: string, fallback: unknown): Promise<unknown> {
  try {
    const raw = await readFile(file, "utf8");
    return JSON.parse(raw);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw error;
  }
}

/** 原子写：先写临时文件再改名，避免半截内容。 */
async function writeJsonFile(file: string, value: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
  await rename(tmp, file);
}

export async function readSettings(file: string): Promise<StyleSettings> {
  const data = await readJsonFile(file, DEFAULT_SETTINGS);
  // 落盘内容也过一遍校验：被手工改坏时回退默认，不让坏值生效。
  try {
    const patch = normalizeStylePatch(data);
    return { ...DEFAULT_SETTINGS, ...patch };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export async function writeSettings(file: string, settings: StyleSettings): Promise<void> {
  await writeJsonFile(file, settings);
}

export type Profiles = Record<string, StylePatch>;

export async function readProfiles(file: string): Promise<Profiles> {
  const data = await readJsonFile(file, {});
  if (!data || typeof data !== "object" || Array.isArray(data)) return {};
  const out: Profiles = {};
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    if (!PROFILE_KEY.test(key)) continue;
    try {
      out[key] = normalizeStylePatch(value);
    } catch {
      // 单个画像损坏不影响其它画像
    }
  }
  return out;
}

export async function writeProfiles(file: string, profiles: Profiles): Promise<void> {
  await writeJsonFile(file, profiles);
}