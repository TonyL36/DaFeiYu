/**
 * 大肥鱼表情包服务（基于 nekowhale-stickers 核心）。
 *
 * 整合点：
 *   - 表情请求（"发个摸鱼的表情包"）→ search + 下载 GIF → 发图
 *   - 回复里的 [sticker:名字] 或 [sticker:情绪词] 标记 → parseReply 拆成文字+图片段
 *
 * 数据目录：<repo>/data/nekowhale（已 .gitignore）。GIF 懒下载，首次使用才拉。
 * 知识库：meta/nekowhale.json 作为 bundledMeta 离线兜底，启动时从 kiriyuki.com 增量更新。
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { StickerKit } from "./nekowhale/index.js";
import type { Segment, Sticker } from "./nekowhale/types.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** 离线知识库路径（随包发布的 meta/nekowhale.json）。 */
const BUNDLED_META = join(__dirname, "..", "meta", "nekowhale.json");

export interface StickerServiceOptions {
  /** 数据目录，默认 <repo>/data/nekowhale。 */
  dataDir?: string;
  /** 表情包站点，默认 https://kiriyuki.com。 */
  site?: string;
  /** 启用的表情包 pack，默认大肥鱼 + 大肥鱼和GPT娘。 */
  packs?: string[];
  /** 同步模式：lazy（首次使用下载）/ startup（启动时全量）/ off（纯离线）。默认 lazy。 */
  autoSync?: "startup" | "lazy" | "off";
}

/**
 * 表情包服务。封装 StickerKit，提供 QQ 侧需要的三个能力：
 *   1. ready() —— 加载知识库 + manifest（首次会等网络，之后后台刷新）
 *   2. searchTheme(theme) —— 按主题/情绪搜一张最合适的表情
 *   3. ensureFile(sticker) —— 下载并返回本地 GIF 路径
 *   4. parseReply(text) —— 把回复里的 [sticker:REF] 拆成文字+图片段
 */
export class StickerService {
  readonly kit: StickerKit;

  constructor(options: StickerServiceOptions = {}) {
    const dataDir = options.dataDir ?? process.env.DAFEIYU_STICKER_DIR ?? join(process.cwd(), "data", "nekowhale");
    // 只传已定义的选项，避免 undefined 覆盖 StickerKit 的默认值（JS spread 坑）。
    const kitOpts: ConstructorParameters<typeof StickerKit>[0] = {
      dataDir,
      bundledMeta: BUNDLED_META,
      autoSync: options.autoSync ?? "lazy",
      log: (msg, level) => {
        if (level === "warn") console.warn(`[sticker] ${msg}`);
        else console.log(`[sticker] ${msg}`);
      },
    };
    if (options.site) kitOpts.site = options.site;
    if (options.packs) kitOpts.packs = options.packs;
    this.kit = new StickerKit(kitOpts);
  }

  /** 加载知识库（首次可能等网络刷新，之后立即返回）。 */
  ready(): Promise<void> {
    return this.kit.ready();
  }

  /** 所有可用情绪词（用于提示 Agent 可以用哪些情绪词）。 */
  get emotions(): string[] {
    return this.kit.emotions;
  }

  /**
   * 按主题/情绪搜索一张最合适的表情。
   * 返回 undefined 表示没找到（调用方应退回 CogView 或文字回复）。
   */
  async searchTheme(theme: string): Promise<Sticker | undefined> {
    const hits = await this.kit.search(theme, { limit: 1 });
    return hits[0]?.sticker;
  }

  /**
   * 取一张表情的本地文件路径（懒下载）。
   * 传 Sticker 对象或名字/编号/情绪词都行。
   */
  async ensureFile(ref: string | Sticker): Promise<string> {
    const { path } = await this.kit.file(ref);
    return path;
  }

  /**
   * 把回复里的 [sticker:名字] / [sticker:情绪词] 拆成段。
   * 文字段直接发，表情段需要调 ensureFile 拿路径再发图。
   */
  parseReply(text: string): Promise<Segment[]> {
    return this.kit.parseReply(text);
  }

  /** 随机一张表情（可选情绪）。 */
  random(opts: { emotion?: string } = {}): Promise<Sticker | undefined> {
    return this.kit.random(opts);
  }
}
