/** Minimal OneBot v11 type definitions used by the adapter. */

export type PostType = "message" | "notice" | "request" | "meta_event";

export interface OneBotEvent {
  time: number;
  self_id: number;
  post_type: PostType;
  [key: string]: unknown;
}

export interface MessageSegment {
  type: string;
  data: Record<string, unknown>;
}

export interface MessageEvent extends OneBotEvent {
  post_type: "message";
  message_type: "private" | "group";
  sub_type?: string;
  message_id: number;
  user_id: number;
  message: MessageSegment[] | string;
  raw_message: string;
  font?: number;
  sender?: {
    user_id: number;
    nickname?: string;
    card?: string;
    role?: string;
  };
  group_id?: number;
}

export interface PrivateMessageEvent extends MessageEvent {
  message_type: "private";
}

export interface GroupMessageEvent extends MessageEvent {
  message_type: "group";
  group_id: number;
}

export function isMessageEvent(e: OneBotEvent): e is MessageEvent {
  return e.post_type === "message";
}

export function isPrivateMessage(e: MessageEvent): e is PrivateMessageEvent {
  return e.message_type === "private";
}

export function isGroupMessage(e: MessageEvent): e is GroupMessageEvent {
  return e.message_type === "group";
}

/** Extract plain text from a OneBot message (array of segments or CQ string). */
export function extractText(message: MessageSegment[] | string): string {
  if (typeof message === "string") return message;
  const parts: string[] = [];
  for (const seg of message) {
    if (seg.type === "text") parts.push(String(seg.data.text ?? ""));
    // ignore images, faces, at, etc. for now
  }
  return parts.join("");
}

/** Build a text-only reply message segment. */
export function textSegment(text: string): MessageSegment {
  return { type: "text", data: { text } };
}
