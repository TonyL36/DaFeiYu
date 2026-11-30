/**
 * 读文件尾部 N 行（只读，不整文件加载）。
 *
 * 大文件（日志、聊天归档）只读取末尾一段，避免把整份文件拉进内存。
 */
import { open, stat } from "node:fs/promises";

export const TAIL_MAX_BYTES = 256 * 1024;

export interface TailResult {
  lines: string[];
  /** 是否因为只看尾部而丢掉了更早的内容 */
  truncated: boolean;
  size: number;
  mtime: string;
}

export async function readTail(file: string, lineCount: number, maxBytes = TAIL_MAX_BYTES): Promise<TailResult> {
  const info = await stat(file);
  const length = info.size;
  const start = Math.max(0, length - maxBytes);
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(length - start);
    await handle.read(buffer, 0, buffer.length, start);
    const all = buffer.toString("utf8").split(/\r?\n/);
    // 从中间截断时，第一行可能是半行，丢掉
    if (start > 0) all.shift();
    if (all.length && all[all.length - 1] === "") all.pop();
    const lines = all.slice(-lineCount);
    return {
      lines,
      truncated: start > 0 || all.length > lines.length,
      size: length,
      mtime: info.mtime.toISOString(),
    };
  } finally {
    await handle.close();
  }
}