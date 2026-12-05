/**
 * 格物班心得机制的面板路由（只读归档/配置 + 配置写面）。
 *
 * - GET  /api/gewu/state    归档概要（人数 / 条数 / 已点评数 / 回复开关 / 群号）
 * - GET  /api/gewu/archive  全部心得与点评（按姓名分组后的原始数组）
 * - GET  /api/gewu/config   机制配置（人设 / 群号 / 回复开关 / 模型 / 路由地址）
 * - POST /api/gewu/config   写配置（需 sudo，字段白名单 + 落审计）
 *
 * 真源是 `data/wechat/gewu/` 下的 archive.json 与 config.json（微信适配器与 Python 脚本共用），
 * 面板直接读写该目录，不经过微信控制口。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { HttpError } from "../errors.js";
import { sendJson } from "../http.js";
import { readJsonObject } from "../middleware/limits.js";
import type { AuditLog } from "../store/audit.js";
import { readUpstream, type Handler } from "./upstream.js";
import { wechatControlToken } from "./wechat.js";

interface GewuEntry {
  id: string;
  name: string;
  region?: string;
  day?: string;
  date?: string;
  xinde: string;
  misplaced?: boolean;
  comment: string;
  commentedAt?: string | null;
}

interface GewuArchive {
  group: string;
  chatroom: string;
  total: number;
  commented: number;
  entries: GewuEntry[];
}

interface GewuConfig {
  groupId: string;
  replyEnabled: boolean;
  commentEnabled: boolean;
  routerUrl: string;
  model: string;
  persona: string;
}

const DEFAULT_CONFIG: GewuConfig = {
  groupId: "",
  replyEnabled: false,
  commentEnabled: true,
  routerUrl: "http://127.0.0.1:8787/v1",
  model: "qwen4-max",
  persona: "",
};

function assertBool(name: string, value: unknown): boolean {
  if (typeof value !== "boolean") throw new HttpError(400, `${name} 必须是布尔值`);
  return value;
}

function assertText(name: string, value: unknown, max: number): string {
  if (typeof value !== "string") throw new HttpError(400, `${name} 必须是字符串`);
  const text = value.trim();
  if (!text) throw new HttpError(400, `${name} 不能为空`);
  if (text.length > max) throw new HttpError(400, `${name} 超过 ${max} 字上限`);
  if (/[\u0000-\u001f\u007f]/.test(text)) throw new HttpError(400, `${name} 不能包含控制字符`);
  return text;
}

export interface GewuRoutes {
  state: Handler;
  archive: Handler;
  readConfig: Handler;
  writeConfig: Handler;
  check: Handler;
}

export function gewuRoutes(repoRoot: string, audit: AuditLog): GewuRoutes {
  const root = resolve(repoRoot, "data", "wechat", "gewu");
  const archivePath = resolve(root, "archive.json");
  const configPath = resolve(root, "config.json");

  function loadArchive(): GewuArchive {
    const fallback: GewuArchive = { group: "🏮21 组 73-3格物班", chatroom: "", total: 0, commented: 0, entries: [] };
    try {
      const raw = JSON.parse(readFileSync(archivePath, "utf-8")) as GewuArchive;
      if (!Array.isArray(raw.entries)) return fallback;
      return raw;
    } catch {
      return fallback;
    }
  }

  function loadConfig(): GewuConfig {
    try {
      return { ...DEFAULT_CONFIG, ...(JSON.parse(readFileSync(configPath, "utf-8")) as Partial<GewuConfig>) };
    } catch {
      return DEFAULT_CONFIG;
    }
  }

  function saveConfig(config: GewuConfig): void {
    mkdirSync(root, { recursive: true });
    writeFileSync(configPath, JSON.stringify(config, null, 2), "utf-8");
  }

  const state: Handler = async (_req, res) => {
    const archive = loadArchive();
    const config = loadConfig();
    const names = [...new Set(archive.entries.map((e) => e.name))];
    sendJson(res, 200, {
      ok: true,
      group: archive.group,
      chatroom: archive.chatroom,
      total: archive.entries.length,
      commented: archive.commented,
      names,
      config: {
        groupId: config.groupId,
        replyEnabled: config.replyEnabled,
        commentEnabled: config.commentEnabled,
        model: config.model,
        routerUrl: config.routerUrl,
      },
    });
  };

  const archive: Handler = async (_req, res) => {
    sendJson(res, 200, loadArchive());
  };

  const readConfig: Handler = async (_req, res) => {
    sendJson(res, 200, { ok: true, config: loadConfig() });
  };

  const writeConfig: Handler = async (req, res) => {
    const body = await readJsonObject(req, 32 * 1024);
    const allowed = ["groupId", "replyEnabled", "commentEnabled", "model", "routerUrl", "persona"];
    const unknown = Object.keys(body).filter((key) => !allowed.includes(key));
    if (unknown.length) throw new HttpError(400, `不允许写入的字段：${unknown.join(" / ")}`);

    const before = loadConfig();
    const patch: Partial<GewuConfig> = {};
    if ("groupId" in body) patch.groupId = assertText("groupId", body.groupId, 64);
    if ("replyEnabled" in body) patch.replyEnabled = assertBool("replyEnabled", body.replyEnabled);
    if ("commentEnabled" in body) patch.commentEnabled = assertBool("commentEnabled", body.commentEnabled);
    if ("model" in body) patch.model = assertText("model", body.model, 64);
    if ("routerUrl" in body) {
      const url = assertText("routerUrl", body.routerUrl, 200);
      if (!/^https?:\/\//.test(url)) throw new HttpError(400, "routerUrl 必须以 http:// 或 https:// 开头");
      patch.routerUrl = url;
    }
    if ("persona" in body) patch.persona = assertText("persona", body.persona, 4_000);
    if (!Object.keys(patch).length) throw new HttpError(400, "没有可写入的字段");

    const next = { ...before, ...patch };
    saveConfig(next);

    try {
      await audit.append({
        actor: "owner",
        action: "gewu.config.update",
        target: "gewu:config.json",
        before,
        after: next,
        result: "ok",
      });
    } catch (error) {
      console.error("[panel] 审计写入失败：", error);
    }
    sendJson(res, 200, { ok: true, config: next });
  };

  const check: Handler = async (_req, res) => {
    const token = wechatControlToken();
    if (!token) {
      sendJson(res, 200, {
        ok: false,
        scanned: 0,
        archived: 0,
        details: [],
        error: "面板未配置 DAFEIYU_WECHAT_CONTROL_TOKEN，无法查漏",
      });
      return;
    }
    const result = await readUpstream("wechat", "/internal/gewu/check", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Control-Token": token },
      body: "{}",
      timeoutMs: 180_000,
    });
    await audit.append({
      actor: "owner",
      action: "gewu.check",
      target: "gewu:check",
      result: result.ok ? "ok" : `reachable=${result.reachable} upstream=${result.upstreamStatus ?? "-"}`,
    }).catch((error: unknown) => console.error("[panel] 审计写入失败：", error));
    if (!result.reachable || !result.ok) {
      sendJson(res, 200, {
        ok: false,
        scanned: 0,
        archived: 0,
        details: [],
        error: result.error ?? `微信控制口返回 HTTP ${result.upstreamStatus ?? "-"}`,
      });
      return;
    }
    sendJson(res, 200, result.data ?? { ok: true, scanned: 0, archived: 0, details: [] });
  };

  return { state, archive, readConfig, writeConfig, check };
}

export type { GewuEntry };
