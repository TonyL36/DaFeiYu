/**
 * 微信侧表情包服务（移植自 dafeiyu-qq，与 QQ 共用同一套 nekowhale 数据）。
 * ============================================================================
 * 能力与 QQ 侧一致：
 *   - 表情请求（"发个摸鱼的表情包"）→ search → 懒下载 GIF → 发图
 *   - 回复里的 `[sticker:名字|情绪词]` 标记 → parseReply 拆成文字段 + 图片段
 *
 * 数据目录：`<repo>/data/nekowhale`（与 QQ 共享，已下载的 packs 直接复用）。
 * 知识库：`data/nekowhale/cache/meme/kit/nekowhale.json` 优先，
 *         退化到 `packages/dafeiyu-qq/meta/nekowhale.json` 离线兜底。
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { StickerKit } from "./nekowhale/index.js";
import type { Segment, Sticker } from "./nekowhale/types.js";

export type { Segment, Sticker };

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, "..", "..", "..");

/** 表情请求正则：匹配"发个xxx表情包""来个xxx表情""xxx的表情包"等。 */
const EMOJI_REQUEST_RE = /(?:发个|来个|来张|发张|给我个|整个)(.+?)(?:的)?(?:表情包?|表情|图|图片)$/;

/** 从文本中提取表情主题；不是表情请求返回 null。 */
export function detectEmojiRequest(text: string): string | null {
  const m = text.match(EMOJI_REQUEST_RE);
  if (m) return m[1].trim();
  const m2 = text.match(/^(.+?)(?:的)?表情包$/);
  if (m2 && m2[1].length <= 20) return m2[1].trim();
  return null;
}

/** 离线/本地知识库候选路径（按优先级）。 */
function resolveBundledMeta(): string | undefined {
  const candidates = [
    join(repoRoot, "data", "nekowhale", "cache", "meme", "kit", "nekowhale.json"),
    join(repoRoot, "packages", "dafeiyu-qq", "meta", "nekowhale.json"),
  ];
  return candidates.find((p) => existsSync(p));
}

export interface StickerServiceOptions {
  /** 数据目录，默认 `<repo>/data/nekowhale`（与 QQ 共享）。 */
  dataDir?: string;
  /** 表情包站点，默认 https://kiriyuki.com。 */
  site?: string;
  /** 启用的 pack，默认大肥鱼 + 大肥鱼和GPT娘。 */
  packs?: string[];
  /** 同步模式：lazy（首次使用下载）/ startup / off（纯离线）。 */
  autoSync?: "startup" | "lazy" | "off";
  log?: (message: string) => void;
}

/** 适配器只依赖这层最小接口，方便测试替身。 */
export interface StickerPort {
  ready(): Promise<void>;
  readonly emotions: string[];
  searchTheme(theme: string): Promise<Sticker | undefined>;
  /** 按名字解析；名字不是表情名时，当作情绪词随机取一张。 */
  pick(ref: string): Promise<Sticker | undefined>;
  ensureFile(ref: string | Sticker): Promise<string>;
  parseReply(text: string): Promise<Segment[]>;
  random(opts?: { emotion?: string }): Promise<Sticker | undefined>;
}

export class StickerService implements StickerPort {
  readonly kit: StickerKit;

  constructor(options: StickerServiceOptions = {}) {
    const log = options.log ?? ((message: string) => console.log(`[sticker] ${message}`));
    const dataDir =
      options.dataDir ?? process.env.DAFEIYU_STICKER_DIR ?? join(repoRoot, "data", "nekowhale");
    const kitOpts: ConstructorParameters<typeof StickerKit>[0] = {
      dataDir,
      autoSync: options.autoSync ?? "lazy",
      log: (msg, level) => {
        if (level === "warn") console.warn(`[sticker] ${msg}`);
        else log(msg);
      },
    };
    const bundledMeta = resolveBundledMeta();
    if (bundledMeta) kitOpts.bundledMeta = bundledMeta;
    if (options.site) kitOpts.site = options.site;
    if (options.packs) kitOpts.packs = options.packs;
    this.kit = new StickerKit(kitOpts);
  }

  ready(): Promise<void> {
    return this.kit.ready();
  }

  get emotions(): string[] {
    return this.kit.emotions;
  }

  /** 按主题/情绪搜一张表情；未命中返回 undefined（调用方退回文字回复）。 */
  async searchTheme(theme: string): Promise<Sticker | undefined> {
    const hits = await this.kit.search(theme, { limit: 1 });
    return hits[0]?.sticker;
  }
  pick(ref: string): Promise<Sticker | undefined> {
    return this.kit.pick(ref);
  }

  /** 取本地 GIF 路径（懒下载）。 */
  async ensureFile(ref: string | Sticker): Promise<string> {
    const { path } = await this.kit.file(ref);
    return path;
  }

  parseReply(text: string): Promise<Segment[]> {
    return this.kit.parseReply(text);
  }

  random(opts: { emotion?: string } = {}): Promise<Sticker | undefined> {
    return this.kit.random(opts);
  }
}