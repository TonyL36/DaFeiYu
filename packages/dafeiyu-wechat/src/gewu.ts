/**
 * 格物班「读书践行心得」专属机制（抓取 → 归档 → 点评 → 引用回复）。
 * ============================================================================
 * - 数据落在 `data/wechat/gewu/`：archive.json（主数据）+ 心得/<姓名>.txt（可读文本）
 * - 点评走 router 的 OpenAI 兼容接口，人设是「熟读五经的儒家智者」，与「大肥鱼」无关。
 * - 回复默认关闭（replyEnabled=false）：只归档与点评，不往群里发。
 * - 本模块不依赖 wechatauto，纯 Node（fs + fetch），可单测。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface GewuEntry {
  id: string;
  name: string;
  region?: string;
  day?: string;
  date?: string;
  xinde: string;
  misplaced?: boolean;
  comment: string;
  commentedAt?: string | null;
  /** 点评真正发进群的时间；空 = 只在 archive 里有、群里没发过（查漏补发用）。 */
  sentAt?: string | null;
}

export interface GewuArchive {
  group: string;
  chatroom: string;
  total: number;
  commented: number;
  entries: GewuEntry[];
}

export interface GewuConfig {
  groupId: string;
  replyEnabled: boolean;
  commentEnabled: boolean;
  routerUrl: string;
  model: string;
  persona: string;
}

export interface GewuDetected {
  name: string;
  day: string;
  date: string;
  region: string;
  xinde: string;
  misplaced: boolean;
}

export interface GewuIngestInput {
  session: string;
  senderName?: string;
  text: string;
  /**
   * 是否给这条心得生成点评；默认 true。
   * 查漏回扫时：心得发出超过 10 分钟的只补录归档、不点评（用户 2026-12-09 定的规矩）。
   */
  comment?: boolean;
}

/** 查漏回扫里「还算新鲜、可以点评」的窗口：心得发出后 10 分钟。 */
export const GEWU_FRESH_WINDOW_MS = 10 * 60 * 1000;

export interface GewuIngestResult {
  handled: boolean;
  action: string;
  reply?: string;
  quote?: string;
  quoteNickname?: string;
  /** 归档条目 id（发送成功后回写 sentAt 用）。 */
  entryId?: string;
  /** 该条目是否已经真正发进过群。 */
  sent?: boolean;
}

const DEFAULT_PERSONA =
  "你是和大家一起修学的同学，不是老师，跟发言的人平级。说话用大白话，真诚、自然、点到即止。" +
  "点评别人的读书践行心得时，可以适当引用五经（《诗》《书》《礼》《易》《春秋》）的内容来印证，但别掉书袋。" +
  "不要自己加称呼（系统会统一加）。" +
  "点评要简短：30字左右，不超过50字。";

const HEADER_RE = /^致良知线上.*学习.*第\s*\d+\s*天/;

export function splitBlocks(content: string): string[] {
  const blocks: string[] = [];
  let cur: string[] = [];
  let started = false;
  for (const line of content.split("\n")) {
    if (HEADER_RE.test(line.trim())) {
      if (started && cur.length) blocks.push(cur.join("\n"));
      cur = [line];
      started = true;
    } else if (started) {
      cur.push(line);
    }
  }
  if (started && cur.length) blocks.push(cur.join("\n"));
  return blocks;
}

function fieldOf(block: string, key: string): string {
  const m = block.match(new RegExp(`${key}[:：][ \\t]*([^\\n]*)`));
  return m ? (m[1] ?? "").trim() : "";
}

function between(block: string, startKey: string, endKey: string): string {
  const idx = block.indexOf(startKey);
  if (idx < 0) return "";
  const nl = block.indexOf("\n", idx);
  if (nl < 0) return "";
  const start = nl + 1;
  const idxEnd = block.indexOf(endKey, idx);
  const end = idxEnd >= 0 ? idxEnd : block.length;
  return block.slice(start, end).trim();
}

function dayOf(block: string): string {
  const m = block.match(/第\s*(\d+)\s*天/);
  if (!m) return "";
  const n = m[1];
  const first = block.split("\n", 1)[0] ?? "";
  return first.includes("演练") ? `演练第${n}天` : `第${n}天`;
}

/** 从一条群消息正文里识别「功课 + 读书践行心得」；不是功课返回 null。 */
export function detectXinde(text: string): GewuDetected | null {
  const t = text ?? "";
  if (!t.includes("读书践行心得") && !t.includes("今日功课")) return null;
  for (const b of splitBlocks(t).length ? splitBlocks(t) : [t]) {
    const name = fieldOf(b, "姓名");
    if (!name) continue;
    const date = fieldOf(b, "时间");
    let xinde = between(b, "读书践行心得", "今日总得分");
    let misplaced = false;
    if (!xinde) {
      const alt = between(b, "【自省 利他 致良知】", "今日功课");
      if (alt) {
        xinde = alt;
        misplaced = true;
      }
    }
    if (!xinde) continue;
    return { name, day: dayOf(b), date, region: fieldOf(b, "地区"), xinde, misplaced };
  }
  return null;
}

export function entryId(name: string, date: string, xinde: string): string {
  return createHash("md5").update(`${name}|${date}|${xinde}`, "utf8").digest("hex").slice(0, 16);
}

/** 称呼对方：名字后两个字 + 「老师」（如「李小明」→「小明老师」；两字名「马琨」→「马琨老师」）。 */
function addressOf(name: string): string {
  const n = String(name ?? "").trim();
  return n ? `${n.slice(-2)}老师` : "老师";
}

/**
 * 统一加称呼（写死，不让模型自由发挥）：
 * 只去掉「和本人姓名相关」的错误称呼（开头 X 是姓名的后缀），再统一加上正确称呼；
 * 正文里提到的别人（如「吕老师」）不动。
 */
function withAddress(content: string, name: string): string {
  const addr = addressOf(name);
  const n = String(name ?? "").trim();
  let body = String(content ?? "").trim();
  const m = body.match(/^([\u4e00-\u9fa5A-Za-z]{1,6})老师[，,：:、\s]*/u);
  if (m && n && n.endsWith(m[1])) body = body.slice(m[0].length).trim();
  if (!body) return addr;
  return `${addr}，${body}`;
}

export interface GewuServiceOptions {
  rootDir: string;
  log?: (message: string) => void;
}

export class GewuService {
  private readonly rootDir: string;
  private readonly log: (message: string) => void;

  constructor(options: GewuServiceOptions) {
    this.rootDir = options.rootDir;
    this.log = options.log ?? ((m: string) => console.log(`[gewu] ${m}`));
  }

  archivePath(): string {
    return join(this.rootDir, "archive.json");
  }

  configPath(): string {
    return join(this.rootDir, "config.json");
  }

  statePath(): string {
    return join(this.rootDir, "state.json");
  }

  /** 查漏水位：上次查漏截止到哪（Unix 秒）。0 表示还没查过。 */
  loadState(): { lastCheckAt: number } {
    try {
      const raw = JSON.parse(readFileSync(this.statePath(), "utf-8")) as { lastCheckAt?: number };
      const n = Number(raw.lastCheckAt ?? 0);
      return { lastCheckAt: Number.isFinite(n) && n > 0 ? n : 0 };
    } catch {
      return { lastCheckAt: 0 };
    }
  }

  saveState(state: { lastCheckAt: number }): void {
    mkdirSync(this.rootDir, { recursive: true });
    writeFileSync(this.statePath(), JSON.stringify(state, null, 2), "utf-8");
  }

  loadConfig(): GewuConfig {
    const defaults: GewuConfig = {
      groupId: "",
      replyEnabled: false,
      commentEnabled: true,
      routerUrl: "http://127.0.0.1:8787/v1",
      model: "qwen4-max",
      persona: DEFAULT_PERSONA,
    };
    try {
      const raw = JSON.parse(readFileSync(this.configPath(), "utf-8")) as Partial<GewuConfig>;
      return { ...defaults, ...raw };
    } catch {
      return defaults;
    }
  }

  saveConfig(config: GewuConfig): void {
    mkdirSync(this.rootDir, { recursive: true });
    writeFileSync(this.configPath(), JSON.stringify(config, null, 2), "utf-8");
  }

  loadArchive(): GewuArchive {
    const fallback: GewuArchive = { group: "🏮21 组 73-3格物班", chatroom: "", total: 0, commented: 0, entries: [] };
    try {
      const raw = JSON.parse(readFileSync(this.archivePath(), "utf-8")) as GewuArchive;
      if (!Array.isArray(raw.entries)) return fallback;
      return raw;
    } catch {
      return fallback;
    }
  }

  saveArchive(archive: GewuArchive): void {
    mkdirSync(this.rootDir, { recursive: true });
    writeFileSync(this.archivePath(), JSON.stringify(archive, null, 2), "utf-8");
    this.rewriteFiles(archive);
  }

  /** 重新生成 心得/<姓名>.txt（含点评）。 */
  rewriteFiles(archive: GewuArchive): void {
    const dir = join(this.rootDir, "心得");
    mkdirSync(dir, { recursive: true });
    const groups = new Map<string, GewuEntry[]>();
    for (const e of archive.entries) {
      const list = groups.get(e.name) ?? [];
      list.push(e);
      groups.set(e.name, list);
    }
    for (const [name, items] of groups) {
      const lines: string[] = [`姓名：${name}`];
      if (items[0]?.region) lines.push(`地区：${items[0].region}`);
      lines.push("");
      for (const r of items) {
        let head = r.day || "某天";
        if (r.date) head += `（${r.date}）`;
        lines.push("─".repeat(32), head, "─".repeat(32));
        if (r.misplaced) lines.push("〔注：该心得原文写在「今日功课」栏之前〕");
        lines.push((r.xinde ?? "").trim());
        if ((r.comment ?? "").trim()) {
          lines.push("", "【先生点评】", r.comment.trim());
        }
        lines.push("");
      }
      writeFileSync(join(dir, `${name}.txt`), `\ufeff${lines.join("\n")}`, "utf-8");
    }
    const idx = [
      `「${archive.group}」读书践行心得（按姓名分类，含先生点评）`,
      "",
      `共 ${groups.size} 人，${archive.entries.length} 条心得（已点评 ${archive.commented} 条）`,
      "",
    ];
    for (const [name, items] of groups) {
      const days = items.map((r) => r.day).filter(Boolean).join("、");
      idx.push(`${name.padEnd(10)} ${String(items.length).padStart(2)} 条  ${days}`);
    }
    writeFileSync(join(dir, "_目录.txt"), `\ufeff${idx.join("\n")}`, "utf-8");
  }

  /** 调 router 生成点评（失败自动重试 3 次，避免一次 502/超时就让这条心得没点评）。 */
  async comment(name: string, xinde: string, config: GewuConfig): Promise<string> {
    const user = `这篇心得如下：\n${xinde}\n\n请点评，30字左右，不超过50字，不要自己加称呼。`;
    const body = JSON.stringify({
      model: config.model,
      stream: false,
      messages: [
        { role: "system", content: config.persona },
        { role: "user", content: user },
      ],
    });
    let lastError: Error | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 60_000);
      try {
        const resp = await fetch(`${config.routerUrl.replace(/\/+$/, "")}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
          signal: controller.signal,
        });
        if (!resp.ok) throw new Error(`router HTTP ${resp.status}`);
        const data = (await resp.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        const content = (data.choices?.[0]?.message?.content ?? "").trim();
        if (!content) throw new Error("router 返回空点评");
        return withAddress(content, name);
      } catch (err) {
        lastError = err as Error;
        if (attempt < 2) await new Promise((r) => setTimeout(r, 2_000 * (attempt + 1)));
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastError ?? new Error("点评失败");
  }

  /** 格物班里被 @ 或引用时的简短回应：同样用「国学先生」人设，不走大肥鱼 Agent。 */
  async replyToMention(text: string, senderName: string): Promise<string | null> {
    const config = this.loadConfig();
    const user = `${addressOf(senderName)}在群里对你说：\n${text}\n\n请用大白话简短回应，一两句即可。`;
    const body = JSON.stringify({
      model: config.model,
      stream: false,
      messages: [
        { role: "system", content: config.persona },
        { role: "user", content: user },
      ],
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120_000);
    try {
      const resp = await fetch(`${config.routerUrl.replace(/\/+$/, "")}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        signal: controller.signal,
      });
      if (!resp.ok) throw new Error(`router HTTP ${resp.status}`);
      const data = (await resp.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = (data.choices?.[0]?.message?.content ?? "").trim();
      return content || null;
    } catch (err) {
      this.log(`回应 @/引用失败：${(err as Error).message}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 处理一条群消息：命中格物群 + 识别为心得时才接管。
   * 归档去重按 (name|date|xinde) 的 md5 判断，同一心得重复转发不重复归档。
   */
  async ingest(input: GewuIngestInput): Promise<GewuIngestResult> {
    const config = this.loadConfig();
    if (input.session !== config.groupId) return { handled: false, action: "not-gewu-group" };
    const det = detectXinde(input.text);
    if (!det) return { handled: false, action: "not-xinde" };

    const archive = this.loadArchive();
    const id = entryId(det.name, det.date, det.xinde);
    let entry = archive.entries.find((e) => e.id === id);
    const isNew = !entry;
    if (!entry) {
      entry = {
        id,
        name: det.name,
        region: det.region,
        day: det.day,
        date: det.date,
        xinde: det.xinde,
        misplaced: det.misplaced,
        comment: "",
        commentedAt: null,
        sentAt: null,
      };
      archive.entries.push(entry);
    }

    if (config.commentEnabled && input.comment !== false && !(entry.comment ?? "").trim()) {
      try {
        entry.comment = await this.comment(det.name, det.xinde, config);
        entry.commentedAt = new Date().toISOString();
        this.log(`已点评 ${det.name} ${det.day ?? ""} ${det.date ?? ""}`);
      } catch (err) {
        this.log(`点评失败 ${det.name}：${(err as Error).message}`);
      }
    }

    archive.total = archive.entries.length;
    archive.commented = archive.entries.filter((e) => (e.comment ?? "").trim()).length;
    this.saveArchive(archive);

    if (config.replyEnabled && (entry.comment ?? "").trim()) {
      return {
        handled: true,
        action: isNew ? "gewu-replied" : "gewu-duplicate-replied",
        entryId: id,
        sent: Boolean(entry.sentAt),
        reply: entry.comment,
        // 引用片段先用「姓名」；OCR 认不出时退「姓名：xx」，再不中按「作者昵称（气泡头）」。
        quote: det.name,
        quoteNickname: input.senderName,
      };
    }
    return { handled: true, action: isNew ? "gewu-archived" : "gewu-duplicate", entryId: id, sent: Boolean(entry.sentAt) };
  }

  /** 是否格物班群（@/引用打分只对这个群生效）。 */
  isGewuGroup(groupId: string): boolean {
    return this.loadConfig().groupId === groupId;
  }

  /** 标记某条点评已经真正发进群。 */
  markSent(entryId: string | undefined): void {
    if (!entryId) return;
    const archive = this.loadArchive();
    const entry = archive.entries.find((e) => e.id === entryId);
    if (!entry) return;
    entry.sentAt = new Date().toISOString();
    this.saveArchive(archive);
  }

  /** 某天「有点评但还没发进群」的条目（查漏补发用）。 */
  unsent(date: string): GewuEntry[] {
    return this.loadArchive().entries.filter(
      (e) => e.date === date && (e.comment ?? "").trim().length > 0 && !e.sentAt,
    );
  }

  /** 当前配置的格物班群号（查漏回扫用）。 */
  groupId(): string {
    return this.loadConfig().groupId;
  }
}

export { DEFAULT_PERSONA };
