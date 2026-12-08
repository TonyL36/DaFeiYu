/**
 * 会话导出（QQ / 微信）：逐字记录 + 长期摘要 + 分段摘要 + 小本本。
 *
 *   GET /api/export/conversation?channel=qq|wechat&key=<编码会话键>&format=json|md
 *   GET /api/export/all?channel=qq|wechat|both&format=json|md
 *
 * 只读、不进 sudo；数据源与会话页一致（`data/memory/{qq,wechat}`）。
 * 导出内容先过 `redact`（令牌/密钥/本机路径），和面板详情同口径。
 */
import type { ReadOnlyPaths } from "../paths.js";
import { redact } from "../redact.js";
import { HttpError } from "../errors.js";
import {
  listConversationKeys,
  loadConversation,
  type ConversationChannel,
  type ConversationSnapshot,
} from "./conversations.js";
import type { Handler } from "./upstream.js";

export type ExportFormat = "json" | "md";
export type ExportChannel = ConversationChannel | "both";

const CHANNEL_LABEL: Record<ExportChannel, string> = { qq: "QQ", wechat: "微信", both: "QQ + 微信" };

/** 导出结构（JSON 用；md 用同一份快照渲染）。 */
export interface ExportDocument {
  generator: "dafeiyu-panel";
  exportedAt: string;
  channel: ExportChannel;
  count: number;
  conversations: ConversationSnapshot[];
}

function queryOf(req: Parameters<Handler>[0]): URLSearchParams {
  const raw = req.url ?? "";
  const index = raw.indexOf("?");
  return new URLSearchParams(index === -1 ? "" : raw.slice(index + 1));
}

function parseChannel(raw: string | null, allowBoth: boolean): ExportChannel {
  const value = String(raw ?? "").trim().toLowerCase();
  if (value === "wechat") return "wechat";
  if (value === "qq") return "qq";
  if (allowBoth && value === "both") return "both";
  if (allowBoth && !value) return "both";
  if (!value) return "qq";
  throw new HttpError(400, `channel 只支持 ${allowBoth ? "qq / wechat / both" : "qq / wechat"}，收到 ${value}`);
}

function parseFormat(raw: string | null): ExportFormat {
  const value = String(raw ?? "").trim().toLowerCase();
  if (!value || value === "json") return "json";
  if (value === "md" || value === "markdown") return "md";
  throw new HttpError(400, `format 只支持 json / md，收到 ${value}`);
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** 本地时间（服务器时区）`YYYY-MM-DD HH:mm`；无效值回退 `-`。 */
export function fmtExportTime(value: number | string): string {
  const date = typeof value === "number" ? new Date(value) : new Date(value);
  if (!Number.isFinite(date.getTime())) return "-";
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(
    date.getMinutes(),
  )}`;
}

function safeName(value: string): string {
  const cleaned = value.replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "");
  return (cleaned || "conversation").slice(0, 60);
}

/** 文件名：ASCII，避免各浏览器对 Content-Disposition 中文名的兼容问题。 */
export function exportFileName(channel: ExportChannel, key: string | null, format: ExportFormat): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 13).replace("T", "-");
  const suffix = key ? safeName(key) : "all";
  return `dafeiyu-${channel}-${suffix}-${stamp}.${format === "md" ? "md" : "json"}`;
}

/** 脱敏后的快照（不修改入参）。 */
export function redactSnapshot(snapshot: ConversationSnapshot): ConversationSnapshot {
  return {
    ...snapshot,
    messages: snapshot.messages.map((m) => ({ ...m, content: redact(m.content) })),
    summary: redact(snapshot.summary),
    segments: snapshot.segments.map((s) => ({ ...s, text: redact(s.text) })),
    notebook: snapshot.notebook.map((item) => ({
      ...item,
      text: redact(item.text),
      quote: redact(item.quote),
    })),
  };
}

/** 单个会话的 Markdown 段（供「全部」拼接）。 */
export function renderConversationMarkdown(snapshot: ConversationSnapshot, channel: ExportChannel): string {
  const scope = snapshot.scope;
  const kind =
    scope.groupId && scope.userId
      ? "群内单人（旧版键）"
      : scope.groupId
        ? "群聊"
        : scope.userId
          ? "私聊"
          : "未知会话";
  const name = snapshot.displayName ? `${snapshot.displayName}（${kind}）` : kind;
  const lines: string[] = [];
  lines.push(`## ${name}`);
  lines.push("");
  lines.push(`- 会话键：\`${snapshot.key}\``);
  if (snapshot.updatedAt) lines.push(`- 最近更新：${fmtExportTime(snapshot.updatedAt)}`);
  lines.push(
    `- 逐字 ${snapshot.messages.length} 条 · 分段摘要 ${snapshot.segments.length} 条 · 长期摘要 ${
      snapshot.summary ? "有" : "无"
    } · 小本本 ${snapshot.notebook.length} 条（${CHANNEL_LABEL[channel]}）`,
  );
  lines.push("");
  lines.push("### 长期记忆摘要");
  lines.push("");
  lines.push(snapshot.summary || "（还没有长期摘要）");
  lines.push("");
  if (snapshot.segments.length) {
    lines.push("### 分段摘要");
    lines.push("");
    for (const seg of snapshot.segments) {
      const span =
        seg.fromAt && seg.toAt ? `${fmtExportTime(seg.fromAt)} ~ ${fmtExportTime(seg.toAt)}` : fmtExportTime(seg.at);
      lines.push(`- **${span}**：${seg.text}`);
    }
    lines.push("");
  }
  if (snapshot.notebook.length) {
    lines.push("### 小本本");
    lines.push("");
    for (const item of snapshot.notebook) {
      const status = item.status === "done" ? "已办" : "未办";
      const quote = item.quote ? `（原话：${item.quote}）` : "";
      lines.push(`- [${item.date || "无日期"}][${status}] ${item.text}${quote}`);
    }
    lines.push("");
  }
  lines.push("### 逐字记录");
  lines.push("");
  if (!snapshot.messages.length) {
    lines.push("（没有逐字记录：可能已过保留期）");
  } else {
    for (const message of snapshot.messages) {
      const who = message.role === "assistant" ? "大肥鱼" : "对方";
      lines.push(`- **${fmtExportTime(message.at)} · ${who}**：${message.content.replace(/\r?\n/g, " ")}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

/** 整份 Markdown（单个或全部）。 */
export function renderExportMarkdown(document: ExportDocument): string {
  const head: string[] = [];
  head.push(`# 大肥鱼 · 聊天记录与记忆导出（${CHANNEL_LABEL[document.channel]}）`);
  head.push("");
  head.push(`- 导出时间：${fmtExportTime(document.exportedAt)}`);
  head.push(`- 会话数：${document.count}`);
  head.push(`- 说明：逐字记录按保留期导出；长期摘要永久；内容已脱敏。`);
  head.push("");
  if (!document.conversations.length) {
    head.push("（没有可导出的会话）");
    return head.join("\n");
  }
  head.push("## 目录");
  head.push("");
  for (const snapshot of document.conversations) {
    head.push(`- ${snapshot.displayName ?? snapshot.scope.userId ?? snapshot.scope.groupId ?? snapshot.key}`);
  }
  head.push("");
  const body = document.conversations
    .map((snapshot) => renderConversationMarkdown(snapshot, document.channel))
    .join("\n---\n\n");
  return `${head.join("\n")}\n${body}`;
}

function sendDownload(res: Parameters<Handler>[1], body: string, fileName: string, format: ExportFormat): void {
  res.writeHead(200, {
    "Content-Type": format === "md" ? "text/markdown; charset=utf-8" : "application/json; charset=utf-8",
    "Content-Disposition": `attachment; filename="${fileName}"`,
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

export interface ExportRoutes {
  conversation: Handler;
  all: Handler;
}

async function collect(
  paths: ReadOnlyPaths,
  channel: ExportChannel,
  relationsFile?: string,
): Promise<ConversationSnapshot[]> {
  const channels: ConversationChannel[] = channel === "both" ? ["qq", "wechat"] : [channel];
  const out: ConversationSnapshot[] = [];
  for (const item of channels) {
    const keys = await listConversationKeys(paths, item);
    for (const key of keys) {
      const snapshot = await loadConversation(paths, key, item, relationsFile);
      if (snapshot) out.push(redactSnapshot(snapshot));
    }
  }
  out.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  return out;
}

export function exportRoutes(paths: ReadOnlyPaths, relationsFile?: string): ExportRoutes {
  const conversation: Handler = async (req, res) => {
    const query = queryOf(req);
    const channel = parseChannel(query.get("channel"), false) as ConversationChannel;
    const format = parseFormat(query.get("format"));
    const key = String(query.get("key") ?? "").trim();
    if (!key) throw new HttpError(400, "缺少 key（会话键）");
    const snapshot = await loadConversation(paths, key, channel, relationsFile);
    if (!snapshot) throw new HttpError(404, "会话不存在或已过期");
    const document: ExportDocument = {
      generator: "dafeiyu-panel",
      exportedAt: new Date().toISOString(),
      channel,
      count: 1,
      conversations: [redactSnapshot(snapshot)],
    };
    const body = format === "md" ? renderExportMarkdown(document) : JSON.stringify(document, null, 2);
    sendDownload(res, body, exportFileName(channel, key, format), format);
  };

  const all: Handler = async (req, res) => {
    const query = queryOf(req);
    const channel = parseChannel(query.get("channel"), true);
    const format = parseFormat(query.get("format"));
    const conversations = await collect(paths, channel, relationsFile);
    const document: ExportDocument = {
      generator: "dafeiyu-panel",
      exportedAt: new Date().toISOString(),
      channel,
      count: conversations.length,
      conversations,
    };
    const body = format === "md" ? renderExportMarkdown(document) : JSON.stringify(document, null, 2);
    sendDownload(res, body, exportFileName(channel, null, format), format);
  };

  return { conversation, all };
}
