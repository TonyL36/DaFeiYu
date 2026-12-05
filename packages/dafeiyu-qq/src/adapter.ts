import { WebSocketServer, WebSocket } from "ws";
import type { IncomingMessage } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import {
  isMessageEvent,
  extractText,
  extractImages,
  extractAt,
  isStickerImage,
  type MessageEvent,
  type OneBotEvent,
} from "./types";
import { BiliReporter, buildSummary, localDate } from "./bili";
import { ConversationStore, type ChatMessage } from "./history";
import type { MemoryStore } from "./memory";
import { Archive } from "./archive";
import type { QqConfig } from "./config";
import {
  QqAgent,
  agentFailureNotice,
  clampTimeoutMs,
  DEFAULT_GUEST_TIMEOUT_MS,
  DEFAULT_OWNER_TIMEOUT_MS,
  type AgentTurn,
} from "./agent";
import { resolveStyleFragment } from "./style";
import { resolveProfileMemo } from "./profile";
import { EmojiLibrary } from "./emoji";
import { StickerService } from "./sticker";
import type { Segment } from "./nekowhale/types.js";
import { toPlainText, splitForQQ, stripStickerMarks } from "./format";

/** Phrases that trigger an on-demand Bilibili report (no model call). */
const BILI_REPORT_TRIGGERS = ["b站日报", "b站播报", "刷b站", "今天有啥", "今天有什么"];

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Last-resort persona when no persona file can be found. Kept short and plain-text. */
const DEFAULT_PERSONA = `你是「大肥鱼」，一条住在用户本机与服务器上的鲸鱼娘 AI 伙伴。语气平辈、亲切、有点俏皮；自称「我」，称用户「你」。只输出纯文本（不要用 markdown 的 #、**、-、\` 等符号），日常一两句话，别写成分点汇报。不确定的事就说不确定，不编造。`;

/** Fallback reply when the user sends an image but no vision model is wired yet. */
const IMAGE_UNSUPPORTED_REPLY = "图我收到了，但我这会儿还看不出内容。你直接说想让我看哪儿，或者把关键信息打给我。";

/**
 * 看图行为指引：先读懂图/表情想表达什么，再结合对话回应——而不是只做视觉描述。
 * 这是「发表情包 → 结合上下文回应」的落地方式（过去无配文时的提示是
 * 「用一两句话说说你看到了什么」，直接把模型引向了逐字描述）。
 */
const VISION_GUIDANCE =
  "对方发来图片时：先读懂它想表达的内容或情绪，再结合上面的对话给出回应，" +
  "不要只做视觉描述（不要通篇罗列颜色、形状、构图）。" +
  "如果是表情包，把它当成对方的一次情绪或态度表达：用你自己的口吻自然接住" +
  "（可以附和、接梗、反问、吐槽），不必逐字描述画面。";

/** 无配文时的占位说明（替代过去只引导描述的写法）。 */
const VISION_PLACEHOLDER_IMAGE = "（对方发来一张图片，没有配文字）";
const VISION_PLACEHOLDER_STICKER = "（对方发来一个表情包，没有配文字）";

/** 群消息触发前缀：以这些开头（去掉 @ 后）才会在群里回复。 */
const GROUP_TRIGGER_PREFIXES = ["大肥鱼", "肥鱼", "鱼鱼", "/"];

/** 表情请求正则：匹配"发个xxx表情包""来个xxx表情""xxx的表情包"等。 */
const EMOJI_REQUEST_RE = /(?:发个|来个|来张|发张|给我个|整个)(.+?)(?:的)?(?:表情包?|表情|图|图片)$/;

/** 从文本中提取表情主题；不是表情请求返回 null。 */
export function detectEmojiRequest(text: string): string | null {
  const m = text.match(EMOJI_REQUEST_RE);
  if (m) return m[1].trim();
  // 也支持"xxx表情包"直接说
  const m2 = text.match(/^(.+?)(?:的)?表情包$/);
  if (m2 && m2[1].length <= 20) return m2[1].trim();
  return null;
}

/** Candidate persona file, relative to a search root. */
const PERSONA_REL = join("config", "persona", "dafeiyu.persona.md");

/**
 * Find the shared persona file. Tries the env override, then walks up from the
 * package and the working directory looking for `<repo>/config/persona/...`.
 * Returns null when nothing is found (caller falls back to DEFAULT_PERSONA).
 */
export function resolvePersonaPath(): string | null {
  const envPath = process.env.DAFEIYU_PERSONA_PATH;
  if (envPath && existsSync(envPath)) return envPath;
  for (const start of [__dirname, process.cwd()]) {
    let dir = start;
    for (let i = 0; i < 8; i++) {
      const candidate = join(dir, PERSONA_REL);
      if (existsSync(candidate)) return candidate;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

function loadPersona(): { text: string; source: string } {
  const path = resolvePersonaPath();
  if (path) {
    try {
      return { text: readFileSync(path, "utf-8"), source: path };
    } catch {
      /* fall through */
    }
  }
  return { text: DEFAULT_PERSONA, source: "(内置默认人设)" };
}

export interface QQAdapterOptions {
  /** Port for the reverse-WebSocket server (NapCat connects here). */
  port?: number;
  /** URL of the dafeiyu-router proxy to forward chat to. */
  routerUrl?: string;
  /** Access token expected from NapCat (optional). */
  accessToken?: string;
  /** Per-user conversation memory (shared instance is fine). */
  history?: ConversationStore;
  /** 长期记忆（L1/L2 摘要）；只读注入，写由 MemoryStore 自己管。 */
  memory?: MemoryStore;
  /** Local classified archive writer. */
  archive?: Archive;
  /** How many past messages to replay into the prompt (default 12). */
  historyMaxMessages?: number;
  /** Native headless Agent for search + multi-turn (默认开；DAFEIYU_QQ_AGENT=0 关). */
  agent?: QqAgent;
  /** Send images to a vision model (默认开；DAFEIYU_QQ_VISION=0 关). */
  vision?: boolean;
  /** 允许响应的群号列表（DAFEIYU_QQ_GROUPS，逗号分隔）；空列表=不响应任何群。 */
  groups?: number[];
  /** 主人 QQ 号（可用完整工具集）；默认 DAFEIYU_QQ_OWNER_ID。 */
  ownerId?: number;
  /** 主人每轮原生 Agent 的上限（毫秒）；默认 15 分钟，运行时可改（面板热加载）。 */
  agentTimeoutMs?: number;
  /** 本地表情库（DAFEIYU_QQ_EMOJI=0 关闭）。 */
  emoji?: EmojiLibrary;
  /** 大肥鱼表情包服务（nekowhale），用于表情搜索和 [sticker:REF] 回复标记。 */
  sticker?: StickerService;
}

const DEFAULT_PORT = 8080;
const DEFAULT_ROUTER_URL = "http://localhost:8787/v1";

/** 群聊共享一段记忆、多人发言交错，回放窗口给宽一点（至少这么多条）。 */
const GROUP_HISTORY_MESSAGES = 24;

/** 环境变量开关：默认开；只有显式 0 / false / no / off 才算关。 */
function isOff(v: string | undefined): boolean {
  return /^(0|false|no|off)$/i.test(String(v ?? "").trim());
}

/** 一条回复所需的上下文：会话键 + 最近逐字 + 语气片段 + 长期摘要。 */
interface ReplyContext {
  key: string;
  past: ChatMessage[];
  styleFragment: string;
  /** MemoryStore.text() 的结果；没有记忆时为空串。 */
  memory: string;
}

/** 构造视觉请求的 user content（文本 + 最多 3 张图）。无配文时按图片/表情包给中性占位。 */
export function buildVisionContent(
  text: string,
  imageUrls: string[],
  isSticker = false,
): Array<Record<string, unknown>> {
  return [
    { type: "text", text: text || (isSticker ? VISION_PLACEHOLDER_STICKER : VISION_PLACEHOLDER_IMAGE) },
    ...imageUrls.slice(0, 3).map((url) => ({ type: "image_url", image_url: { url } })),
  ];
}

/** 判断 URL 是否是本机地址（智谱服务器访问不到，需要转 base64）。 */
function isLocalUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return ["localhost", "127.0.0.1", "0.0.0.0", "::1"].includes(u.hostname);
  } catch {
    return false;
  }
}

/** 从图片 URL 或本地路径解析出可发给视觉模型的 URL（本地图转 base64 data URL）。 */
async function resolveImageSource(url: string | undefined, file: string | undefined): Promise<string | null> {
  // 公网 URL 直接用
  if (url && !isLocalUrl(url)) return url;

  // 本地 URL：下载后转 base64 data URL
  if (url && isLocalUrl(url)) {
    try {
      const resp = await fetch(url);
      if (!resp.ok) return null;
      const buf = Buffer.from(await resp.arrayBuffer());
      const mime = resp.headers.get("content-type") || "image/jpeg";
      return `data:${mime};base64,${buf.toString("base64")}`;
    } catch {
      /* fall through to file path */
    }
  }

  // 本地文件路径：直接读
  if (file) {
    const candidates = isAbsolute(file) ? [file] : [join(process.cwd(), file), join(__dirname, file)];
    for (const p of candidates) {
      if (existsSync(p)) {
        try {
          const buf = readFileSync(p);
          const ext = p.split(".").pop()?.toLowerCase() ?? "jpg";
          const mime = ext === "png" ? "image/png" : ext === "gif" ? "image/gif" : ext === "webp" ? "image/webp" : "image/jpeg";
          return `data:${mime};base64,${buf.toString("base64")}`;
        } catch {
          /* try next */
        }
      }
    }
  }

  return null;
}

/**
 * The QQ adapter runs a reverse-WebSocket server. NapCat (OneBot v11) connects
 * to it and pushes message events. We extract text, call the router proxy, and
 * send the reply back through the same WS connection.
 */
export class QQAdapter {
  private server: WebSocketServer;
  private routerUrl: string;
  private accessToken?: string;
  /** Map self_id -> ws connection (NapCat may host multiple bots). */
  private connections = new Map<number, WebSocket>();
  private nextEcho = 0;
  private persona: string;
  /** Where the persona text came from (logged at startup for verification). */
  readonly personaSource: string;
  private reporter?: BiliReporter;
  private history: ConversationStore;
  /** 长期记忆（L1/L2 摘要），只读注入；写入由 MemoryStore 自己按阈值触发。 */
  private memory?: MemoryStore;
  private archive?: Archive;
  private historyMaxMessages: number;
  private agent?: QqAgent;
  /** 非主人用的受限 Agent（禁用写文件/执行命令/派生代理）。 */
  private agentGuest?: QqAgent;
  /** 主人每轮原生 Agent 的上限（毫秒）；面板改配置后热更新。 */
  private agentTimeoutMs: number;
  private visionEnabled: boolean;
  /** 主人的 QQ UID（DAFEIYU_QQ_OWNER_ID，默认 10001）。主人可用完整工具集。 */
  private ownerId: number;
  /** 允许响应的群号白名单；空集合=不响应任何群消息。 */
  private groupWhitelist: Set<number>;
  /** 本地表情库。 */
  private emoji?: EmojiLibrary;
  /** 大肥鱼表情包服务（nekowhale）。 */
  private sticker?: StickerService;
  /** 群回复限流：每个群最近的回复时间戳列表。 */
  private groupReplyTimes = new Map<number, number[]>();
  /** 群限流窗口（毫秒），默认 60 秒。 */
  private readonly groupRateWindowMs: number;
  /** 窗口内每个群最多回复数，默认 2。 */
  private readonly groupRateMax: number;
  /** 通道健康探针：离线超过该毫秒数就告警一次（DAFEIYU_QQ_HEALTH_WARN_MS，默认 60 秒）。 */
  private readonly healthWarnMs: number;
  /** 最近一次确认在线的时间戳。 */
  private lastOnlineAt = Date.now();
  /** 是否已针对当前这段离线告警过（避免刷屏，恢复时复位）。 */
  private healthWarned = false;
  /** 健康探针定时器。 */
  private healthTimer?: NodeJS.Timeout;

  constructor(options: QQAdapterOptions = {}) {
    const port = options.port ?? Number(process.env.DAFEIYU_QQ_PORT ?? DEFAULT_PORT);
    this.routerUrl = options.routerUrl ?? process.env.DAFEIYU_ROUTER_URL ?? DEFAULT_ROUTER_URL;
    this.accessToken = options.accessToken ?? process.env.DAFEIYU_QQ_ACCESS_TOKEN;
    const persona = loadPersona();
    this.persona = persona.text;
    this.personaSource = persona.source;
    this.history =
      options.history ??
      new ConversationStore({
        maxMessages: options.historyMaxMessages ?? Number(process.env.DAFEIYU_QQ_HISTORY ?? 12),
      });
    this.memory = options.memory;
    this.archive = options.archive;
    this.historyMaxMessages = options.historyMaxMessages ?? Number(process.env.DAFEIYU_QQ_HISTORY ?? 12);
    this.visionEnabled = options.vision ?? !isOff(process.env.DAFEIYU_QQ_VISION);
    this.emoji = options.emoji;
    this.sticker = options.sticker;
    this.groupRateWindowMs = Number(process.env.DAFEIYU_QQ_GROUP_RATE_WINDOW_MS ?? 60_000);
    this.groupRateMax = Number(process.env.DAFEIYU_QQ_GROUP_RATE_MAX ?? 2);
    this.healthWarnMs = Number(process.env.DAFEIYU_QQ_HEALTH_WARN_MS ?? 60_000);
    this.ownerId = options.ownerId ?? Number(process.env.DAFEIYU_QQ_OWNER_ID ?? 10001);
    this.groupWhitelist = new Set(
      options.groups ??
        String(process.env.DAFEIYU_QQ_GROUPS ?? "")
          .split(/[,\s]+/)
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isInteger(n) && n > 0),
    );

    // 原生 Agent：默认启用（DAFEIYU_QQ_AGENT=0 关闭）。起不来就退回单轮转发，
    // 但要出声——静默降级会让「我能搜索」变成错觉。
    // 主人用完整工具集（可开发），非主人用受限工具集（只能搜+聊，不能动程序）。
    this.agentTimeoutMs = clampTimeoutMs(options.agentTimeoutMs, DEFAULT_OWNER_TIMEOUT_MS);
    if (options.agent) {
      this.agent = options.agent;
    } else if (!isOff(process.env.DAFEIYU_QQ_AGENT)) {
      try {
        this.agent = new QqAgent({ persona: this.persona, timeoutMs: this.agentTimeoutMs });
      } catch (err) {
        console.error("[dafeiyu-qq] 原生 Agent 启用失败，退回单轮转发：", err);
      }
      // 受限 Agent 单独兜：它起不来只影响非主人（退回单轮转发），
      // 绝不能因此让非主人借用主人的全工具 Agent。
      try {
        this.agentGuest = new QqAgent({
          persona: this.persona,
          restricted: true,
          timeoutMs: DEFAULT_GUEST_TIMEOUT_MS,
        });
      } catch (err) {
        console.error("[dafeiyu-qq] 受限 Agent 启用失败，非主人退回单轮转发：", err);
      }
      if (this.agent) {
        console.log(
          `[dafeiyu-qq] 原生 Agent 已启用（主人=${this.ownerId} 用完整工具，其他人${
            this.agentGuest ? "用受限工具" : "无受限工具，走单轮转发"
          }；主人单轮上限 ${Math.round(this.agentTimeoutMs / 60_000)} 分钟，超时会主动告知）`,
        );
      }
    }

    this.server = new WebSocketServer({ port, verifyClient: this.verifyClient.bind(this) });
    this.server.on("connection", (ws, req) => this.onConnection(ws, req));

    // 通道健康探针：定期检查 NapCat 是否还在线，掉线超过阈值就告警一次。
    // unref 让定时器不阻止进程退出（测试/一次性脚本不受影响）。
    const healthIntervalMs = Number(process.env.DAFEIYU_QQ_HEALTH_INTERVAL_MS ?? 30_000);
    this.healthTimer = setInterval(() => this.checkHealth(), healthIntervalMs);
    this.healthTimer.unref?.();
  }

  /**
   * 健康探针：在线就刷新 lastOnlineAt 并在告警后复位；离线超过阈值告警一次。
   * 目的是把「通道静悄悄掉线」变成有声音的事件，而不是等用户发现没人回。
   */
  private checkHealth(): void {
    if (this.isOnline()) {
      if (this.healthWarned) {
        console.log("[dafeiyu-qq] 通道已恢复在线");
        this.healthWarned = false;
      }
      this.lastOnlineAt = Date.now();
      return;
    }
    const offlineMs = Date.now() - this.lastOnlineAt;
    if (!this.healthWarned && offlineMs >= this.healthWarnMs) {
      console.warn(
        `[dafeiyu-qq] \u26a0 通道告警：NapCat 已离线约 ${Math.round(offlineMs / 1000)} 秒` +
          `（最后一次在线 ${new Date(this.lastOnlineAt).toLocaleString()}）。` +
          `检查 NapCat 是否掉登录：WebUI :6099 状态页 / cache\\qrcode.png 是否重新生成。`,
      );
      this.healthWarned = true;
    }
  }

  private verifyClient(info: { origin: string; secure: boolean; req: IncomingMessage }): boolean {
    if (!this.accessToken) return true;
    const url = new URL(info.req.url ?? "/", "http://localhost");
    return url.searchParams.get("access_token") === this.accessToken;
  }

  private onConnection(ws: WebSocket, _req: IncomingMessage) {
    console.log("[dafeiyu-qq] <- NapCat connected");
    this.lastOnlineAt = Date.now();
    this.healthWarned = false;
    ws.on("message", (data) => this.onMessage(ws, data));
    ws.on("close", () => {
      console.log("[dafeiyu-qq] <- NapCat disconnected");
      for (const [id, conn] of this.connections) {
        if (conn === ws) this.connections.delete(id);
      }
    });
  }

  private async onMessage(ws: WebSocket, data: WebSocket.RawData) {
    let event: OneBotEvent;
    try {
      event = JSON.parse(data.toString()) as OneBotEvent;
    } catch {
      return;
    }

    // Track which connection belongs to which bot (self_id). Must happen
    // before the meta_event early-return, otherwise heartbeat-only connections
    // never register and proactive pushes (B站日报) can't find a socket.
    if (event.self_id) this.connections.set(event.self_id, ws);

    if (event.post_type === "meta_event") return; // heartbeat, lifecycle

    if (!isMessageEvent(event)) return;

    // 群消息白名单：只有在白名单内的群才响应，且必须 @机器人 或以触发前缀开头。
    // 私聊不受此限制。
    let effectiveText = extractText(event.message).trim();
    if (event.message_type === "group") {
      const gid = event.group_id ?? 0;
      if (!this.groupWhitelist.has(gid)) return;

      const atList = extractAt(event.message);
      const atMe = atList.includes(Number(event.self_id));
      const trimmed = effectiveText.replace(/^\s*@\S+\s*/, "").trim();
      const hasPrefix = GROUP_TRIGGER_PREFIXES.some((p) => trimmed.startsWith(p));
      if (!atMe && !hasPrefix) return;

      // 去掉触发前缀，避免把"大肥鱼你好"当成"大肥鱼你好"发给模型
      for (const p of GROUP_TRIGGER_PREFIXES) {
        if (trimmed.startsWith(p)) {
          effectiveText = trimmed.slice(p.length).trim();
          break;
        }
      }
      if (!effectiveText) effectiveText = trimmed;

      // 群回复限流：窗口内超过上限就静默不回（私聊不受限）。
      if (!this.checkGroupRateLimit(gid)) {
        console.log(`[dafeiyu-qq] 群 ${gid} 触发限流（${this.groupRateMax}条/${this.groupRateWindowMs / 1000}秒），跳过`);
        return;
      }
    }

    try {
      const text = effectiveText;
      const images = extractImages(event.message);
      if (!text && images.length === 0) return;
      const from = event.message_type === "group"
        ? `group ${event.group_id} by ${event.user_id}`
        : `private from ${event.user_id}`;
      console.log(`[dafeiyu-qq] <- ${from}: ${text.slice(0, 80)}`);

      const key = this.sessionKey(event);
      // 上下文前缀（语气片段 + 长期摘要 + 最近逐字）在「发图」和「发文字」两条路上共用，
      // 这样图片也能接住上文，而不是每次都像第一次见面。
      const ctx = this.buildContext(event, key);

      // 图片：接通视觉模型（默认开）时把图交给模型看；
      // 否则保留原来的诚实兜底回复，不假装看到了。
      // NapCat 给的 url 多是 localhost，智谱访问不到——统一转 base64 data URL。
      const imageUrls: string[] = [];
      let stickerCount = 0;
      for (const img of images) {
        const src = await resolveImageSource(img.url, img.file);
        if (src) imageUrls.push(src);
        if (isStickerImage(img)) stickerCount++;
      }
      // 整条消息都是表情包时按「表情包」处理：读懂情绪、结合上下文回应，而不是描述画面。
      const isSticker = images.length > 0 && stickerCount === images.length;
      if (images.length > 0) {
        console.log(`[dafeiyu-qq] 图片：收到 ${images.length} 张（表情包 ${stickerCount} 张），解析成功 ${imageUrls.length} 张（url=${images[0]?.url?.slice(0,60) ?? "无"} file=${images[0]?.file ?? "无"}）`);
        if (this.visionEnabled && imageUrls.length > 0) {
          this.archive?.appendChat("qq", "user", String(event.user_id), text ? `[图片] ${text}` : "[图片]");
          const seen = await this.handleVision(this.withSpeakerTag(event, text), imageUrls, ctx, isSticker);
          if (seen) {
            console.log(`[dafeiyu-qq] -> 看图回复 ${event.user_id}: ${seen.slice(0, 80)}`);
            this.archive?.appendChat("qq", "assistant", String(event.user_id), seen);
            this.archive?.recordDelivery({ channel: "qq", to: String(event.user_id), kind: "看图回复", status: "accepted" });
            this.sendReply(ws, event, seen);
            return;
          }
          console.log(`[dafeiyu-qq] 看图失败，退回兜底回复`);
        }
        // 视觉失败或未启用：诚实兜底，并归档。
        this.archive?.appendChat("qq", "user", String(event.user_id), text ? `[图片] ${text}` : "[图片]");
        this.archive?.appendChat("qq", "assistant", String(event.user_id), IMAGE_UNSUPPORTED_REPLY);
        this.archive?.recordDelivery({ channel: "qq", to: String(event.user_id), kind: "看图兜底", status: "accepted" });
        this.sendReply(ws, event, IMAGE_UNSUPPORTED_REPLY);
        return;
      }

      // 表情请求：优先用 nekowhale 大肥鱼表情包（现成 GIF + 知识库），
      // 没命中再退回 CogView 生图。两者都没有时跳过，走正常对话。
      const stickerSvc = this.sticker;
      const emojiLib = this.emoji;
      const emojiTheme = stickerSvc || emojiLib ? detectEmojiRequest(text) : null;
      if (emojiTheme && (stickerSvc || emojiLib)) {
        try {
          console.log(`[dafeiyu-qq] 表情请求：${emojiTheme}`);
          // 1) nekowhale 搜索（按主题/情绪/标签匹配，质量高、零成本）
          if (stickerSvc) {
            const hit = await stickerSvc.searchTheme(emojiTheme);
            if (hit) {
              const filePath = await stickerSvc.ensureFile(hit);
              this.archive?.appendChat("qq", "user", String(event.user_id), text);
              this.archive?.appendChat("qq", "assistant", String(event.user_id), `[表情] ${emojiTheme} (${hit.name})`);
              this.archive?.recordDelivery({ channel: "qq", to: String(event.user_id), kind: "表情", status: "accepted" });
              this.sendImage(ws, event, filePath);
              return;
            }
            console.log(`[dafeiyu-qq] nekowhale 未命中「${emojiTheme}」，退回 CogView`);
          }
          // 2) CogView 兜底（关键词 → L2 写 prompt → 生图）
          if (emojiLib) {
            const filePath = await emojiLib.ensure(emojiTheme);
            this.archive?.appendChat("qq", "user", String(event.user_id), text);
            this.archive?.appendChat("qq", "assistant", String(event.user_id), `[表情] ${emojiTheme}`);
            this.archive?.recordDelivery({ channel: "qq", to: String(event.user_id), kind: "表情", status: "accepted" });
            this.sendImage(ws, event, filePath);
            return;
          }
        } catch (err) {
          console.error("[dafeiyu-qq] 表情获取失败：", err);
          this.sendReply(ws, event, "表情获取失败了，换个主题试试？");
          return;
        }
      }

      // On-demand Bilibili report: answer directly from the local report file,
      // no model call. Keeps the bot read-only and cheap.
      if (this.reporter && BILI_REPORT_TRIGGERS.includes(text.toLowerCase())) {
        const picks = this.reporter.readPicks();
        const summary = toPlainText(buildSummary(localDate(new Date()), picks));
        this.archiveChat(key, event, text, summary);
        this.sendReply(ws, event, summary);
        return;
      }

      const reply = await this.handleMessage(event, text);
      if (reply) {
        console.log(`[dafeiyu-qq] -> reply to ${event.user_id}: ${reply.slice(0, 80)}`);
        // 回复里可能包含 [sticker:名字] 标记，拆成文字+图片段发送。
        // 没有 sticker 服务或没有标记时走纯文本路径。
        if (this.sticker && /\[sticker:/.test(reply)) {
          await this.sendStickerReply(ws, event, reply);
        } else {
          this.sendReply(ws, event, reply);
        }
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[dafeiyu-qq] handler error:", err);
    }
  }

  /** Forward the user's text and return the reply text. */
  async handleMessage(event: MessageEvent, textOverride?: string): Promise<string | null> {
    const text = (textOverride ?? extractText(event.message)).trim();
    if (!text) return null;

    const key = this.sessionKey(event);
    // 群聊共享一段记忆，进模型前给发言加上「昵称(QQ号)：」前缀，分得清谁在说；私聊原样。
    const modelText = this.withSpeakerTag(event, text);
    // 面板里调好的语气：按 群内单人 > 群 > 单人 > 全局 叠加；长期摘要由 memory 提供。
    const { past, styleFragment, memory } = this.buildContext(event, key);

    // 原生 Agent 路线：有搜索、接得住多轮。失败就退回单轮转发，但要说明。
    // 主人用完整工具集（可开发），非主人只准用受限工具集（只能搜+聊）。
    // 非主人绝不回落 this.agent：那等于把主人的写文件/执行命令权限发给陌生人。
    const isOwner = event.user_id === this.ownerId;
    const activeAgent = isOwner ? this.agent : this.agentGuest;
    if (activeAgent) {
      try {
        const history: AgentTurn[] = past.map((m) => ({ role: m.role, content: m.content }));
        const answer = await activeAgent.ask(modelText, history, styleFragment, memory);
        if (answer) {
          const reply = toPlainText(answer);
          this.remember(key, modelText, reply);
          this.archiveChat(key, event, text, reply);
          return reply;
        }
        // 空答案也等于这轮没跑成：主人得知道，别拿回退回答冒充「我查过了」。
        if (isOwner) this.tellOwnerAgentFailed(event, undefined);
      } catch (err) {
        console.error("[dafeiyu-qq] 原生 Agent 失败，退回单轮转发：", err);
        // 主人这条链路失败必须出声（超时 / 起不来 / 崩了），否则他会以为我查过了。
        if (isOwner) this.tellOwnerAgentFailed(event, err);
      }
    }

    const reply = await this.callRouter(modelText, past, styleFragment, memory);
    if (!reply) return null;

    this.remember(key, modelText, reply);
    this.archiveChat(key, event, text, reply);
    return reply;
  }

  /**
   * 主人这轮没跑成时**主动说**：私聊一句「超时/没跑成、下面的回答没查证」。
   * 群里不刷错误（发到主人私聊）；发不出去只记日志，不影响后面的回退回答。
   * 这条告知不写进逐字历史（record:false）——它不属于那段对话的「说过的话」。
   */
  private tellOwnerAgentFailed(event: MessageEvent, error: unknown): void {
    const text = agentFailureNotice(error, this.agentTimeoutMs);
    const target = event.message_type === "private" ? event.user_id : this.ownerId;
    const delivered = this.sendPrivate(target, text, { record: false });
    if (delivered) {
      this.archive?.recordDelivery({
        channel: "qq",
        to: String(target),
        kind: "Agent失败告知",
        status: "accepted",
      });
    }
    console.warn(
      `[dafeiyu-qq] 已告知主人本轮失败（${delivered ? "已送达" : "无在线连接，未送达"}）：${text}`,
    );
  }

  /**
   * 组装一条回复所需的上下文：最近逐字 + 语气片段 + 长期摘要。
   * 「发文字」与「发图」两条路径共用，保证图片也接得住上文。
   */
  private buildContext(event: MessageEvent, key: string): ReplyContext {
    // 群聊里多人共用一段记忆，发言交错，窗口给宽一点，免得一个群只看得到半句上下文。
    const limit =
      event.message_type === "group"
        ? Math.max(this.historyMaxMessages, GROUP_HISTORY_MESSAGES)
        : this.historyMaxMessages;
    return {
      key,
      past: this.history.get(key).slice(-limit),
      styleFragment: resolveStyleFragment({
        userId: event.user_id,
        groupId: event.message_type === "group" ? event.group_id : undefined,
      }),
      memory: [this.memory?.text(key) ?? "", resolveProfileMemo(key)].filter(Boolean).join("\n\n"),
    };
  }

  /** 记入逐字历史，并在后台触发按需摘要（不阻塞本条回复）。 */
  private remember(key: string, userText: string, reply: string): void {
    this.history.append(key, "user", userText);
    this.history.append(key, "assistant", reply);
    const store = this.memory;
    if (!store) return;
    // 摘要失败不影响聊天（maybeSummarize 内部已吞异常，这里再兜一层防未处理拒绝）。
    void store.maybeSummarize(key, this.history.get(key)).catch(() => {});
  }

  /** 单轮转发到模型代理（人设 + 语气片段 + 长期摘要 + 最近逐字 + 本次问题）。 */
  private async callRouter(
    text: string,
    past: Array<{ role: "user" | "assistant"; content: string }>,
    styleFragment = "",
    longTermSummary = "",
  ): Promise<string | null> {
    const system = [this.persona, styleFragment.trim(), longTermSummary.trim()].filter(Boolean).join("\n\n");
    const body = {
      model: "dafeiyu",
      messages: [
        { role: "system", content: system },
        ...past.map((m) => ({ role: m.role, content: m.content })),
        { role: "user", content: text },
      ],
      stream: false,
    };

    const resp = await fetch(`${this.routerUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`router returned ${resp.status}: ${errText.slice(0, 200)}`);
    }

    const data = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const raw = data.choices?.[0]?.message?.content ?? null;
    if (!raw) return null;

    // QQ doesn't render markdown — strip it before it ever reaches the user.
    return toPlainText(raw);
  }

  /**
   * 看图：把图片 URL 交给支持视觉的模型（走同一个路由器，`hasImage` 会路由到 vision）。
   * 与文字路径共用同一前缀（人设 + 语气 + 长期摘要 + 最近逐字），所以「结合上下文看图」——
   * 上图之后紧接着发「这个呢」也能接住，而不是每次都只描述一张孤立的图。
   * 返回纯文本结论；失败返回 null，由调用方回退到诚实兜底。
   */
  private async handleVision(
    text: string,
    imageUrls: string[],
    ctx: ReplyContext,
    isSticker = false,
  ): Promise<string | null> {
    const content = buildVisionContent(text, imageUrls, isSticker);
    const system = [this.persona, ctx.styleFragment.trim(), ctx.memory.trim(), VISION_GUIDANCE]
      .filter(Boolean)
      .join("\n\n");
    try {
      const resp = await fetch(`${this.routerUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "dafeiyu",
          messages: [
            { role: "system", content: system },
            ...ctx.past.map((m) => ({ role: m.role, content: m.content })),
            { role: "user", content },
          ],
          stream: false,
        }),
      });
      if (!resp.ok) return null;
      const data = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> };
      const raw = data.choices?.[0]?.message?.content ?? null;
      if (!raw) return null;
      const reply = toPlainText(raw);
      this.remember(ctx.key, text || "[图片]", reply);
      return reply;
    } catch {
      return null;
    }
  }

  /** Write the exchange into the archive (best-effort; never throws). */
  private archiveChat(_key: string, event: MessageEvent, userText: string, replyText: string): void {
    if (!this.archive) return;
    const who = String(event.user_id);
    this.archive.appendChat("qq", "user", who, userText);
    this.archive.appendChat("qq", "assistant", who, replyText);
    this.archive.recordDelivery({ channel: "qq", to: who, kind: "回复", status: "accepted" });
  }

  /** Attach a Bilibili reporter so the bot can answer on-demand report queries. */
  setReporter(reporter?: BiliReporter): void {
    this.reporter = reporter;
  }

  /**
   * 应用面板改过的运行时配置（主人 QQ / 群白名单 / 回放条数 / 单轮上限），**不重启进程**。
   * 逐字保留天数不在这里：它决定落盘窗口，按下次启动生效（控制口会明确提示）。
   */
  applyConfig(
    config: Pick<QqConfig, "ownerQQ" | "groups" | "historyMaxMessages" | "agentTimeoutMs">,
  ): void {
    if (Number.isInteger(config.ownerQQ) && config.ownerQQ > 0) this.ownerId = config.ownerQQ;
    this.groupWhitelist = new Set(config.groups.filter((n) => Number.isInteger(n) && n > 0));
    if (Number.isInteger(config.historyMaxMessages) && config.historyMaxMessages > 0) {
      this.historyMaxMessages = config.historyMaxMessages;
    }
    const timeout = clampTimeoutMs(config.agentTimeoutMs, this.agentTimeoutMs);
    if (timeout !== this.agentTimeoutMs) {
      this.agentTimeoutMs = timeout;
      // 注入的假 Agent（测试）不一定有这个方法；真 Agent 才热更新上限。
      if (typeof this.agent?.setTimeoutMs === "function") this.agent.setTimeoutMs(timeout);
    }
  }

  /** Attach a local archive writer (wired from the CLI). */
  setArchive(archive: Archive): void {
    this.archive = archive;
  }

  /** Conversation memory, exposed for status output and tests. */
  get conversations(): ConversationStore {
    return this.history;
  }

  /** True when at least one NapCat connection is currently open. */
  isOnline(): boolean {
    return this.anyConnection() !== undefined;
  }

  /** 反向 WS 实际监听端口；尚未开始监听时为 0。 */
  get listeningPort(): number {
    const addr = this.server.address();
    return addr && typeof addr === "object" ? addr.port : 0;
  }

  /** 等待反向 WS 开始监听，返回实际端口（测试与诊断用）。 */
  ready(): Promise<number> {
    if (this.server.address()) return Promise.resolve(this.listeningPort);
    return new Promise((resolve) => {
      this.server.once("listening", () => resolve(this.listeningPort));
    });
  }

  /** True when the native headless Agent is wired (search + multi-turn path). */
  get agentEnabled(): boolean {
    return this.agent !== undefined;
  }

  /** 主人 QQ 号（控制口的收件人白名单只有这一个）。 */
  get ownerQQ(): number {
    return this.ownerId;
  }

  /** 只读状态快照，供内部 /internal/state 与掉线诊断使用。 */
  get status(): {
    online: boolean;
    lastOnlineAt: string;
    offlineMs: number;
    connections: number;
    personaSource: string;
    agentEnabled: boolean;
    ownerId: number;
    groupWhitelist: number[];
    visionEnabled: boolean;
  } {
    const online = this.isOnline();
    return {
      online,
      lastOnlineAt: new Date(this.lastOnlineAt).toISOString(),
      offlineMs: online ? 0 : Date.now() - this.lastOnlineAt,
      connections: this.connections.size,
      personaSource: this.personaSource,
      agentEnabled: this.agentEnabled,
      ownerId: this.ownerId,
      groupWhitelist: [...this.groupWhitelist],
      visionEnabled: this.visionEnabled,
    };
  }

  /**
   * Push a private message to a user proactively (not in reply to an event),
   * e.g. the daily Bilibili report. Returns false if no bot is connected.
   *
   * 关键不变量：**主动推送也要计入该用户的会话历史**。否则用户看到日报后追问
   * （如「为什么值得」），buildContext 里读不到这条被推送的内容，模型就会回
   * 「我这儿没接上上下文」——推送与追问在同一条会话里，就必须共享同一段上下文。
   * 只记「确实发出」的那条；离线（返回 false）不记账，避免留下幻觉上下文。
   */
  sendPrivate(userId: number, text: string, opts: { record?: boolean } = {}): boolean {
    const ws = this.anyConnection();
    if (!ws) return false;
    const plain = stripStickerMarks(toPlainText(text));
    for (const part of splitForQQ(plain)) {
      const action = {
        action: "send_private_msg",
        params: { user_id: userId, message: [{ type: "text", data: { text: part } }] },
        echo: `push-${this.nextEcho++}`,
      };
      ws.send(JSON.stringify(action));
    }
    // 推送路径拿不到事件，只能从连接反查 bot 的 self_id 来拼会话键；
    // 查不到（如 NapCat 反向 WS 尚未登记）时只发不记，绝不猜一个键写歪别的会话。
    // opts.record=false 给「发送方自己负责记账」的调用（补发/漏回补答）用，避免写两遍。
    const selfId = this.selfIdOf(ws);
    if (opts.record !== false && selfId !== undefined) {
      this.history.append(ConversationStore.key(selfId, userId), "assistant", plain);
    }
    return true;
  }

  /** 反查某条连接对应的 bot self_id（推送路径没有事件，只能从已登记连接里找）。 */
  private selfIdOf(ws: WebSocket): number | undefined {
    for (const [selfId, conn] of this.connections) {
      if (conn === ws) return selfId;
    }
    return undefined;
  }

  private anyConnection(): WebSocket | undefined {
    for (const ws of this.connections.values()) {
      if (ws.readyState === WebSocket.OPEN) return ws;
    }
    // Fallback: any client currently connected to the reverse-WS server.
    for (const ws of this.server.clients) {
      if (ws.readyState === WebSocket.OPEN) return ws;
    }
    return undefined;
  }

  /** Send a reply back to QQ via the OneBot send_msg action (long text is split). */
  /**
   * 会话键：私聊按「人」一份（`selfId:userId`），群聊按「群」一份（`selfId:g群号`）。
   * 一个私聊 = 一段记忆，一个群 = 一段记忆；群里所有人的发言共享这段记忆，
   * 靠发言人前缀（见 withSpeakerTag）区分谁在说，而不是每人各存一份。
   */
  private sessionKey(event: MessageEvent): string {
    if (event.message_type === "group" && event.group_id) {
      return ConversationStore.key(event.self_id, `g${event.group_id}`);
    }
    return ConversationStore.key(event.self_id, event.user_id);
  }

  /**
   * 群聊里给发言加上「昵称(QQ号)：」前缀，让共用一段记忆的朋友们分得清谁在说；私聊原样返回。
   * 昵称优先用群名片（card），其次昵称，最后退回 QQ 号。空文本（如纯图片）只留前缀本身。
   */
  private withSpeakerTag(event: MessageEvent, text: string): string {
    if (event.message_type !== "group") return text;
    const name = event.sender?.card?.trim() || event.sender?.nickname?.trim() || String(event.user_id);
    const tag = `${name}(${event.user_id})：`;
    return text ? `${tag}${text}` : tag;
  }

  /** 群回复限流检查：返回 true 表示允许回复，并在发送后由 sendReply/sendImage 记录。 */
  private checkGroupRateLimit(groupId: number): boolean {
    const now = Date.now();
    const cutoff = now - this.groupRateWindowMs;
    const times = (this.groupReplyTimes.get(groupId) ?? []).filter((t) => t > cutoff);
    return times.length < this.groupRateMax;
  }

  /** 记录一次群回复（用于限流）。 */
  private recordGroupReply(groupId: number): void {
    const now = Date.now();
    const cutoff = now - this.groupRateWindowMs;
    const times = (this.groupReplyTimes.get(groupId) ?? []).filter((t) => t > cutoff);
    times.push(now);
    this.groupReplyTimes.set(groupId, times);
  }

  sendReply(ws: WebSocket, event: MessageEvent, text: string) {
    if (event.message_type === "group" && event.group_id) this.recordGroupReply(event.group_id);
    // 最后一道闸：没被解析成图片的 [sticker:REF] 绝不能当正文发出去。
    for (const part of splitForQQ(stripStickerMarks(text))) {
      const params: Record<string, unknown> = { message: [{ type: "text", data: { text: part } }] };
      if (event.message_type === "group") {
        params.group_id = event.group_id;
      } else {
        params.user_id = event.user_id;
      }
      const action = {
        action: "send_msg",
        params,
        echo: `reply-${this.nextEcho++}`,
      };
      ws.send(JSON.stringify(action));
    }
  }

  /** 发送本地图片（表情包）。 */
  sendImage(ws: WebSocket, event: MessageEvent, filePath: string) {
    if (event.message_type === "group" && event.group_id) this.recordGroupReply(event.group_id);
    const fileUrl = `file:///${filePath.replace(/\\/g, "/")}`;
    const params: Record<string, unknown> = {
      message: [{ type: "image", data: { file: fileUrl } }],
    };
    if (event.message_type === "group") {
      params.group_id = event.group_id;
    } else {
      params.user_id = event.user_id;
    }
    const action = {
      action: "send_msg",
      params,
      echo: `image-${this.nextEcho++}`,
    };
    ws.send(JSON.stringify(action));
  }

  /**
   * 发送包含 [sticker:REF] 标记的回复：拆成文字段和表情段依次发送。
   * 群限流只记一次（整条回复算一次回复）。
   */
  private async sendStickerReply(ws: WebSocket, event: MessageEvent, reply: string): Promise<void> {
    if (!this.sticker) {
      this.sendReply(ws, event, reply);
      return;
    }
    const segments = await this.sticker.parseReply(reply);
    // 群限流：整条混合回复只记一次
    if (event.message_type === "group" && event.group_id) this.recordGroupReply(event.group_id);

    for (const seg of segments) {
      if (seg.type === "text") {
        // 未命中参考名的标记在这里已经被丢弃，再兜一层防解析器漏洞。
        const text = stripStickerMarks(seg.text);
        if (!text.trim()) continue;
        for (const part of splitForQQ(text)) {
          this.sendMsgRaw(ws, event, [{ type: "text", data: { text: part } }], "reply");
        }
      } else if (seg.type === "sticker" && seg.sticker) {
        try {
          const filePath = await this.sticker.ensureFile(seg.sticker);
          const fileUrl = `file:///${filePath.replace(/\\/g, "/")}`;
          // sub_type: 1 让 GIF 按表情（emoji）显示，而不是普通图片
          this.sendMsgRaw(ws, event, [{ type: "image", data: { file: fileUrl, sub_type: 1 } }], "sticker");
        } catch (err) {
          console.error(`[dafeiyu-qq] 发送表情失败 ${seg.ref}:`, err);
        }
      } else if (seg.type === "image") {
        this.sendMsgRaw(ws, event, [{ type: "image", data: { file: seg.url } }], "image");
      }
    }
  }

  /** 底层发送一条 OneBot 消息（不做限流记录，由调用方控制）。 */
  private sendMsgRaw(
    ws: WebSocket,
    event: MessageEvent,
    message: Array<{ type: string; data: Record<string, unknown> }>,
    echoPrefix: string,
  ): void {
    const params: Record<string, unknown> = { message };
    if (event.message_type === "group") {
      params.group_id = event.group_id;
    } else {
      params.user_id = event.user_id;
    }
    ws.send(
      JSON.stringify({
        action: "send_msg",
        params,
        echo: `${echoPrefix}-${this.nextEcho++}`,
      }),
    );
  }

  close(): void {
    if (this.healthTimer) clearInterval(this.healthTimer);
    this.server.close();
    for (const ws of this.connections.values()) ws.close();
    this.connections.clear();
  }
}
