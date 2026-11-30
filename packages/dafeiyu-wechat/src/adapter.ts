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
import type { Channel, ChannelKind, OutboundTarget, SendResult } from "./channel";
import { isValidTarget, sessionKey } from "./channel";
import type { WeChatConfig } from "./config";
import type { WeChatAgent } from "./agent";
import type { HistoryStore } from "./history";
import type { GroupPluginRegistry } from "./plugins";
import { toPlainText, splitForWeChat } from "./format";
import {
  isGroupSession,
  isRedPacketType,
  mentionsInText,
  messageIdOf,
  stripSenderPrefix,
  stripTriggerPrefix,
} from "./parse";
import type { SidecarHealth, SidecarMessage, SidecarSelf } from "./types";
import type { SidecarPort } from "./sidecar";

/** 群聊共享一段记忆、多人交错，回放窗口给宽一点（对齐 QQ 侧）。 */
export const GROUP_HISTORY_MESSAGES = 24;

/** 幂等键保留上限（防止长时间运行 map 无限增长）。 */
const SEEN_LIMIT = 2000;

/** 超过该时长未探活就认为离线（毫秒）。 */
const ONLINE_TTL_MS = 60_000;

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
  | "failed";

export interface IngestResult {
  action: IngestAction;
  reply?: string;
  reason?: string;
}

export interface WeChatAdapterOptions {
  config: WeChatConfig;
  sidecar: SidecarPort;
  /** 完整工具集 Agent（仅主人私聊用）。 */
  agent?: WeChatAgent;
  /** 受限工具集 Agent（非主人私聊 + 全部群聊）。 */
  guestAgent?: WeChatAgent;
  history: HistoryStore;
  plugins?: GroupPluginRegistry;
  personaSource?: string;
  self?: SidecarSelf | null;
  /** 机器人昵称（用于群内 @ 识别）；默认取 sidecar `/self` 的 nick。 */
  selfNicknames?: string[];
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
}

export class WeChatAdapter implements Channel {
  readonly kind: ChannelKind = "wechat";

  private config: WeChatConfig;
  private readonly sidecar: SidecarPort;
  private readonly agent?: WeChatAgent;
  private readonly guestAgent?: WeChatAgent;
  private readonly history: HistoryStore;
  private readonly plugins?: GroupPluginRegistry;
  private readonly personaSource: string;
  private readonly log: (message: string) => void;
  private readonly now: () => number;

  private self: SidecarSelf | null;
  private selfNicknames: string[];
  private lastHealthAt = 0;
  private listenerRunning = false;

  /** 幂等：已处理过的消息 id（插入顺序即时间序，超限摘最旧）。 */
  private readonly seen = new Map<string, number>();
  /** 会话级串行链。 */
  private readonly chains = new Map<string, Promise<unknown>>();
  /** 全局发送串行链：UIA 点击不能并发。 */
  private sendChain: Promise<unknown> = Promise.resolve();
  /** 群限流：群 id → 最近回复时间戳。 */
  private readonly groupReplyTimes = new Map<string, number[]>();

  constructor(options: WeChatAdapterOptions) {
    this.config = options.config;
    this.sidecar = options.sidecar;
    this.agent = options.agent;
    this.guestAgent = options.guestAgent;
    this.history = options.history;
    this.plugins = options.plugins;
    this.personaSource = options.personaSource ?? "(未加载)";
    this.log = options.log ?? ((message: string) => console.log(message));
    this.now = options.now ?? (() => Date.now());
    this.self = options.self ?? null;
    this.selfNicknames = options.selfNicknames ?? (this.self?.nick ? [this.self.nick] : []);
  }

  /** 应用面板改过的运行时配置（不重启进程）。 */
  applyConfig(config: WeChatConfig): void {
    this.config = config;
  }

  /** sidecar `/self` 之后回填机器人身份与昵称。 */
  applySelf(self: SidecarSelf | null): void {
    this.self = self;
    if (self?.nick) this.selfNicknames = [self.nick];
  }

  /** 健康探针结果回填（listener 状态影响 `/internal/state`）。 */
  applyHealth(health: SidecarHealth): void {
    this.lastHealthAt = this.now();
    this.listenerRunning = health.listenerRunning;
    if (health.self) this.applySelf(health.self);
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
    const online = this.lastHealthAt > 0 && this.now() - this.lastHealthAt < ONLINE_TTL_MS;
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
    };
  }

  /** 统一通道发送：切分 → 全局串行 → sidecar。 */
  send(target: OutboundTarget, text: string): Promise<SendResult> {
    if (!isValidTarget(target)) return Promise.resolve({ ok: false, reason: "非法的发送目标" });
    const run = this.sendChain.then(() => this.doSend(target, text));
    this.sendChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async doSend(target: OutboundTarget, text: string): Promise<SendResult> {
    const parts = splitForWeChat(toPlainText(text));
    if (!parts.length) return { ok: false, reason: "回复内容为空" };

    let first = true;
    for (const part of parts) {
      // @ 只挂在第一条上，避免同一句话把对方 @ 三遍。
      const at = first ? target.at : undefined;
      const resp =
        target.scene === "group"
          ? await this.sidecar.sendGroup(target.id, part, at)
          : await this.sidecar.send(target.id, part);
      if (!resp.ok) return { ok: false, reason: resp.reason ?? "sidecar 发送失败" };
      first = false;
    }
    return { ok: true };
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

    const text = stripSenderPrefix(message.content).trim();
    return isGroupSession(message.session)
      ? this.handleGroup(message, text)
      : this.handlePrivate(message, text);
  }

  private async handlePrivate(message: SidecarMessage, text: string): Promise<IngestResult> {
    if (!text) return { action: "ignored-empty" };

    const isOwner = message.senderWxid === this.config.ownerWxid;
    const agent = isOwner ? this.agent : (this.guestAgent ?? this.agent);
    const key = this.conversationKeyOf(message);
    const past = this.history.get(key).slice(-this.config.historyMaxMessages);

    this.log(
      `[dafeiyu-wechat] <- 私聊 ${message.senderWxid}${isOwner ? "（主人）" : ""}: ${text.slice(0, 80)}`,
    );
    const answer = await this.ask(agent, text, past, "private", message.senderName ?? "");
    if (!answer) return { action: "failed", reason: "Agent 未产出回复" };

    const sent = await this.send({ scene: "private", id: message.senderWxid }, answer);
    if (!sent.ok) return { action: "failed", reason: sent.reason };

    this.history.append(key, text, answer);
    return { action: "replied", reply: answer };
  }

  private async handleGroup(message: SidecarMessage, text: string): Promise<IngestResult> {
    const groupId = message.session;
    if (!this.config.groups.includes(groupId)) {
      return { action: "ignored-group-not-whitelisted" };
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
      return { action: "redpacket" };
    }

    const key = this.conversationKeyOf(message);
    const groupHistory = () =>
      this.history.get(key).slice(-Math.max(this.config.historyMaxMessages, GROUP_HISTORY_MESSAGES));

    // 群级插件优先接管（插件自定义命令，自己决定要不要响应）。
    if (this.plugins && this.plugins.has(groupId)) {
      const handled = await this.plugins.dispatch({
        groupId,
        senderWxid: message.senderWxid,
        senderName: message.senderName,
        isOwner: message.senderWxid === this.config.ownerWxid,
        text,
        rawType: message.type,
        send: async (reply, opts) => {
          const at = opts?.at;
          const result = await this.send({ scene: "group", id: groupId, at }, reply);
          return result.ok;
        },
        history: () => groupHistory(),
      });
      if (handled) {
        const at = handled.reply.at;
        const sent = await this.send({ scene: "group", id: groupId, at }, handled.reply.text);
        if (!sent.ok) return { action: "failed", reason: sent.reason };
        this.recordGroupReply(groupId);
        return { action: "plugin", reply: handled.reply.text };
      }
    }

    const atMe = mentionsInText(text, this.selfNicknames);
    const stripped = stripTriggerPrefix(text, this.config.groupTriggers);
    if (!atMe && !stripped.triggered) {
      return { action: "ignored-group-not-triggered" };
    }
    const question = stripped.text || text;
    if (!question) return { action: "ignored-empty" };

    if (!this.checkGroupRateLimit(groupId)) {
      this.log(
        `[dafeiyu-wechat] 群 ${groupId} 触发限流（${this.config.groupReplyMax} 条 / ${this.config.groupReplyWindowMs / 1000} 秒），跳过`,
      );
      return { action: "rate-limited" };
    }

    this.log(`[dafeiyu-wechat] <- 群 ${groupId} by ${message.senderWxid}: ${question.slice(0, 80)}`);
    // 群是公共面：即使主人 @，也只给受限工具集。
    const answer = await this.ask(
      this.guestAgent ?? this.agent,
      question,
      groupHistory(),
      "group",
      message.senderName ?? "",
    );
    if (!answer) return { action: "failed", reason: "Agent 未产出回复" };

    const at = message.senderName ? [message.senderName] : undefined;
    const sent = await this.send({ scene: "group", id: groupId, at }, answer);
    if (!sent.ok) return { action: "failed", reason: sent.reason };

    this.recordGroupReply(groupId);
    this.history.append(key, question, answer);
    return { action: "replied", reply: answer };
  }

  private async ask(
    agent: WeChatAgent | undefined,
    text: string,
    past: ReturnType<HistoryStore["get"]>,
    scene: "private" | "group",
    senderName: string,
  ): Promise<string | null> {
    if (!agent) return null;
    try {
      const answer = await agent.ask(text, past, scene, senderName);
      return answer ? toPlainText(answer) : null;
    } catch (err) {
      this.log(`[dafeiyu-wechat] Agent 调用失败：${(err as Error).message}`);
      return null;
    }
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