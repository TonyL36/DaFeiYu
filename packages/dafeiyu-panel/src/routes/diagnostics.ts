/**
 * QQ 掉线证据（只读聚合）：控制口探针状态 + 最新日志尾部。
 *
 * 只给证据，不下结论：面板不判断「为什么掉线」，也不触发任何恢复动作（C15）。
 */
import { readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { sendJson } from "../http.js";
import type { ReadOnlyPaths } from "../paths.js";
import { redactLine } from "../redact.js";
import { readTail } from "../tail.js";
import { LOG_NAME } from "./logs.js";
import { readQQState } from "./qq.js";
import type { Handler } from "./upstream.js";

const DIAG_LINES = 40;

interface LatestLog {
  file: string | null;
  lines: string[];
  truncated?: boolean;
  size?: number;
  mtime?: string;
  error?: string;
}

/** 取 mtime 最新的 .log 及其尾部若干行；目录/文件缺失如实返回，不抛错。 */
export async function latestLogTail(logDir: string, lines: number): Promise<LatestLog> {
  const dir = resolve(logDir);
  let files: { name: string; mtimeMs: number }[] = [];
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !LOG_NAME.test(entry.name)) continue;
      const info = await stat(join(dir, entry.name));
      files.push({ name: entry.name, mtimeMs: info.mtimeMs });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { file: null, lines: [], error: "日志目录不存在" };
    }
    throw error;
  }

  if (!files.length) return { file: null, lines: [], error: "日志目录下没有 .log 文件" };

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const latest = files[0];
  const tail = await readTail(join(dir, latest.name), lines);
  return {
    file: latest.name,
    lines: tail.lines.map((line) => redactLine(line)),
    truncated: tail.truncated,
    size: tail.size,
    mtime: tail.mtime,
  };
}

export function qqDiagnosticsRoute(paths: ReadOnlyPaths): Handler {
  return async (_req, res) => {
    const [state, log] = await Promise.all([readQQState(), latestLogTail(paths.logDir, DIAG_LINES)]);
    sendJson(res, 200, {
      ok: true,
      at: new Date().toISOString(),
      state,
      log,
      note: "仅呈现探针与日志原文（已脱敏）；掉线原因请结合证据自行判断，面板不生成结论、不自动处置",
    });
  };
}