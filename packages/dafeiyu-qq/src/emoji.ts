/**
 * 本地表情库：关键词 → 表情包图片。
 *
 * 生成流程：关键词 → L2 模型写图描述（prompt）→ 智谱 CogView-3-flash 生图 → 存本地。
 * 已生成的表情按关键词缓存，重复请求直接复用。
 *
 * 安全约束：
 * - 只在本地生成和存储，不转发外部 URL 给 QQ（规避内容风险）。
 * - CogView 自带内容审核，违规会返回错误而非生成图片。
 */

import { existsSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { join, extname } from "node:path";

/** 预置图片支持的扩展名。 */
const PRESET_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);

/** 一张已落盘的表情。 */
export interface EmojiRecord {
  /** 触发关键词（小写、去空格）。 */
  keyword: string;
  /** 原始主题描述。 */
  theme: string;
  /** L2 模型生成的图描述 prompt（预置图为空）。 */
  prompt?: string;
  /** 本地图片绝对路径。 */
  filePath: string;
  /** 是否为用户提供的预置图片。 */
  preset?: boolean;
  /** 生成/入库时间戳。 */
  createdAt: number;
}

/** 表情库配置。 */
export interface EmojiLibraryOptions {
  /** 存储目录，默认 <repo>/data/emojis。 */
  dir?: string;
  /** 智谱 API key（用于 CogView）。 */
  apiKey?: string;
  /** 路由器 URL（用于 L2 生成 prompt）。 */
  routerUrl?: string;
}

/** 生成图描述的系统提示：让 L2 写一段适合 CogView 的中文 prompt。 */
const PROMPT_SYSTEM =
  "你是表情包设计师。用户给一个主题或情绪，你写一段中文图描述，用于 AI 画图生成 Q 版表情包。" +
  "要求：1) 主角是一只蓝色鲸鱼娘（蓝发、鲸鱼特征、可爱）；2) 白底、简单线条、Q 版、表情包风格；" +
  "3) 只输出图描述本身，不要解释、不要前缀、不要 markdown。";

const INDEX_FILE = "index.json";

/** 本地表情库。 */
export class EmojiLibrary {
  readonly dir: string;
  /** 用户预置图片目录（<dir>/preset）。 */
  readonly presetDir: string;
  private apiKey: string;
  private routerUrl: string;
  private index: Map<string, EmojiRecord>;

  constructor(options: EmojiLibraryOptions = {}) {
    this.dir = options.dir ?? process.env.DAFEIYU_QQ_EMOJI_DIR ?? join(process.cwd(), "data", "emojis");
    this.presetDir = join(this.dir, "preset");
    this.apiKey = options.apiKey ?? process.env.ZAI_CODING_CN_API_KEY ?? "";
    this.routerUrl = options.routerUrl ?? process.env.DAFEIYU_ROUTER_URL ?? "http://localhost:8787/v1";
    if (!existsSync(this.dir)) mkdirSync(this.dir, { recursive: true });
    if (!existsSync(this.presetDir)) mkdirSync(this.presetDir, { recursive: true });
    this.index = this.loadIndex();
    // 启动时扫描预置图片，注册到索引（同名关键词优先用预置图）。
    this.scanPresets();
  }

  /** 列出所有已生成的表情。 */
  list(): EmojiRecord[] {
    return Array.from(this.index.values());
  }

  /** 按关键词查找已生成的表情。 */
  get(keyword: string): EmojiRecord | undefined {
    return this.index.get(this.normalize(keyword));
  }

  /** 获取或生成一张表情。返回本地文件路径。 */
  async ensure(theme: string): Promise<string> {
    const key = this.normalize(theme);
    const existing = this.index.get(key);
    if (existing) return existing.filePath;

    // 再扫一次预置图（用户可能刚放进去）。
    const preset = this.findPreset(key);
    if (preset) {
      this.index.set(key, {
        keyword: key,
        theme,
        filePath: preset,
        preset: true,
        createdAt: Date.now(),
      });
      this.saveIndex();
      return preset;
    }

    const prompt = await this.generatePrompt(theme);
    const filePath = await this.generateImage(prompt, key);
    const record: EmojiRecord = {
      keyword: key,
      theme,
      prompt,
      filePath,
      createdAt: Date.now(),
    };
    this.index.set(key, record);
    this.saveIndex();
    return filePath;
  }

  /** 扫描预置图片目录，把文件名（去扩展名）作为关键词注册到索引。 */
  private scanPresets(): void {
    if (!existsSync(this.presetDir)) return;
    let added = 0;
    for (const file of readdirSync(this.presetDir)) {
      const ext = extname(file).toLowerCase();
      if (!PRESET_EXTS.has(ext)) continue;
      const name = file.slice(0, -ext.length);
      const key = this.normalize(name);
      if (!key) continue;
      if (this.index.has(key)) continue;
      this.index.set(key, {
        keyword: key,
        theme: name,
        filePath: join(this.presetDir, file),
        preset: true,
        createdAt: Date.now(),
      });
      added++;
    }
    if (added > 0) {
      this.saveIndex();
      console.log(`[emoji] 预置图片：注册 ${added} 张`);
    }
  }

  /** 按关键词在预置目录中查找匹配的图片（启动扫描后新增的也能找到）。 */
  private findPreset(key: string): string | null {
    if (!existsSync(this.presetDir)) return null;
    for (const file of readdirSync(this.presetDir)) {
      const ext = extname(file).toLowerCase();
      if (!PRESET_EXTS.has(ext)) continue;
      const name = file.slice(0, -ext.length);
      if (this.normalize(name) === key) return join(this.presetDir, file);
    }
    return null;
  }

  /** 用 L2 模型生成图描述 prompt。 */
  private async generatePrompt(theme: string): Promise<string> {
    const body = {
      model: "dafeiyu",
      messages: [
        { role: "system", content: PROMPT_SYSTEM },
        { role: "user", content: `主题：${theme}` },
      ],
      max_tokens: 200,
    };
    const resp = await fetch(`${this.routerUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!resp.ok) throw new Error(`router ${resp.status}: ${await resp.text()}`);
    const data = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const text = data.choices?.[0]?.message?.content?.trim() ?? "";
    if (!text) throw new Error("L2 未返回 prompt");
    return text;
  }

  /** 用 CogView-3-flash 生图并保存。 */
  private async generateImage(prompt: string, key: string): Promise<string> {
    if (!this.apiKey) throw new Error("ZAI_CODING_CN_API_KEY 未设置，无法生图");
    const body = {
      model: "cogview-3-flash",
      prompt,
      size: "1024x1024",
      n: 1,
    };
    const resp = await fetch("https://open.bigmodel.cn/api/paas/v4/images/generations", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(body),
    });
    if (!resp.ok) throw new Error(`cogview ${resp.status}: ${await resp.text()}`);
    const data = (await resp.json()) as { data?: Array<{ url?: string }> };
    const url = data.data?.[0]?.url;
    if (!url) throw new Error("cogview 未返回图片 URL");
    const imgResp = await fetch(url);
    if (!imgResp.ok) throw new Error(`下载图片 ${imgResp.status}`);
    const buf = Buffer.from(await imgResp.arrayBuffer());
    const filePath = join(this.dir, `${key}.png`);
    writeFileSync(filePath, buf);
    return filePath;
  }

  private normalize(s: string): string {
    return s.toLowerCase().replace(/\s+/g, "").replace(/[^\w\u4e00-\u9fa5]/g, "");
  }

  private loadIndex(): Map<string, EmojiRecord> {
    const p = join(this.dir, INDEX_FILE);
    if (!existsSync(p)) return new Map();
    try {
      const arr = JSON.parse(readFileSync(p, "utf-8")) as EmojiRecord[];
      return new Map(arr.map((r) => [r.keyword, r]));
    } catch {
      return new Map();
    }
  }

  private saveIndex(): void {
    const p = join(this.dir, INDEX_FILE);
    writeFileSync(p, JSON.stringify(Array.from(this.index.values()), null, 2), "utf-8");
  }
}
