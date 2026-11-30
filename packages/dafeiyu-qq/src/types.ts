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

/** One image the user sent (NapCat fills `url` for remote images). */
export interface ImageRef {
  /** Remote URL, when the platform provides one. */
  url?: string;
  /** Local file path / filename, when the platform provides one. */
  file?: string;
  /** NapCat 图片子类型：1 = QQ 表情/动画表情（表情包），0/缺省 = 普通图片。 */
  subType?: number;
  /** 表情包自带的说明文字（部分场景 NapCat 会带 summary）。 */
  summary?: string;
}

/** 是否是表情/动画表情（表情包）：sub_type=1，或带非空 summary。 */
export function isStickerImage(img: ImageRef): boolean {
  return img.subType === 1 || (typeof img.summary === "string" && img.summary.length > 0);
}

/**
 * Extract images from a OneBot message, keeping sticker metadata (`sub_type` /
 * `summary`). Used to acknowledge that a picture arrived and to tell a 表情包
 * apart from a content image — actual reading requires a vision-capable model.
 */
export function extractImages(message: MessageSegment[] | string): ImageRef[] {
  if (typeof message === "string") {
    const out: ImageRef[] = [];
    const re = /\[CQ:image,[^\]]*\]/g;
    for (const m of message.match(re) ?? []) {
      const url = /url=([^,\]]+)/.exec(m)?.[1];
      const file = /file=([^,\]]+)/.exec(m)?.[1];
      const subTypeRaw = /sub_type=(\d+)/.exec(m)?.[1];
      const summary = /summary=([^,\]]*)/.exec(m)?.[1];
      out.push({
        url,
        file,
        subType: subTypeRaw === undefined ? undefined : Number(subTypeRaw),
        summary: summary || undefined,
      });
    }
    return out;
  }
  const out: ImageRef[] = [];
  for (const seg of message) {
    if (seg.type !== "image") continue;
    const url = seg.data.url ? String(seg.data.url) : undefined;
    const file = seg.data.file ? String(seg.data.file) : undefined;
    const rawSubType = seg.data.sub_type;
    const subType =
      rawSubType === undefined || rawSubType === null || rawSubType === "" ? undefined : Number(rawSubType);
    const summary = seg.data.summary ? String(seg.data.summary) : undefined;
    out.push({ url, file, subType, summary });
  }
  return out;
}

/** Extract all @-mentioned QQ numbers from a OneBot message. */
export function extractAt(message: MessageSegment[] | string): number[] {
  if (typeof message === "string") {
    const out: number[] = [];
    const re = /\[CQ:at,qq=(\d+)\]/g;
    for (const m of message.match(re) ?? []) {
      const qq = /qq=(\d+)/.exec(m)?.[1];
      if (qq) out.push(Number(qq));
    }
    return out;
  }
  const out: number[] = [];
  for (const seg of message) {
    if (seg.type !== "at") continue;
    const qq = seg.data.qq;
    if (qq !== undefined && qq !== null && String(qq) !== "all") {
      const n = Number(qq);
      if (!Number.isNaN(n)) out.push(n);
    }
  }
  return out;
}

/** Build a text-only reply message segment. */
export function textSegment(text: string): MessageSegment {
  return { type: "text", data: { text } };
}
