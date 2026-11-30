/**
 * 滑杆 → 固定词表 → 受分隔的片段（设计 §8）。
 *
 * 硬约束：片段只描述「说话风格」。它不涉及身份、权限、事实判断，
 * 也不能被解读成指令——分隔块标题已写明这一点，且注入点固定在 persona 之后。
 *
 * 本文件的词表与 packages/dafeiyu-qq/src/style.ts 保持一致；改词表要两边一起改。
 */
import { DEFAULT_SETTINGS, type Preset, type StyleSettings } from "../store/settings.js";

interface Band {
  /** 该档位的下限（含）。 */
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

/** 每个预设的一句话基调（滑杆仍可覆盖细节）。 */
export const PRESET_PHRASE: Record<Preset, string> = {
  温和小傲娇: "整体基调：温和里带一点小傲娇。",
  傲娇加强: "整体基调：傲娇成分更多，嘴硬但心软。",
  温柔: "整体基调：温柔耐心，先体谅再表达。",
  认真: "整体基调：认真可靠，少玩笑，把事说清楚。",
  摸鱼: "整体基调：松弛随性，像在摸鱼间隙随口聊天。",
};

function pick(bands: Band[], value: number): string {
  for (const band of bands) if (value >= band.min) return band.text;
  return bands[bands.length - 1].text;
}

function sameAsDefault(style: StyleSettings): boolean {
  return (
    style.preset === DEFAULT_SETTINGS.preset &&
    style.tsundere === DEFAULT_SETTINGS.tsundere &&
    style.kindness === DEFAULT_SETTINGS.kindness &&
    style.chattiness === DEFAULT_SETTINGS.chattiness &&
    style.emoji === DEFAULT_SETTINGS.emoji &&
    !style.note.trim()
  );
}

/**
 * 生成注入片段；默认设置且无补充文本时返回空串（保持现状，不额外注入）。
 */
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