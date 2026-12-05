/**
 * sidecar 原始消息 → 通道无关 InboundMessage（纯函数，便于单测）。
 * ============================================================================
 * `channel.ts` 里定义的 `InboundMessage` 是「私聊 / 群聊统一形状」的契约，但此前
 * adapter 直接用 `SidecarMessage` + `isGroupSession` 在两条分支里各写各的，契约
 * 没有真正被消费。这里把归一化抽成纯函数：剥前缀、判场景、算会话键、判 @，一次
 * 到位；adapter 只面对同一个 `InboundMessage`，私聊 / 群聊的差异收敛成「场景策略」。
 */
import type { InboundMessage } from "./channel";
import { sessionKey } from "./channel";
import { isGroupSession, mentionsInText, messageIdOf, stripSenderPrefix } from "./parse";
import type { SidecarMessage } from "./types";

export interface InboundMessageOptions {
  /** 机器人自身 id（wxid）；未知时用 "self" 兜底，仅作会话键前缀。 */
  selfId: string;
  /** 机器人昵称列表（用于群内 @ 识别）。 */
  selfNicknames: string[];
  /** 机器人最近发出去的消息片段（用于判断别人是否「引用」了自己）。 */
  selfRecentTexts?: string[];
}

/** 别人是否引用了机器人最近的发言：命中一个 >=10 字的片段即算。 */
function quotesSelfText(text: string, recent: string[] | undefined): boolean {
  const body = String(text ?? "").replace(/\s+/g, "");
  for (const r of recent ?? []) {
    const frag = String(r ?? "").replace(/\s+/g, "").slice(0, 30);
    if (frag.length >= 10 && body.includes(frag)) return true;
  }
  return false;
}

/** 把 sidecar 推来的原始消息归一化成通道无关的 InboundMessage。 */
export function toInboundMessage(
  message: SidecarMessage,
  options: InboundMessageOptions,
): InboundMessage {
  const scene = isGroupSession(message.session) ? "group" : "private";
  const text = stripSenderPrefix(message.content).trim();
  const selfId = options.selfId || "self";

  return {
    channel: "wechat",
    messageId: messageIdOf(message),
    scene,
    conversationKey: sessionKey(
      "wechat",
      selfId,
      scene === "group"
        ? { scene: "group", id: message.session }
        : { scene: "private", id: message.senderWxid },
    ),
    selfId,
    sender: {
      id: message.senderWxid,
      nickname: message.senderName ?? "",
    },
    ...(scene === "group" ? { groupId: message.session } : {}),
    text,
    rawType: message.type,
    mentionsSelf: scene === "group" ? mentionsInText(text, options.selfNicknames) : false,
    quotesSelf: scene === "group" ? quotesSelfText(text, options.selfRecentTexts) : false,
    receivedAt: message.createTime,
  };
}
