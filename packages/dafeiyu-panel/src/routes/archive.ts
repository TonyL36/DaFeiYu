/**
 * 归档（只读）：列目录 + 读尾部。
 *
 * 路径完全固定：kind 走白名单映射到子目录，文件名必须匹配 `YYYY-MM-DD.md|jsonl`，
 * 不接受任何外部传入的目录或路径片段（U2）。
 */
import { readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { HttpError } from "../errors.js";
import { queryOf, sendJson } from "../http.js";
import type { ReadOnlyPaths } from "../paths.js";
import { redact } from "../redact.js";
import { readTail } from "../tail.js";
import type { Handler } from "./upstream.js";

interface KindSpec {
  dir: string;
  ext: ".md" | ".jsonl";
  label: string;
}

export const ARCHIVE_KINDS: Record<string, KindSpec> = {
  chats_qq: { dir: "chats/qq", ext: ".md", label: "QQ 聊天记录" },
  chats_bilibili: { dir: "chats/bilibili", ext: ".md", label: "B 站私信往来" },
  pushes_qq: { dir: "pushes/qq", ext: ".md", label: "QQ 推送正文" },
  pushes_bilibili: { dir: "pushes/bilibili", ext: ".md", label: "B 站私信推送" },
  reports_bilibili: { dir: "reports/bilibili", ext: ".md", label: "B 站日报快照" },
  sources: { dir: "sources", ext: ".jsonl", label: "搜索结果来源" },
  deliveries: { dir: "deliveries", ext: ".jsonl", label: "投递结果" },
};

const FILE_NAME = /^\d{4}-\d{2}-\d{2}\.(md|jsonl)$/;

function kindOf(raw: string): { key: string; spec: KindSpec } {
  const spec = ARCHIVE_KINDS[raw];
  if (!spec) throw new HttpError(400, `未知归档类型：${raw}（可选：${Object.keys(ARCHIVE_KINDS).join(" / ")}）`);
  return { key: raw, spec };
}

/** 解析并校验「kind + 文件名 → 绝对路径」，任何越界都 400。 */
export function resolveArchiveFile(paths: ReadOnlyPaths, kindRaw: string, fileRaw: string): { spec: KindSpec; file: string } {
  const { spec } = kindOf(kindRaw);
  if (!FILE_NAME.test(fileRaw)) throw new HttpError(400, "文件名必须是 YYYY-MM-DD.md 或 YYYY-MM-DD.jsonl");
  if (!fileRaw.endsWith(spec.ext)) throw new HttpError(400, `该归档类型只接受 ${spec.ext} 文件`);

  const dir = resolve(paths.archiveDir, spec.dir);
  const file = resolve(dir, fileRaw);
  if (!file.startsWith(dir + "\\") && !file.startsWith(dir + "/")) {
    throw new HttpError(400, "文件名越界");
  }
  return { spec, file };
}

export function archiveListRoute(paths: ReadOnlyPaths): Handler {
  return async (req, res) => {
    const query = queryOf(req);
    const kindRaw = query.get("kind");
    const kinds = kindRaw ? [kindOf(kindRaw)] : Object.entries(ARCHIVE_KINDS).map(([key, spec]) => ({ key, spec }));

    const result = [];
    for (const { key, spec } of kinds) {
      const dir = resolve(paths.archiveDir, spec.dir);
      let files: { name: string; size: number; mtime: string }[] = [];
      try {
        const entries = await readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isFile() || !FILE_NAME.test(entry.name)) continue;
          const info = await stat(join(dir, entry.name));
          files.push({ name: entry.name, size: info.size, mtime: info.mtime.toISOString() });
        }
        files.sort((a, b) => (a.name < b.name ? 1 : -1));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      result.push({ kind: key, label: spec.label, dir: spec.dir, files });
    }

    sendJson(res, 200, { ok: true, at: new Date().toISOString(), kinds: result });
  };
}

export function archiveTailRoute(paths: ReadOnlyPaths): Handler {
  return async (req, res) => {
    const query = queryOf(req);
    const kindRaw = query.get("kind") ?? "";
    const fileRaw = query.get("file") ?? "";
    const linesRaw = Number(query.get("lines") ?? 50);
    const lines = Number.isInteger(linesRaw) ? Math.min(Math.max(linesRaw, 1), 200) : 50;

    const { spec, file } = resolveArchiveFile(paths, kindRaw, fileRaw);
    try {
      const tail = await readTail(file, lines);
      sendJson(res, 200, {
        ok: true,
        kind: kindRaw,
        label: spec.label,
        file: fileRaw,
        lines: tail.lines.map((line) => redact(line)),
        truncated: tail.truncated,
        size: tail.size,
        mtime: tail.mtime,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        sendJson(res, 404, { ok: false, error: `归档文件不存在：${fileRaw}` });
        return;
      }
      throw error;
    }
  };
}