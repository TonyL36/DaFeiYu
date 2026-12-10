/**
 * 微信通道适配器：把 sidecar 推来的原始消息，变成一条「该不该回、用哪套权限回、
 * 回什么、怎么回」的决策。
 * ============================================================================
 * 设计要点（设计报告 §6 / 计划 §W2）：
 *   - 私聊：主人 → 完整工具集；其他人 → 受限工具集。
 *   - 群聊：**永远是受限工具集**，即使主人 @ 也一样（群是公共面）。
 *   - 群必须先白名单、再触发（@ 或前缀）、再限流，三步任一不过就不回。
 *   - 同会话串行、跨会话并行；发送全局串行（UIA 点击不能并发抢窗口）。
 *   - 红包只识别不抢，落到 `GroupPluginRegistry.notifyRedPacket` 空钩子。
 */
import type { Channel, ChannelKind, InboundMessage, OutboundTarget, SendResult } from "./channel";
import { isValidTarget, sessionKey } from "./channel";
import { toInboundMessage } from "./inbound";
import { scoreGroupMessage } from "./score";
import { existsSync, readFileSync } from "node:fs";
import type { WeChatConfig } from "./config";
import type { WeChatAgent } from "./agent";
import type { HistoryStore } from "./history";
import type { MemoryStore } from "./memory";
import type { ContactBook } from "./contacts";
import type { GroupPluginRegistry } from "./plugins";
import { GEWU_FRESH_WINDOW_MS } from "./gewu";
import type { GewuService } from "./gewu";
import { toPlainText, splitForWeChat } from "./format";
import {
  isGroupSession,
  isImageType,
  isRedPacketType,
  messageIdOf,
  stripSenderPrefix,
  stripTriggerPrefix,
} from "./parse";
import type {
  SidecarHealth,
  SidecarMessage,
  SidecarSelf,
  SidecarSendResponse,
  SidecarWindowResponse,
  WindowGeometry,
} from "./types";
import type { SidecarPort } from "./sidecar";
import type { Segment, Sticker, StickerPort } from "./sticker";
import { detectEmojiRequest } from "./sticker";
import { resolveStyleFragment, type WeChatStyleScope } from "./style";
import { resolveProfileMemo } from "./profile";

/** 群聊共享一段记忆、多人交错，回放窗口给宽一点（对齐 QQ 侧）。 */
export const GROUP_HISTORY_MESSAGES = 24;

/** 群内 @ / 触发词：机器人自己的常用称呼（除了账号昵称）。 */
const BOT_ALIASES = ["大肥鱼", "肥鱼", "鱼鱼"];

/** 幂等键保留上限（防止长时间运行 map 无限增长）。 */
const SEEN_LIMIT = 2000;

/** 超过该时长未探活就认为离线（毫秒）。 */
const ONLINE_TTL_MS = 60_000;

/** @/引用 命中后「自行打分是否回复」的分数线：够 70 分（=@或引用 + 疑问/请求/实质内容）才回。 */
const MENTION_REPLY_SCORE = 70;

/** 看图失败 / 未启用视觉时不说「看到了」，避免编造。 */
export const IMAGE_UNSUPPORTED_REPLY =
  "图我收到了，但我这会儿还看不出内容。你直接说想让我看哪儿，或者把关键信息打给我。";

/**
 * 出站前兜底剥掉表情标记：`[sticker:xx]` / `[表情包:xx]`（半角或全角冒号）。
 * 解析失败、表情没发出、模型多写了一个标记时，都不能让它以字面文本发到微信里。
 */
export function stripStickerMarks(text: string): string {
  return text
    .replace(/\[(?:sticker|表情包)[:：][^\]\n]{1,80}\]/gu, "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/** 看图行为指引：先读懂图想表达什么，再结合对话回应，而不是逐字描述画面。 */
const VISION_GUIDANCE =
  "对方发来图片时：先读懂它想表达的内容或情绪，再结合上面的对话给出回应，" +
  "不要只做视觉描述（不要通篇罗列颜色、形状、构图）。" +
  "如果是表情包，把它当成对方的一次情绪或态度表达：用你自己的口吻自然接住" +
  "（可以附和、接梗、反问、吐槽），不必逐字描述画面。";

/** 无配文时的占位说明。 */
const VISION_PLACEHOLDER_IMAGE = "（对方发来一张图片，没有配文字）";

/** 环境变量开关：默认开；只有显式 0 / false / no / off 才算关。 */
function isOff(value: string | undefined): boolean {
  return /^(0|false|no|off)$/i.test(String(value ?? "").trim());
}

/** 构造视觉请求的 user content（文本 + 最多 3 张图）。 */
export function buildVisionContent(
  text: string,
  imageUrls: string[],
): Array<Record<string, unknown>> {
  return [
    { type: "text", text: text || VISION_PLACEHOLDER_IMAGE },
    ...imageUrls.slice(0, 3).map((url) => ({ type: "image_url", image_url: { url } })),
  ];
}

/** 把 sidecar 落盘的图片读成 base64 data URL；读不到返回 null。 */
export function imageFileToDataUrl(file: string | undefined): string | null {
  if (!file) return null;
  try {
    if (!existsSync(file)) return null;
    const buf = readFileSync(file);
    const ext = file.split(".").pop()?.toLowerCase() ?? "jpg";
    const mime =
      ext === "png"
        ? "image/png"
        : ext === "gif"
          ? "image/gif"
          : ext === "webp"
            ? "image/webp"
            : "image/jpeg";
    return `data:${mime};base64,${buf.toString("base64")}`;
  } catch {
    return null;
  }
}

export type IngestAction =
  | "replied"
  | "plugin"
  | "redpacket"
  | "ignored-self"
  | "ignored-duplicate"
  | "ignored-empty"
  | "ignored-group-not-whitelisted"
  | "ignored-group-not-triggered"
  | "rate-limited"
  | "buffered"
  | "score-too-low"
  | "gewu-archived"
  | "failed";

export interface IngestResult {
  action: IngestAction;
  reply?: string;
  reason?: string;
}

/**
 * 场景策略：私聊 / 群聊共享同一条处理管线（归一化 → 闸门 → 选 Agent → 组装回复 →
 * 发送 → 记账），两者只在这几个「声明点」上不同。`Channel` 契约据此只消费
 * `InboundMessage`，不再有两条各写各的分支。
 */
interface SceneRoute {
  /** 闸门：白名单 / 红包 / 插件 / 触发 / 限流 / 空消息。返回 stop 即到此为止。 */
  gate(inbound: InboundMessage, message: SidecarMessage): Promise<GateOutcome>;
  /** 选 Agent：主人私聊完整工具集，其余（非主人私聊 + 全部群聊）受限工具集。 */
  agentFor(inbound: InboundMessage): WeChatAgent | undefined;
  /** 回放历史窗口条数（群聊更宽，对齐 QQ 侧）。 */
  historyWindow(): number;
  /** 语气片段作用域（私聊按人，群聊按群）。 */
  styleScope(inbound: InboundMessage): WeChatStyleScope;
  /** 发送目标（群聊带 @）。 */
  targetFor(inbound: InboundMessage, message: SidecarMessage): OutboundTarget;
  /** 组装回复；`text` 是闸门通过后交给 Agent / 图 / 表情的「有效正文」。 */
  compose(
    inbound: InboundMessage,
    message: SidecarMessage,
    agent: WeChatAgent | undefined,
    target: OutboundTarget,
    past: ReturnType<HistoryStore["get"]>,
    styleFragment: string,
    text: string,
  ): Promise<ComposeOutcome | null>;
  /** 回复成功后的副作用（群聊限流记账）。 */
  afterReply?(inbound: InboundMessage): void;
}

type GateOutcome =
  | { kind: "stop"; result: IngestResult }
  | { kind: "pass"; text: string };

type ComposeOutcome =
  | { kind: "reply"; text: string; rememberUser: string }
  | { kind: "done"; result: IngestResult };

/** 监听打分策略里，一个窗口内暂存的一条待回复消息。 */
interface BufferedGroupMessage {
  inbound: InboundMessage;
  message: SidecarMessage;
  /** 交给 Agent 的有效正文（已剥触发前缀）。 */
  text: string;
}

/** 一条回复被拆成的发送单元：文字气泡或表情包图片。 */
type OutboundSegment =
  | { kind: "text"; text: string }
  | { kind: "sticker"; ref: string; sticker?: Sticker };

export interface WeChatAdapterOptions {
  config: WeChatConfig;
  sidecar: SidecarPort;
  /** 完整工具集 Agent（仅主人私聊用）。 */
  agent?: WeChatAgent;
  /** 受限工具集 Agent（非主人私聊 + 全部群聊）。 */
  guestAgent?: WeChatAgent;
  history: HistoryStore;
  /** 长期记忆（L1/L2 摘要），只读注入；写入由 MemoryStore 自己按阈值触发。 */
  memory?: MemoryStore;
  /** 昵称 ↔ id 映射：把消息带到的 senderName 落库，供面板按昵称显示会话。 */
  contacts?: ContactBook;
  plugins?: GroupPluginRegistry;
  /** 格物班心得机制（抓取 → 归档 → 点评 → 引用回复）。 */
  gewu?: GewuService;
  /** 表情包（nekowhale）；给上才启用「发图」能力，不给则退化为纯文字。 */
  sticker?: StickerPort;
  personaSource?: string;
  self?: SidecarSelf | null;
  /** 机器人昵称（用于群内 @ 识别）；默认取 sidecar `/self` 的 nick。 */
  selfNicknames?: string[];
  /** 人设正文：看图请求的 system 前缀（与文字路径同一套人设）。 */
  persona?: string;
  /** 路由器地址；看图直接打 `/chat/completions`（与 QQ 同一条视觉链路）。 */
  routerUrl?: string;
  /** 看图开关，默认开；`DAFEIYU_WECHAT_VISION=0` 关闭。 */
  vision?: boolean;
  log?: (message: string) => void;
  now?: () => number;
}

export interface WeChatStatus {
  online: boolean;
  selfWxid: string;
  selfNick: string;
  ownerWxid: string;
  ownerAlias: string;
  personaSource: string;
  agentEnabled: boolean;
  guestAgentEnabled: boolean;
  groupWhitelist: string[];
  plugins: string[];
  listenerRunning: boolean;
  lastHealthAt: string;
  /** 最后一次确认在线的时间（ISO）；从未探活过时为空串。 */
  lastOnlineAt: string;
  /** 已离线时长（毫秒）；在线时为 0。对齐 QQ `status` 语义。 */
  offlineMs: number;
  /** sidecar 是否可达的最后一次探针结论（进程级事实，不是推测）。 */
  sidecarReachable: boolean;
  /**
   * 微信客户端是否在跑（sidecar 枚举 weixin.exe 主窗口得出的进程级事实）。
   * 与 `sidecarReachable` 是两件事：客户端关掉后 sidecar 仍在，探针仍成功。
   */
  clientAlive: boolean;
  /** sidecar 报上来的 GUI/窗口错误原文（如「未找到微信主窗口」）；没有则为空串。 */
  sidecarError: string;
  /** sidecar 待发队列积压条数（推给本进程失败、落盘等重放的消息）。 */
  pendingIngest: number;
  /** sidecar 永久丢弃条数（Node 4xx 拒收 / 队列超限）。 */
  droppedIngest: number;
}

export class WeChatAdapter implements Channel {
  readonly kind: ChannelKind = "wechat";

  private config: WeChatConfig;
  private readonly sidecar: SidecarPort;
  private readonly agent?: WeChatAgent;
  private readonly guestAgent?: WeChatAgent;
  private readonly history: HistoryStore;
  private readonly memory?: MemoryStore;
  private readonly contacts?: ContactBook;
  private readonly plugins?: GroupPluginRegistry;
  private readonly gewu?: GewuService;
  private readonly sticker?: StickerPort;
  private readonly personaSource: string;
  private readonly persona: string;
  private readonly routerUrl: string;
  private readonly visionEnabled: boolean;
  private readonly log: (message: string) => void;
  private readonly now: () => number;

  private self: SidecarSelf | null;
  private selfNicknames: string[];
  private lastHealthAt = 0;
  /** 最后一次确认在线（探针成功且微信客户端在跑）的时间戳；构造时初始化为启动时刻。 */
  private lastOnlineAt = 0;
  private listenerRunning = false;
  /** sidecar 是否可达（最近一次探针结论）。 */
  private sidecarReachable = false;
  /** 微信客户端是否在跑（sidecar 的进程级事实；sidecar 不可达时按「不在」处理）。 */
  private clientAlive = false;
  /** sidecar 报上来的 GUI/窗口错误原文（用于面板解释为什么离线）。 */
  private sidecarError = "";
  private pendingIngest = 0;
  private droppedIngest = 0;

  /** 幂等：已处理过的消息 id（插入顺序即时间序，超限摘最旧）。 */
  private readonly seen = new Map<string, number>();
  /** 会话级串行链。 */
  private readonly chains = new Map<string, Promise<unknown>>();
  /** 全局发送串行链：UIA 点击不能并发。 */
  private sendChain: Promise<unknown> = Promise.resolve();
  /** 群限流：群 id → 最近回复时间戳。 */
  private readonly groupReplyTimes = new Map<string, number[]>();
  /** 监听打分策略：群 id → 当前窗口内暂存的消息。 */
  private readonly groupBuffer = new Map<string, BufferedGroupMessage[]>();
  /** 监听打分策略：群 id → 窗口到点刷新的定时器。 */
  private readonly groupFlushTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** 群名 → 群 id（白名单支持填群名；由 /sessions 刷新）。 */
  private readonly groupNameToId = new Map<string, string>();
  /** 机器人最近发出去的消息片段（环形缓冲，用于判断别人是否「引用」了自己）。 */
  private readonly recentSelfTexts: string[] = [];

  constructor(options: WeChatAdapterOptions) {
    this.config = options.config;
    this.sidecar = options.sidecar;
    this.agent = options.agent;
    this.guestAgent = options.guestAgent;
    this.history = options.history;
    this.memory = options.memory;
    this.contacts = options.contacts;
    this.plugins = options.plugins;
    this.gewu = options.gewu;
    this.sticker = options.sticker;
    this.personaSource = options.personaSource ?? "(未加载)";
    this.persona = options.persona ?? "";
    this.routerUrl = options.routerUrl ?? "http://localhost:8787/v1";
    this.visionEnabled = options.vision ?? !isOff(process.env.DAFEIYU_WECHAT_VISION);
    this.log = options.log ?? ((message: string) => console.log(message));
    this.now = options.now ?? (() => Date.now());
    this.self = options.self ?? null;
    this.selfNicknames = [
      ...(options.selfNicknames ?? []),
      ...(this.self?.nick ? [this.self.nick] : []),
      ...(options.config.selfNicknames ?? []),
      ...BOT_ALIASES,
    ];
    // 以启动时刻作为「最后在线」初值：从未探活成功时，面板看到的是「从启动起就没连上」。
    this.lastOnlineAt = this.now();
  }

  /** 应用面板改过的运行时配置（不重启进程）。 */
  applyConfig(config: WeChatConfig): void {
    this.config = config;
  }

  /** 当前生效的窗口几何（面板展示用）。 */
  get windowGeometry(): WindowGeometry {
    return {
      x: this.config.windowX,
      y: this.config.windowY,
      w: this.config.windowWidth,
      h: this.config.windowHeight,
    };
  }

  /**
   * 按配置里的几何定位并置前微信窗口（面板「应用窗口位置」/ 改配置后调用）。
   * 转发给 sidecar `/window/prepare`；sidecar 不可达时返回 ok:false，不抛错。
   */
  async prepareWindow(geometry?: WindowGeometry): Promise<SidecarWindowResponse> {
    return this.sidecar.prepareWindow(geometry ?? this.windowGeometry);
  }

  /** sidecar `/self` 之后回填机器人身份与昵称。 */
  applySelf(self: SidecarSelf | null): void {
    this.self = self;
    this.selfNicknames = [
      ...(self?.nick ? [self.nick] : []),
      ...(this.config.selfNicknames ?? []),
      ...BOT_ALIASES,
    ];
  }

  /**
   * 健康探针结果回填。
   *
   * 关键：探针成功只证明 **sidecar 自己**还活着。微信客户端关掉以后 sidecar
   * 仍会回 `ok`（还能读本地库），所以「在线」必须同时要求客户端在跑
   * （`clientAlive`，旧版 sidecar 缺该字段时退回 `guiReady`）。只更新
   * `lastHealthAt` 不更新 `lastOnlineAt`，面板才会如实显示「sidecar 可达但客户端未运行」。
   */
  applyHealth(health: SidecarHealth): void {
    const now = this.now();
    this.lastHealthAt = now;
    this.sidecarReachable = true;
    this.clientAlive = health.clientAlive ?? health.guiReady === true;
    if (this.clientAlive) this.lastOnlineAt = now;
    this.sidecarError = String(health.guiError ?? health.clientError ?? "");
    this.listenerRunning = health.listenerRunning;
    this.pendingIngest = health.pendingCount ?? 0;
    this.droppedIngest = health.droppedCount ?? 0;
    if (health.self) this.applySelf(health.self);
  }

  /** 探针失败回填：sidecar 不可达（掉线证据；不改变 listener 现状）。 */
  applyHealthFailure(): void {
    this.sidecarReachable = false;
    this.clientAlive = false;
    this.sidecarError = "";
  }

  /**
   * 用 sidecar `/sessions` 刷一遍「id → 显示名」（好友备注 / 群名）。
   * sidecar 源不会覆盖消息里带到的名字；失败静默返回 0（昵称刷新不该影响聊天）。
   */
  async refreshContacts(limit = 500): Promise<number> {
    if (!this.contacts) return 0;
    try {
      const list = await this.sidecar.sessions(limit);
      const map: Record<string, string> = {};
      for (const session of list) {
        const username = String(session?.username ?? "").trim();
        const name = String(session?.name ?? "").trim();
        if (!username || !name) continue;
        map[username] = name;
        if (username.endsWith("@chatroom")) this.groupNameToId.set(name, username);
      }
      return this.contacts.rememberMany(map);
    } catch {
      return 0;
    }
  }

  /**
   * 查漏：回扫「上次查漏之后」的新消息（幂等，已归档的自动跳过），
   * 把漏掉的「读书践行心得」补录进 archive。
   * 补点评只给「心得发出 10 分钟内」的；更早的只补录，不点评、不往群里发。
   * 带 `since` 时按指定起点回扫（一次性补历史），且不推进水位。
   */
  async checkGewu(options: { since?: number } = {}): Promise<{
    ok: boolean;
    scanned: number;
    archived: number;
    details: string[];
    lastCheckAt?: number;
    error?: string;
  }> {
    if (!this.gewu) return { ok: false, scanned: 0, archived: 0, details: [], error: "gewu 未启用" };
    const groupId = this.gewu.groupId();
    const state = this.gewu.loadState();
    const nowSec = Math.floor(Date.now() / 1000);
    const pinned = Number.isFinite(options.since) && (options.since ?? 0) > 0;
    if (!pinned && state.lastCheckAt === 0) {
      // 首次：只把「现在」记为水位，不回扫（用户要求本次不必再扫）。
      this.gewu.saveState({ lastCheckAt: nowSec });
      return {
        ok: true,
        scanned: 0,
        archived: 0,
        details: ["首次查漏：已把当前时间记为下次回扫的起点，本次不回扫。"],
        lastCheckAt: nowSec,
      };
    }
    const since = pinned ? Math.floor(options.since as number) : state.lastCheckAt;
    const before = this.gewu.loadArchive().entries.length;
    const rows = await this.sidecar.messages(groupId, 500, 0);
    if (rows.length === 0) {
      return { ok: false, scanned: 0, archived: 0, details: [], error: "没从 sidecar 扫到群消息" };
    }
    // 只处理 createTime 晚于上次查漏截止的消息
    const fresh = rows.filter((r) => r.createTime > since);
    // 补点评只给「心得发出 10 分钟内」的：更早的只补录归档，不点评、也不往群里发。
    // （用户 2026-12-09 的规矩：查漏补的点评不发送，超出十分钟的只记录。）
    const now = Date.now();
    let scanned = 0;
    const details: string[] = [];
    for (const row of fresh) {
      const text = stripSenderPrefix(row.content).trim();
      if (!text) continue;
      scanned++;
      const ageMs = now - row.createTime * 1000;
      const allowComment = ageMs >= 0 && ageMs <= GEWU_FRESH_WINDOW_MS;
      try {
        const r = await this.gewu.ingest({
          session: groupId,
          senderName: row.senderName ?? "",
          text,
          comment: allowComment,
        });
        const who = row.senderName || row.senderWxid || "?";
        if (r.handled && (r.action === "gewu-archived" || r.action === "gewu-replied")) {
          details.push(allowComment ? `补录并点评：${who}` : `只补录（超 10 分钟不点评）：${who}`);
        }
        // 补发也只限 10 分钟内的；历史心得留在本地，不往群里发。
        if (allowComment && r.handled && r.reply && !r.sent) {
          if (!this.checkGroupRateLimit(groupId)) {
            details.push("已触发群限流，剩余补回复留到下次查漏");
            break;
          }
          const sent = await this.send({ scene: "group", id: groupId }, r.reply);
          if (sent.ok) {
            this.gewu.markSent(r.entryId);
            this.recordGroupReply(groupId);
            details.push(`补回复：${who}`);
          } else {
            details.push(`补录成功但回复失败：${sent.reason ?? "未知原因"}`);
          }
          await new Promise((resolve) => setTimeout(resolve, 3000));
        }
      } catch (err) {
        details.push(`失败：${(err as Error).message}`);
      }
    }
    const after = this.gewu.loadArchive().entries.length;
    const archived = Math.max(0, after - before);
    // 指定起点的「补历史」不推进水位：下次正式查漏还从原水位走。
    if (!pinned) this.gewu.saveState({ lastCheckAt: nowSec });
    if (archived === 0) {
      details.push(`回扫了 ${scanned} 条消息，没有发现漏掉的心得。`);
    }
    if (pinned) {
      details.push("本次按指定起点回扫，查漏水位没动；补点评只给 10 分钟内的心得，更早的只补录。");
    }
    return {
      ok: true,
      scanned,
      archived,
      details,
      lastCheckAt: pinned ? state.lastCheckAt : nowSec,
    };
  }

  /**
   * 补发某天「有点评但没发进群」的点评（按群限流，分批）。
   * 场景：历史上点评只写进 archive，群里一条没发；用这个把今天/指定日期补齐。
   */
  async backfillGewu(
    date: string,
    max = 2,
  ): Promise<{ ok: boolean; sent: number; remaining: number; details: string[] }> {
    if (!this.gewu) return { ok: false, sent: 0, remaining: 0, details: ["gewu 未启用"] };
    const groupId = this.gewu.groupId();
    const pending = this.gewu.unsent(date);
    const details: string[] = [];
    let sent = 0;
    const limit = Math.max(1, Math.min(5, Number(max) || 2));
    for (const entry of pending.slice(0, limit)) {
      if (!this.checkGroupRateLimit(groupId)) {
        details.push("群限流，剩余留到下次");
        break;
      }
      try {
        const resp = await this.send({ scene: "group", id: groupId }, entry.comment);
        if (resp.ok) {
          this.gewu.markSent(entry.id);
          this.recordGroupReply(groupId);
          sent++;
          details.push(`已发：${entry.name}`);
        } else {
          details.push(`失败 ${entry.name}：${resp.reason ?? "未知原因"}`);
        }
      } catch (err) {
        details.push(`异常 ${entry.name}：${(err as Error).message}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
    return { ok: true, sent, remaining: this.gewu.unsent(date).length, details };
  }

  /** 群是否在白名单：直接按群 id 或按群名（白名单支持填群名）。 */
  private isGroupWhitelisted(groupId: string): boolean {
    if (this.config.groups.includes(groupId)) return true;
    for (const entry of this.config.groups) {
      if (entry.endsWith("@chatroom")) continue;
      if (this.groupNameToId.get(entry) === groupId) return true;
    }
    return false;
  }

  /** 列出机器人在的所有群 + 是否已白名单（面板勾选用）。 */
  async listGroups(): Promise<Array<{ id: string; name: string; whitelisted: boolean }>> {
    const list = await this.sidecar.sessions(500);
    const groups = list
      .map((session) => ({
        id: String(session?.username ?? "").trim(),
        name: String(session?.name ?? "").trim(),
      }))
      .filter((g) => g.id.endsWith("@chatroom"))
      .map((g) => ({ id: g.id, name: g.name || g.id, whitelisted: this.isGroupWhitelisted(g.id) }));
    return groups.sort((a, b) =>
      a.whitelisted === b.whitelisted ? a.name.localeCompare(b.name, "zh") : a.whitelisted ? -1 : 1,
    );
  }

  get ownerWxid(): string {
    return this.config.ownerWxid;
  }

  get selfWxid(): string {
    return this.self?.wxid ?? "";
  }

  get listener(): boolean {
    return this.listenerRunning;
  }

  get status(): WeChatStatus {
    // 在线 = sidecar 最近探针成功 **且** 微信客户端在跑；只看探针会把「客户端关了」
    // 误报成在线（sidecar 关掉客户端后照样能读库、照样回 ok）。
    const online =
      this.sidecarReachable &&
      this.clientAlive &&
      this.lastHealthAt > 0 &&
      this.now() - this.lastHealthAt < ONLINE_TTL_MS;
    return {
      online,
      selfWxid: this.selfWxid,
      selfNick: this.self?.nick ?? "",
      ownerWxid: this.config.ownerWxid,
      ownerAlias: this.config.ownerAlias,
      personaSource: this.personaSource,
      agentEnabled: this.agent !== undefined,
      guestAgentEnabled: this.guestAgent !== undefined,
      groupWhitelist: [...this.config.groups],
      plugins: this.plugins?.enabledIds ?? [],
      listenerRunning: this.listenerRunning,
      lastHealthAt: this.lastHealthAt ? new Date(this.lastHealthAt).toISOString() : "",
      lastOnlineAt: this.lastOnlineAt ? new Date(this.lastOnlineAt).toISOString() : "",
      offlineMs: online ? 0 : Math.max(0, this.now() - this.lastOnlineAt),
      sidecarReachable: this.sidecarReachable,
      clientAlive: this.clientAlive,
      sidecarError: this.sidecarError,
      pendingIngest: this.pendingIngest,
      droppedIngest: this.droppedIngest,
    };
  }

  /** 统一通道发送：切分 → 全局串行 → sidecar。 */
  send(target: OutboundTarget, text: string): Promise<SendResult> {
    if (!this.config.enabled) {
      return Promise.resolve({ ok: false, reason: "微信通道已关闭（enabled=false），不操控微信" });
    }
    if (!isValidTarget(target)) return Promise.resolve({ ok: false, reason: "非法的发送目标" });
    this.noteSelfReply(text);
    const run = this.sendChain.then(() => this.doSend(target, text));
    this.sendChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** 记下机器人自己发出去的话，供「引用」识别（只留前 30 字，最多 40 条）。 */
  private noteSelfReply(text: string): void {
    const frag = String(text ?? "").replace(/\s+/g, " ").trim().slice(0, 30);
    if (!frag) return;
    this.recentSelfTexts.push(frag);
    if (this.recentSelfTexts.length > 40) this.recentSelfTexts.shift();
  }

  /** 私聊表情包直发（用户明确「发个 xx 表情包」时），与文字共用同一条发送串行链。 */
  sendSticker(target: OutboundTarget, ref: string): Promise<SendResult> {
    if (!isValidTarget(target)) return Promise.resolve({ ok: false, reason: "非法的发送目标" });
    const run = this.sendChain.then(() => this.doSendSticker(target, ref));
    this.sendChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async doSend(target: OutboundTarget, text: string): Promise<SendResult> {
    const segments = await this.segmentReply(text, target.scene);
    if (!segments.length) return { ok: false, reason: "回复内容为空" };

    let first = true;
    let failure: string | null = null;
    for (const seg of segments) {
      // @ / 引用只挂在第一条上，避免同一句话被 @ 或引用多遍。
      const at = first ? target.at : undefined;
      const quote = first ? target.quote : undefined;
      const quoteNickname = first ? target.quoteNickname : undefined;
      const resp = await this.sendSegment(target, seg, at, quote, quoteNickname);
      if (!resp.ok) {
        failure = resp.reason ?? "sidecar 发送失败";
        break;
      }
      first = false;
    }
    // 整批发完（或中途失败）后收尾：取消微信置顶 + 还原遮挡窗口，
    // 避免微信窗口在一次发送后长期压在桌面所有窗口之上。
    await this.sidecar.releaseForeground();
    return failure ? { ok: false, reason: failure } : { ok: true };
  }

  /**
   * 把一条回复拆成「文字段 + 表情段」。
   * 群聊或不带表情服务时直接走纯文字，行为与旧版一致。
   */
  private async segmentReply(
    text: string,
    scene: "private" | "group",
  ): Promise<OutboundSegment[]> {
    const plain = toPlainText(text);
    const toText = (input: string): OutboundSegment[] =>
      splitForWeChat(stripStickerMarks(input)).map((t) => ({ kind: "text", text: t }));

    if (scene !== "private" || !this.sticker || !/\[sticker:/i.test(plain)) {
      // 群聊 / 无表情服务 / 没有标记：剥掉偶发的表情标记，按纯文字发。
      return toText(plain.replace(/\[sticker:[^\]\n]{1,80}\]/gu, "").trim());
    }

    let parsed: Segment[];
    try {
      parsed = await this.sticker.parseReply(plain);
    } catch (err) {
      this.log(`[dafeiyu-wechat] 解析表情标记失败，按纯文字发送：${(err as Error).message}`);
      return toText(plain);
    }

    const out: OutboundSegment[] = [];
    for (const seg of parsed) {
      if (seg.type === "text") {
        out.push(...toText(seg.text));
      } else if (seg.type === "sticker") {
        out.push({ kind: "sticker", ref: seg.ref, sticker: seg.sticker });
      }
    }
    return out;
  }

  private sendSegment(
    target: OutboundTarget,
    seg: OutboundSegment,
    at: string[] | undefined,
    quote: string | undefined,
    quoteNickname?: string,
  ): Promise<SidecarSendResponse> {
    if (seg.kind === "text") {
      return target.scene === "group"
        ? this.sidecar.sendGroup(target.id, seg.text, at, quote, quoteNickname)
        : this.sidecar.send(target.id, seg.text);
    }
    return this.sendStickerSegment(target, seg);
  }

  private async sendStickerSegment(
    target: OutboundTarget,
    seg: Extract<OutboundSegment, { kind: "sticker" }>,
  ): Promise<SidecarSendResponse> {
    // 表情包：私聊直发图片；失败降级为文字占位，别让整条回复掉在地上。
    if (this.sticker) {
      try {
        const path = await this.sticker.ensureFile(seg.sticker ?? seg.ref);
        const resp = await this.sidecar.sendImage(target.id, path);
        if (resp.ok) return resp;
        this.log(`[dafeiyu-wechat] 表情发送失败：${resp.reason ?? "未知原因"}`);
      } catch (err) {
        this.log(`[dafeiyu-wechat] 表情准备失败：${(err as Error).message}`);
      }
    }
    // 发不出去就跳过这一段，**绝不**把 `[表情包:x]` 当字面文本发出去
    // （2026-12-08 用户反馈：微信里出现 `[sticker:羡慕]` 字面标记；根因之一是这里的降级）。
    this.log(`[dafeiyu-wechat] 表情「${seg.ref}」未发出，已跳过（不发字面标记）`);
    return { ok: true, reason: "sticker-skipped" };
  }

  private async doSendSticker(target: OutboundTarget, ref: string): Promise<SendResult> {
    if (!this.sticker) return { ok: false, reason: "表情包服务未启用" };
    if (target.scene === "group") return { ok: false, reason: "群聊暂未开放表情包" };
    try {
      const sticker = (await this.sticker.searchTheme(ref)) ?? (await this.sticker.pick(ref));
      if (!sticker) return { ok: false, reason: `没有找到「${ref}」相关的表情包` };
      const path = await this.sticker.ensureFile(sticker);
      const resp = await this.sidecar.sendImage(target.id, path);
      return resp.ok ? { ok: true } : { ok: false, reason: resp.reason ?? "表情发送失败" };
    } catch (err) {
      return { ok: false, reason: (err as Error).message };
    } finally {
      await this.sidecar.releaseForeground();
    }
  }

  /**
   * 处理一条 sidecar 推来的消息。
   * 同一会话内严格串行；跨会话并行（各自一条链）。
   */
  ingest(message: SidecarMessage): Promise<IngestResult> {
    const key = this.conversationKeyOf(message);
    const prev = this.chains.get(key) ?? Promise.resolve();
    const run = prev.then(() => this.handleMessage(message));
    this.chains.set(
      key,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  private conversationKeyOf(message: SidecarMessage): string {
    return sessionKey(
      "wechat",
      this.selfWxid || "self",
      isGroupSession(message.session)
        ? { scene: "group", id: message.session }
        : { scene: "private", id: message.senderWxid },
    );
  }

  private async handleMessage(message: SidecarMessage): Promise<IngestResult> {
    const messageId = messageIdOf(message);
    if (this.seen.has(messageId)) return { action: "ignored-duplicate" };
    this.markSeen(messageId);

    if (this.selfWxid && message.senderWxid === this.selfWxid) {
      return { action: "ignored-self" };
    }

    // 私聊 / 群聊统一从同一条 InboundMessage 进，后面的差异全部由「场景策略」声明。
    const inbound = toInboundMessage(message, {
      selfId: this.selfWxid,
      selfNicknames: this.selfNicknames,
      selfRecentTexts: this.recentSelfTexts,
    });
    // 昵称落库先于一切：哪怕这条被忽略，也把「id → 昵称」记下来给面板用。
    this.rememberContact(inbound.sender.id, message.senderName);

    // 格物班「读书践行心得」专属机制：完全在常规群闸门之前处理，绝不走大肥鱼那套。
    // ① 心得 → 归档 → 点评 →（配置开启才）引用回复；② 被 @/引用 → 打分 → 同学人设回应；③ 其它忽略。
    if (this.gewu && inbound.scene === "group" && this.gewu.isGewuGroup(message.session)) {
      this.log(
        `[dafeiyu-wechat] 格物班收到：${inbound.sender.nickname || inbound.sender.id}（${inbound.text.slice(0, 24)}）`,
      );
      const gewu = await this.gewu.ingest({
        session: message.session,
        senderName: message.senderName,
        text: inbound.text,
      });
      if (gewu.handled) {
        if (gewu.reply) {
          // quote / @ 在 UIA 里都会卡死（2026-12-08 实测 >90s，小屏/console 会话尤其明显）；
          // 点评正文本身已经以「某某老师，…」开头，直接纯文本发，稳定且不显得生硬。
          const sent = await this.send({ scene: "group", id: inbound.groupId! }, gewu.reply);
          this.log(`[dafeiyu-wechat] 格物班 ${gewu.action}：${inbound.sender.id}`);
          if (sent.ok) this.gewu.markSent(gewu.entryId);
          return sent.ok
            ? { action: "replied", reply: gewu.reply }
            : { action: "failed", reason: sent.reason };
        }
        this.log(`[dafeiyu-wechat] 格物班 ${gewu.action}（不回复）：${inbound.sender.id}`);
        return { action: "gewu-archived" };
      }

      // 非心得：被 @ / 被引用 / 带触发词（大肥鱼/肥鱼/鱼鱼/）才打分决定回不回，用「同学」人设。
      const stripped = stripTriggerPrefix(inbound.text, this.config.groupTriggers);
      const byPrefix = stripped.triggered;
      const quoted = inbound.quotesSelf === true;
      if (!inbound.mentionsSelf && !quoted && !byPrefix) {
        return { action: "ignored-group-not-triggered" };
      }
      const scored = scoreGroupMessage(inbound, this.config.groupTriggers);
      if (scored.score < MENTION_REPLY_SCORE) {
        this.log(
          `[dafeiyu-wechat] 格物班 @/引用 打分 ${scored.score} 偏低（${scored.reasons.join("/") || "无加分项"}），跳过`,
        );
        return { action: "score-too-low" };
      }
      if (!this.checkGroupRateLimit(message.session)) {
        this.log(`[dafeiyu-wechat] 格物班触发限流，跳过`);
        return { action: "rate-limited" };
      }
      const reply = await this.gewu.replyToMention(byPrefix ? stripped.text : inbound.text, inbound.sender.nickname);
      if (!reply) {
        return { action: "failed", reason: "同学人设未产出回复" };
      }
      const sent = await this.send(
        { scene: "group", id: inbound.groupId!, quote: inbound.text, quoteNickname: inbound.sender.nickname },
        reply,
      );
      if (!sent.ok) {
        return { action: "failed", reason: sent.reason };
      }
      this.recordGroupReply(message.session);
      this.log(`[dafeiyu-wechat] 格物班 @/引用 打分 ${scored.score}（${scored.reasons.join("/")}），已回（同学人设）`);
      return { action: "replied", reply };
    }

    const route = this.routeFor(inbound.scene);

    // 闸门（白名单 / 红包 / 插件 / 触发 / 限流 / 缓冲 / 空消息）→ 停或带着有效正文继续。
    const gated = await route.gate(inbound, message);
    if (gated.kind === "stop") return gated.result;

    return this.deliver(inbound, message, route, gated.text);
  }

  /** 闸门通过后的统一落地：选 Agent → 组装回复 → 发送 → 记账。监听打分策略也从这里回。 */
  private async deliver(
    inbound: InboundMessage,
    message: SidecarMessage,
    route: SceneRoute,
    text: string,
  ): Promise<IngestResult> {
    const agent = route.agentFor(inbound);
    const target = route.targetFor(inbound, message);
    const past = this.history.get(inbound.conversationKey).slice(-route.historyWindow());
    const styleFragment = this.styleFragmentFor(route.styleScope(inbound));

    const sceneLabel =
      inbound.scene === "group"
        ? `群 ${inbound.groupId} by ${inbound.sender.id}`
        : `私聊 ${inbound.sender.id}${inbound.sender.id === this.config.ownerWxid ? "（主人）" : ""}`;
    const imageTag = inbound.scene === "private" && isImageType(message.type) ? "[图片] " : "";
    this.log(`[dafeiyu-wechat] <- ${sceneLabel}: ${imageTag}${text.slice(0, 80)}`);

    const outcome = await route.compose(
      inbound,
      message,
      agent,
      target,
      past,
      styleFragment,
      text,
    );
    if (!outcome) {
      this.log(`[dafeiyu-wechat] Agent 未产出回复（${sceneLabel}）`);
      return { action: "failed", reason: "Agent 未产出回复" };
    }
    if (outcome.kind === "done") return outcome.result;

    const sent = await this.send(target, outcome.text);
    if (!sent.ok) {
      // 发送失败必须留痕：以前这里静默返回 failed，只在控制口日志里才看得到。
      this.log(`[dafeiyu-wechat] 发送失败（${sceneLabel}）：${sent.reason ?? "未知原因"}`);
      return { action: "failed", reason: sent.reason };
    }
    this.log(`[dafeiyu-wechat] -> ${sceneLabel}: ${outcome.text.slice(0, 60)}`);

    route.afterReply?.(inbound);
    this.remember(inbound.conversationKey, outcome.rememberUser, outcome.text);
    return { action: "replied", reply: outcome.text };
  }

  /** 按场景选择策略；这是管线里唯一一处私聊 / 群聊的分叉。 */
  private routeFor(scene: "private" | "group"): SceneRoute {
    return scene === "group" ? this.groupRoute() : this.privateRoute();
  }

  private privateRoute(): SceneRoute {
    return {
      gate: async (inbound, message) =>
        !inbound.text && !isImageType(message.type)
          ? { kind: "stop", result: { action: "ignored-empty" } }
          : { kind: "pass", text: inbound.text },
      agentFor: (inbound) =>
        inbound.sender.id === this.config.ownerWxid ? this.agent : this.guestAgent,
      historyWindow: () => this.config.historyMaxMessages,
      styleScope: (inbound) => ({ userId: inbound.sender.id }),
      targetFor: (inbound) => ({ scene: "private", id: inbound.sender.id }),
      compose: (inbound, message, agent, target, past, styleFragment, text) =>
        this.composePrivate(inbound, message, agent, target, past, styleFragment, text),
    };
  }

  private groupRoute(): SceneRoute {
    return {
      gate: (inbound, message) => this.gateGroup(inbound, message),
      agentFor: () => this.guestAgent,
      historyWindow: () => Math.max(this.config.historyMaxMessages, GROUP_HISTORY_MESSAGES),
      styleScope: (inbound) => ({ groupId: inbound.groupId }),
      targetFor: (inbound, message) => {
        const groupId = inbound.groupId!;
        switch (this.config.groupReplyMode) {
          case "at": {
            const senderName = this.senderNameOf(message);
            return { scene: "group", id: groupId, at: senderName ? [senderName] : undefined };
          }
          case "quote":
            return { scene: "group", id: groupId, quote: inbound.text };
          default:
            return { scene: "group", id: groupId };
        }
      },
      compose: (inbound, message, agent, target, past, styleFragment, text) =>
        this.composeGroup(inbound, message, agent, past, styleFragment, text),
      afterReply: (inbound) => {
        // 监听打分策略的「窗口内回 N 条」本身就是限流，不再叠加逐条限流计数。
        if (this.config.groupReplyStrategy !== "monitor") this.recordGroupReply(inbound.groupId!);
      },
    };
  }

  /** 私聊回复组装：看图 / 表情直发 / Agent，三选一。 */
  private async composePrivate(
    inbound: InboundMessage,
    message: SidecarMessage,
    agent: WeChatAgent | undefined,
    target: OutboundTarget,
    past: ReturnType<HistoryStore["get"]>,
    styleFragment: string,
    text: string,
  ): Promise<ComposeOutcome | null> {
    const key = inbound.conversationKey;

    // 图片：把 sidecar 解密落盘的图交给视觉模型（与 QQ 同一条 router 链路）。
    // 没有图 / 看图失败 / 关了视觉，就诚实兜底，绝不假装看见了。
    if (isImageType(message.type)) {
      const seen =
        this.visionEnabled && message.imagePath
          ? await this.handleVision(text, message.imagePath, key, past, styleFragment)
          : null;
      const reply = seen ?? IMAGE_UNSUPPORTED_REPLY;
      if (!seen) {
        this.log(
          `[dafeiyu-wechat] 看图未完成（vision=${this.visionEnabled} imagePath=${
            message.imagePath ?? "无"
          }），回兜底`,
        );
      }
      return { kind: "reply", text: reply, rememberUser: text || "[图片]" };
    }

    // 用户明确要表情包时，先直发图（命中就不必惊动 Agent）。
    if (this.sticker) {
      const theme = detectEmojiRequest(text);
      if (theme) {
        const sent = await this.sendSticker(target, theme);
        if (sent.ok) {
          const note = `[表情包:${theme}]`;
          this.remember(key, text, note);
          return { kind: "done", result: { action: "replied", reply: note } };
        }
        this.log(`[dafeiyu-wechat] 表情直发未命中（${sent.reason}），转交 Agent`);
      }
    }

    const answer = await this.ask(
      agent,
      text,
      past,
      "private",
      this.senderNameOf(message),
      key,
      styleFragment,
    );
    if (!answer) return null;
    return { kind: "reply", text: answer, rememberUser: text };
  }

  /** 群聊闸门：白名单 → 红包 → 插件 → 触发（@ / 前缀）→ 剥前缀 → 限流。 */
  private async gateGroup(inbound: InboundMessage, message: SidecarMessage): Promise<GateOutcome> {
    const groupId = inbound.groupId!;
    if (!this.isGroupWhitelisted(groupId)) {
      return { kind: "stop", result: { action: "ignored-group-not-whitelisted" } };
    }

    if (isRedPacketType(message.type)) {
      await this.plugins?.notifyRedPacket({
        groupId,
        senderWxid: message.senderWxid,
        senderName: message.senderName,
        rawType: message.type,
        content: message.content,
      });
      this.log(`[dafeiyu-wechat] 群 ${groupId} 收到${message.type}（本期只识别，不抢）`);
      return { kind: "stop", result: { action: "redpacket" } };
    }

    // 群级插件优先接管（插件自定义命令，自己决定要不要响应）。
    if (this.plugins && this.plugins.has(groupId)) {
      const handled = await this.plugins.dispatch({
        groupId,
        senderWxid: message.senderWxid,
        senderName: message.senderName,
        isOwner: message.senderWxid === this.config.ownerWxid,
        text: inbound.text,
        rawType: message.type,
        send: async (reply, opts) => {
          const at = opts?.at;
          const result = await this.send({ scene: "group", id: groupId, at }, reply);
          return result.ok;
        },
        history: () =>
          this.history
            .get(inbound.conversationKey)
            .slice(-Math.max(this.config.historyMaxMessages, GROUP_HISTORY_MESSAGES)),
      });
      if (handled) {
        const at = handled.reply.at;
        const sent = await this.send({ scene: "group", id: groupId, at }, handled.reply.text);
        if (!sent.ok) return { kind: "stop", result: { action: "failed", reason: sent.reason } };
        this.recordGroupReply(groupId);
        return { kind: "stop", result: { action: "plugin", reply: handled.reply.text } };
      }
    }

    const stripped = stripTriggerPrefix(inbound.text, this.config.groupTriggers);
    const text = stripped.text || inbound.text;

    // 监听打分策略：先缓冲，窗口到点统一打分挑前 N 条回。
    if (this.config.groupReplyStrategy === "monitor") {
      if (!text) return { kind: "stop", result: { action: "ignored-empty" } };
      this.bufferGroupMessage(groupId, inbound, message, text);
      return { kind: "stop", result: { action: "buffered" } };
    }

    // mention：@ 或前缀触发才回；all：不判触发，每条都回（仍受限流）。
    if (this.config.groupReplyStrategy === "mention" && !inbound.mentionsSelf && !stripped.triggered) {
      return { kind: "stop", result: { action: "ignored-group-not-triggered" } };
    }
    if (!text) return { kind: "stop", result: { action: "ignored-empty" } };

    if (!this.checkGroupRateLimit(groupId)) {
      this.log(
        `[dafeiyu-wechat] 群 ${groupId} 触发限流（${this.config.groupReplyMax} 条 / ${this.config.groupReplyWindowMs / 1000} 秒），跳过`,
      );
      return { kind: "stop", result: { action: "rate-limited" } };
    }
    return { kind: "pass", text };
  }

  /** 监听打分策略：把消息推进窗口缓冲，首条启动到点刷新定时器。 */
  private bufferGroupMessage(
    groupId: string,
    inbound: InboundMessage,
    message: SidecarMessage,
    text: string,
  ): void {
    const items = this.groupBuffer.get(groupId) ?? [];
    items.push({ inbound, message, text });
    this.groupBuffer.set(groupId, items);
    if (!this.groupFlushTimers.has(groupId)) {
      const timer = setTimeout(() => {
        void this.flushGroup(groupId);
      }, this.config.groupReplyWindowMs);
      timer.unref?.();
      this.groupFlushTimers.set(groupId, timer);
    }
  }

  /** 窗口到点：打分排序，回前 N 条（最多 groupReplyMax），其余跳过并记日志。 */
  private async flushGroup(groupId: string): Promise<void> {
    this.groupFlushTimers.delete(groupId);
    const items = this.groupBuffer.get(groupId) ?? [];
    this.groupBuffer.delete(groupId);
    if (!items.length) return;

    const scored = items
      .map((item) => ({ item, ...scoreGroupMessage(item.inbound, this.config.groupTriggers) }))
      .sort((a, b) => b.score - a.score);
    const picks = scored.slice(0, Math.max(1, this.config.groupReplyMax));
    const skipped = scored.slice(picks.length);

    this.log(
      `[dafeiyu-wechat] 群 ${groupId} 窗口到点：${scored.length} 条，回 ${picks.length} 条` +
        (skipped.length ? `，跳过 ${skipped.length} 条` : ""),
    );
    for (const skip of skipped) {
      this.log(
        `[dafeiyu-wechat] 群 ${groupId} 跳过「${skip.item.text.slice(0, 40)}」（${skip.score}：${skip.reasons.join("/") || "低分"}）`,
      );
    }

    const route = this.groupRoute();
    for (const { item, score, reasons } of picks) {
      this.log(`[dafeiyu-wechat] 群 ${groupId} 打分回「${item.text.slice(0, 40)}」（${score}：${reasons.join("/")}）`);
      try {
        const result = await this.deliver(item.inbound, item.message, route, item.text);
        if (result.action !== "replied") {
          this.log(
            `[dafeiyu-wechat] 群 ${groupId} 打分回复未成功：${result.action}${result.reason ? `（${result.reason}）` : ""}`,
          );
        }
      } catch (err) {
        this.log(`[dafeiyu-wechat] 群 ${groupId} 打分回复抛错：${(err as Error).message}`);
      }
    }
  }

  /** 群聊回复组装：永远是受限工具集（群是公共面，即使主人 @ 也一样）。 */
  private async composeGroup(
    inbound: InboundMessage,
    message: SidecarMessage,
    agent: WeChatAgent | undefined,
    past: ReturnType<HistoryStore["get"]>,
    styleFragment: string,
    text: string,
  ): Promise<ComposeOutcome | null> {
    const answer = await this.ask(
      agent,
      text,
      past,
      "group",
      this.senderNameOf(message),
      inbound.conversationKey,
      styleFragment,
    );
    if (!answer) return null;
    return { kind: "reply", text: answer, rememberUser: text };
  }

  /**
   * 看图：把本地图片转成 base64 data URL 交给路由器（`model: "dafeiyu"`，
   * 路由器按 hasImage 走视觉）。system 与文字路径同源（人设 + 语气 + 长期记忆 + 看图指引），
   * 所以「上一张图之后接着说这个呢」也能接住。失败返回 null，由调用方回退到诚实兜底。
   */
  private async handleVision(
    text: string,
    imagePath: string,
    key: string,
    past: ReturnType<HistoryStore["get"]>,
    styleFragment: string,
  ): Promise<string | null> {
    const dataUrl = imageFileToDataUrl(imagePath);
    if (!dataUrl) return null;
    const system = [
      this.persona,
      styleFragment.trim(),
      (this.memory?.text(key) ?? "").trim(),
      resolveProfileMemo(key).trim(),
      VISION_GUIDANCE,
    ]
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
            ...past.map((m) => ({ role: m.role, content: m.content })),
            { role: "user", content: buildVisionContent(text, [dataUrl]) },
          ],
          stream: false,
        }),
      });
      if (!resp.ok) {
        this.log(`[dafeiyu-wechat] 看图请求失败：HTTP ${resp.status}`);
        return null;
      }
      const data = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> };
      const raw = data.choices?.[0]?.message?.content ?? null;
      if (!raw) return null;
      return toPlainText(raw) || null;
    } catch (err) {
      this.log(`[dafeiyu-wechat] 看图请求异常：${(err as Error).message}`);
      return null;
    }
  }

  private async ask(
    agent: WeChatAgent | undefined,
    text: string,
    past: ReturnType<HistoryStore["get"]>,
    scene: "private" | "group",
    senderName: string,
    key: string,
    styleFragment = "",
  ): Promise<string | null> {
    if (!agent) return null;
    try {
      const answer = await agent.ask(
        text,
        past,
        scene,
        senderName,
        styleFragment,
        [this.memory?.text(key) ?? "", resolveProfileMemo(key)].filter(Boolean).join("\n\n"),
      );
      return answer ? toPlainText(answer) : null;
    } catch (err) {
      this.log(`[dafeiyu-wechat] Agent 调用失败：${(err as Error).message}`);
      return null;
    }
  }

  /**
   * 把消息带到的 `senderName` 落进昵称映射（仅 message 源，永远覆盖 sidecar 源）。
   * 无映射服务或名字缺失时静默跳过——昵称只是锦上添花，不该影响聊天。
   */
  private rememberContact(id: string, name: string | undefined): void {
    if (!this.contacts || !name) return;
    this.contacts.remember(id, name, "message");
  }

  /**
   * 取某个发送者的展示名：优先落库映射（改备注/改名后仍是同一个 id），
   * 缺失时回退本条消息自带的 `senderName`。
   */
  private senderNameOf(message: SidecarMessage): string {
    return this.contacts?.resolve(message.senderWxid) || message.senderName || "";
  }

  /**
   * 取当前会话应注入的语气片段（面板里针对这个人 / 这个群调的滑杆）。
   * 读不到面板数据就返回空串，按默认语气聊天——语气只是锦上添花，不该影响回复。
   */
  private styleFragmentFor(scope: WeChatStyleScope): string {
    try {
      return resolveStyleFragment(scope);
    } catch (err) {
      this.log(`[dafeiyu-wechat] 读取语气设置失败，按默认语气回复：${(err as Error).message}`);
      return "";
    }
  }

  /** 记入逐字历史，并在后台触发按需摘要（不阻塞本条回复）。 */
  private remember(key: string, userText: string, reply: string): void {
    this.history.append(key, userText, reply);
    const store = this.memory;
    if (!store) return;
    // 摘要失败不影响聊天（maybeSummarize 内部已吞异常，这里再兜一层防未处理拒绝）。
    void store.maybeSummarize(key, this.history.messages(key)).catch(() => {});
  }

  private markSeen(messageId: string): void {
    this.seen.set(messageId, this.now());
    if (this.seen.size > SEEN_LIMIT) {
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
  }

  private checkGroupRateLimit(groupId: string): boolean {
    const now = this.now();
    const cutoff = now - this.config.groupReplyWindowMs;
    const times = (this.groupReplyTimes.get(groupId) ?? []).filter((t) => t > cutoff);
    this.groupReplyTimes.set(groupId, times);
    return times.length < this.config.groupReplyMax;
  }

  private recordGroupReply(groupId: string): void {
    const now = this.now();
    const cutoff = now - this.config.groupReplyWindowMs;
    const times = (this.groupReplyTimes.get(groupId) ?? []).filter((t) => t > cutoff);
    times.push(now);
    this.groupReplyTimes.set(groupId, times);
  }
}