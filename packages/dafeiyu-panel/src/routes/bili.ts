/**
 * B 站值班（只读）。
 *
 * - status / report：代理 dsh-bili-scroll 挂在 DSH Web(3080) 的 `/api/bili-duty/*`（回环零 token）；
 * - watched：直读插件归档 `digest/<月>.md`，**不走** `/api/bili-duty/watched`。
 *   2026-11-29 实测：那个接口只解析 `seen.md` 里 `| 日期 | BV | 标题 | UP | 状态 |` 的表格行，
 *   而值班章程让它写的是归档里的 `日期 · BV · 标题 · UP · 结论 · 链接` 行 ⇒ 该接口恒返回 0 行。
 *   面板改读同一份归档原文（插件自己留着「以后回头翻」的那份）：只读、不落盘、不改配置。
 */
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { PanelConfig } from "../config.js";
import { queryOf, sendJson } from "../http.js";
import { readUpstream, replyUpstream, type Handler } from "./upstream.js";

const STATUS_PATH = "/api/bili-duty/status";
const REPORT_PATH = "/api/bili-duty/report";

/** 日报只认 `YYYY-MM-DD` 的 day 参数，其余一律丢弃（不接受任意透传）。 */
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export const handleBiliStatus: Handler = async (_req, res) => {
  replyUpstream(res, await readUpstream("dsh", STATUS_PATH));
};

/** 日报正文（默认今天，可指定某天）。 */
export const handleBiliReport: Handler = async (req, res) => {
  const day = queryOf(req).get("day") ?? "";
  const query = DAY.test(day) ? `?day=${day}` : "";
  replyUpstream(res, await readUpstream("dsh", REPORT_PATH + query));
};

/** 归档里的一行（字段与插件 `/watched` 的行同形，前端只按这些渲染）。 */
export interface WatchedRow {
  day: string;
  bvid: string;
  title: string;
  up: string;
  /** 原始结论串，如 `挑中（值得看）：…`。 */
  status: string;
  picked: boolean;
  /** 括号里的档位，没有就是空串。 */
  tier: string;
  /** 结论冒号后面的理由。 */
  why: string;
  url: string;
}

const DIGEST_LINE = /^(\d{4}-\d{2}-\d{2})\s*·\s*(BV[0-9A-Za-z]{6,12})\s*·\s*(.+)$/;
const TRAILING_URL = /\s*·\s*(https?:\/\/\S+)\s*$/;
const CONCLUSION = /^(挑中|跳过|跳了|没挑)(?:（([^）]*)）)?\s*[:：]?\s*([\s\S]*)$/;
const SKIPPED = /^(跳过|跳了|没挑)/;

/**
 * 解析归档正文。认不出「挑中/跳过」的行**不猜**：直接丢（宁可少一条，不显示半条错行）；
 * 同一天同一个 BV 只留第一条。
 */
export function parseDigest(text: string): WatchedRow[] {
  const rows: WatchedRow[] = [];
  const seen = new Set<string>();
  for (const raw of text.split(/\r?\n/)) {
    const hit = DIGEST_LINE.exec(raw.trim());
    if (!hit) continue;
    const [, day, bvid] = hit;
    let rest = hit[3];
    const url = TRAILING_URL.exec(rest);
    if (url) rest = rest.slice(0, url.index);
    const segments = rest.split(/\s+·\s+/);
    const conclusion = segments[segments.length - 1] ?? "";
    const status = CONCLUSION.exec(conclusion);
    if (!status) continue;
    const key = `${bvid}@${day}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // 标题里可能带「 · 」⇒ 最后一段是结论、倒数第二段是 UP，剩下的都算标题。
    const head = segments.slice(0, -1);
    rows.push({
      day,
      bvid,
      title: (head.length > 1 ? head.slice(0, -1) : head).join(" · "),
      up: head.length > 1 ? head[head.length - 1] : "",
      status: conclusion,
      picked: !SKIPPED.test(status[1]),
      tier: status[2] ?? "",
      why: (status[3] ?? "").trim(),
      url: url ? url[1] : `https://www.bilibili.com/video/${bvid}`,
    });
  }
  rows.sort((a, b) => (a.day === b.day ? Number(b.picked) - Number(a.picked) : a.day < b.day ? 1 : -1));
  return rows;
}

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const DEFAULT_LIMIT = 60;
const MAX_LIMIT = 200;

/** 本地当月 `YYYY-MM`（归档按月分文件）。 */
export function localMonth(now = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

/** 归档目录：`.dsh/bili-duty/digest`（与人设副本同源，见 store/persona.ts）。 */
export function digestDir(config: PanelConfig): string {
  return resolve(config.repoRoot, ".dsh", "bili-duty", "digest");
}

/** B站自己的小本本（只属于 B站，和 QQ/微信 的 notebook 完全隔离）。 */
export function biliNotebookFile(config: PanelConfig): string {
  return resolve(config.repoRoot, ".dsh", "bili-duty", "notebook.md");
}

/** 只读返回 B站小本本原文；文件不存在不是错误，是「还没记过」。 */
export function biliNotebookRoute(config: PanelConfig): Handler {
  return async (_req, res) => {
    const at = new Date().toISOString();
    try {
      const text = await readFile(biliNotebookFile(config), "utf8");
      sendJson(res, 200, { ok: true, at, path: biliNotebookFile(config), exists: true, text });
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
      if (!missing) {
        sendJson(res, 200, {
          ok: false,
          at,
          path: biliNotebookFile(config),
          exists: false,
          error: `读 B站小本本失败：${error instanceof Error ? error.message : String(error)}`,
          text: "",
        });
        return;
      }
      sendJson(res, 200, { ok: true, at, path: biliNotebookFile(config), exists: false, text: "" });
    }
  };
}

/**
 * 它刷过的视频：读插件归档（默认当月，`month=YYYY-MM` 可指定；只认 `limit` / `offset`）。
 * 归档不存在不是错误，是「这个月还没跑过」——如实上报，前端按状态渲染。
 */
export function biliWatchedRoute(config: PanelConfig): Handler {
  return async (req, res) => {
    const params = queryOf(req);
    const monthParam = params.get("month") ?? "";
    const month = MONTH.test(monthParam) ? monthParam : localMonth();
    const limitRaw = Number(params.get("limit"));
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(MAX_LIMIT, Math.floor(limitRaw)) : DEFAULT_LIMIT;
    const offsetRaw = Number(params.get("offset"));
    const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? Math.floor(offsetRaw) : 0;

    const at = new Date().toISOString();
    let text: string;
    try {
      text = await readFile(resolve(digestDir(config), `${month}.md`), "utf8");
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
      const dirExists = missing
        ? await stat(digestDir(config)).then(() => true, () => false)
        : true;
      sendJson(res, 200, {
        ok: false,
        reachable: dirExists,
        error: missing
          ? dirExists
            ? `${month} 的归档还没生成（这个月还没跑过一轮）`
            : "还没建归档目录（插件没跑过一轮，或没开归档）"
          : `读归档失败：${error instanceof Error ? error.message : String(error)}`,
        at,
      });
      return;
    }

    const rows = parseDigest(text);
    sendJson(res, 200, {
      ok: true,
      reachable: true,
      data: { month, total: rows.length, offset, limit, rows: rows.slice(offset, offset + limit) },
      at,
    });
  };
}
