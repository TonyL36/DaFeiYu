/**
 * 通道统一契约（清单 R2 欠账）。
 * ============================================================================
 * QQ 与微信两个通道此前各写各的事件/发送结构，面板与上层逻辑无法共用。这里
 * 抽出一层**只含类型与纯函数**的最小契约：
 *
 *   - `InboundMessage`：平台无关的入站消息（私聊 / 群聊统一形状）；
 *   - `OutboundTarget`：平台无关的发送目标；
 *   - `Channel`：一个通道必须能做的事（当前只有 send，够用即可，不预造抽象）。
 *
 * 三类通道共用同一套语义：
 *   - `qq`            —— OneBot 反向 WS（packages/dafeiyu-qq）
 *   - `wechat`        —— 个人微信 UIA+DB 双引擎（本包）
 *   - `wechat-official` —— 腾讯 iLink 官方 Bot（预留；当前因不支持群聊未接入）
 *
 * 约束：本文件不引入任何运行时依赖，不读环境变量，不做 IO。
 */

export type ChannelKind = "qq" | "wechat" | "wechat-official";

export type ChatScene = "private" | "group";

/** 发送者身份。`id` 是平台内唯一标识：QQ 号字符串 / wxid。 */
export interface InboundSender {
  id: string;
  /** 平台昵称。 */
  nickname: string;
  /** 群名片或好友备注；可能与 nickname 不同。 */
  displayName?: string;
  role?: "owner" | "member" | "unknown";
}

/** 平台无关的入站消息。字段全部必填（除群相关），避免上层到处判空。 */
export interface InboundMessage {
  channel: ChannelKind;
  /** 平台侧消息唯一标识，可作为幂等键（微信：`<shard>#<localId>`）。 */
  messageId: string;
  scene: ChatScene;
  /** 会话键，见 `sessionKey()`。同键必须串行处理。 */
  conversationKey: string;
  /** 机器人自身 id（QQ 号 / wxid）。 */
  selfId: string;
  sender: InboundSender;
  /** 群聊必填。 */
  groupId?: string;
  groupName?: string;
  /** 已剥离平台前缀的纯文本。图片等非文本消息为空串。 */
  text: string;
  /** 平台原始类型标签（微信为中文标签，QQ 为 post_type 细分）。 */
  rawType: string;
  /** 仅群聊有意义：是否 @ 到机器人。 */
  mentionsSelf: boolean;
  /** 仅群聊有意义：是否引用了机器人最近的发言（@/引用都会触发自行打分）。 */
  quotesSelf?: boolean;
  /** 毫秒时间戳。 */
  receivedAt: number;
}

export interface OutboundTarget {
  scene: ChatScene;
  /** 私聊 = 对方 id；群聊 = 群 id。 */
  id: string;
  /** 群聊可指定需要 @ 的昵称列表（微信按昵称匹配，QQ 按 QQ 号）。 */
  at?: string[];
  /** 群聊引用回复：要引用的原消息可见文本（用于 OCR 唯一定位）。 */
  quote?: string;
  /** 群聊引用回复兜底：按作者昵称（气泡头）定位，OCR 认不出姓名时再用。 */
  quoteNickname?: string;
}

export interface SendResult {
  ok: boolean;
  /** 平台回执 id；拿不到就留空，不伪造。 */
  messageId?: string;
  /** 失败原因，供日志与 `/internal/state` 展示。 */
  reason?: string;
}

export interface Channel {
  readonly kind: ChannelKind;
  send(target: OutboundTarget, text: string): Promise<SendResult>;
}

/** 目标合法性：id 非空，群聊不携带 `at` 之外的多余内容。 */
export function isValidTarget(target: OutboundTarget): boolean {
  if (!target || typeof target.id !== "string") return false;
  if (!target.id.trim()) return false;
  if (target.scene !== "private" && target.scene !== "group") return false;
  if (target.at !== undefined && !Array.isArray(target.at)) return false;
  if (target.quote !== undefined && typeof target.quote !== "string") return false;
  return true;
}

/** 统一会话键：`<channel>:<selfId>:u<id>` / `<channel>:<selfId>:g<id>`。 */
export function sessionKey(channel: ChannelKind, selfId: string, target: OutboundTarget): string {
  const prefix = target.scene === "group" ? "g" : "u";
  return `${channel}:${selfId}:${prefix}${target.id}`;
}