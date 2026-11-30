/**
 * NapCat shell 日志（只读）：列文件 + 读尾部，返回前逐行脱敏。
 *
 * 掉线诊断只把这些当「证据」展示，不在服务端下结论。
 */
import { readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { HttpError } from "../errors.js";
import { queryOf, sendJson } from "../http.js";
import type { ReadOnlyPaths } from "../paths.js";
import { redactLine } from "../redact.js";
import { readTail } from "../tail.js";
import type { Handler } from "./upstream.js";

/** 只允许普通文件名 + .log，不含任何分隔符。 */
export const LOG_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.log$/;

export function resolveLogFile(paths: ReadOnlyPaths, name: string): string {
  if (!LOG_NAME.test(name)) throw new HttpError(400, "日志文件名不合法");
  const dir = resolve(paths.logDir);
  const file = resolve(dir, name);
  if (!file.startsWith(dir + "\\") && !file.startsWith(dir + "/")) {
    throw new HttpError(400, "日志文件名越界");
  }
  return file;
}

export function logsListRoute(paths: ReadOnlyPaths): Handler {
  return async (_req, res) => {
    const dir = resolve(paths.logDir);
    let files: { name: string; size: number; mtime: string }[] = [];
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || !LOG_NAME.test(entry.name)) continue;
        const info = await stat(join(dir, entry.name));
        files.push({ name: entry.name, size: info.size, mtime: info.mtime.toISOString() });
      }
      files.sort((a, b) => (a.mtime < b.mtime ? 1 : -1));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    sendJson(res, 200, { ok: true, at: new Date().toISOString(), dir, files });
  };
}

export function logsTailRoute(paths: ReadOnlyPaths): Handler {
  return async (req, res) => {
    const query = queryOf(req);
    const name = query.get("file") ?? "";
    const linesRaw = Number(query.get("lines") ?? 100);
    const lines = Number.isInteger(linesRaw) ? Math.min(Math.max(linesRaw, 1), 500) : 100;

    const file = resolveLogFile(paths, name);
    try {
      const tail = await readTail(file, lines);
      sendJson(res, 200, {
        ok: true,
        file: name,
        lines: tail.lines.map((line) => redactLine(line)),
        truncated: tail.truncated,
        size: tail.size,
        mtime: tail.mtime,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        sendJson(res, 404, { ok: false, error: `日志文件不存在：${name}` });
        return;
      }
      throw error;
    }
  };
}