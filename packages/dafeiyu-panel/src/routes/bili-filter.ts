/**
 * B 站「低价值视频筛选」配置读写。
 *
 * 真源是 `.dsh/bili-duty/config.json`（插件同一份配置）。宿主在 MCP 搜索结果里
 * 直接读这些字段做确定性过滤，不靠值班模型自觉；面板只负责受控改写并落审计。
 *
 * - GET  /api/bili/filter    读当前筛选配置（含默认值补全）
 * - POST /api/bili/filter    写筛选配置（需 sudo，字段白名单 + 审计）
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { PanelConfig } from "../config.js";
import { HttpError } from "../errors.js";
import { sendJson } from "../http.js";
import { readJsonObject } from "../middleware/limits.js";
import type { AuditLog } from "../store/audit.js";
import type { Handler } from "./upstream.js";

export interface BiliFilterConfig {
  filterEnabled: boolean;
  minPlay: number;
  minComments: number;
  dropMode: "both" | "either";
  minDurationSec: number;
  maxDurationMin: number;
  deepMinSec: number;
  deepMinPlay: number;
}

export const DEFAULT_BILI_FILTER: BiliFilterConfig = {
  filterEnabled: true,
  minPlay: 1000,
  minComments: 10,
  dropMode: "either",
  minDurationSec: 30,
  maxDurationMin: 60,
  deepMinSec: 180,
  deepMinPlay: 1000,
};

const FILTER_KEYS = Object.keys(DEFAULT_BILI_FILTER) as Array<keyof BiliFilterConfig>;

function numberIn(name: string, value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new HttpError(400, `${name} 必须是 ${min}–${max} 的数字`);
  }
  return value;
}

function normalize(raw: Record<string, unknown>): BiliFilterConfig {
  const out = { ...DEFAULT_BILI_FILTER };
  if (typeof raw.filterEnabled === "boolean") out.filterEnabled = raw.filterEnabled;
  if (typeof raw.minPlay === "number" && Number.isFinite(raw.minPlay)) out.minPlay = Math.max(0, Math.min(raw.minPlay, 100000));
  if (typeof raw.minComments === "number" && Number.isFinite(raw.minComments)) out.minComments = Math.max(0, Math.min(raw.minComments, 100000));
  if (raw.dropMode === "both" || raw.dropMode === "either") out.dropMode = raw.dropMode;
  if (typeof raw.minDurationSec === "number" && Number.isFinite(raw.minDurationSec)) out.minDurationSec = Math.max(0, Math.min(raw.minDurationSec, 3600));
  if (typeof raw.maxDurationMin === "number" && Number.isFinite(raw.maxDurationMin)) out.maxDurationMin = Math.max(1, Math.min(raw.maxDurationMin, 600));
  if (typeof raw.deepMinSec === "number" && Number.isFinite(raw.deepMinSec)) out.deepMinSec = Math.max(0, Math.min(raw.deepMinSec, 3600));
  if (typeof raw.deepMinPlay === "number" && Number.isFinite(raw.deepMinPlay)) out.deepMinPlay = Math.max(0, Math.min(raw.deepMinPlay, 100000));
  return out;
}

export interface BiliFilterRoutes {
  read: Handler;
  write: Handler;
}

export function biliFilterRoutes(config: PanelConfig, audit: AuditLog): BiliFilterRoutes {
  const configPath = resolve(config.repoRoot, ".dsh", "bili-duty", "config.json");

  function readRaw(): Record<string, unknown> {
    try {
      const value = JSON.parse(readFileSync(configPath, "utf-8")) as unknown;
      return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }

  const current = (): BiliFilterConfig => normalize(readRaw());

  const read: Handler = async (_req, res) => {
    sendJson(res, 200, { ok: true, config: current(), defaults: DEFAULT_BILI_FILTER, path: configPath });
  };

  const write: Handler = async (req, res) => {
    const body = await readJsonObject(req, 8 * 1024);
    const unknown = Object.keys(body).filter((key) => !FILTER_KEYS.includes(key as keyof BiliFilterConfig));
    if (unknown.length) throw new HttpError(400, `不允许写入的字段：${unknown.join(" / ")}`);

    const before = current();
    const patch: Partial<BiliFilterConfig> = {};
    if ("filterEnabled" in body) {
      if (typeof body.filterEnabled !== "boolean") throw new HttpError(400, "filterEnabled 必须是布尔值");
      patch.filterEnabled = body.filterEnabled;
    }
    if ("minPlay" in body) patch.minPlay = numberIn("minPlay", body.minPlay, 0, 100000);
    if ("minComments" in body) patch.minComments = numberIn("minComments", body.minComments, 0, 100000);
    if ("dropMode" in body) {
      if (body.dropMode !== "both" && body.dropMode !== "either") throw new HttpError(400, "dropMode 只能是 both / either");
      patch.dropMode = body.dropMode;
    }
    if ("minDurationSec" in body) patch.minDurationSec = numberIn("minDurationSec", body.minDurationSec, 0, 3600);
    if ("maxDurationMin" in body) patch.maxDurationMin = numberIn("maxDurationMin", body.maxDurationMin, 1, 600);
    if ("deepMinSec" in body) patch.deepMinSec = numberIn("deepMinSec", body.deepMinSec, 0, 3600);
    if ("deepMinPlay" in body) patch.deepMinPlay = numberIn("deepMinPlay", body.deepMinPlay, 0, 100000);
    if (!Object.keys(patch).length) throw new HttpError(400, "没有可写入的字段");

    const next = { ...before, ...patch };
    const raw = readRaw();
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ ...raw, ...next }, null, 2), "utf-8");

    try {
      await audit.append({
        actor: "owner",
        action: "bili.filter.update",
        target: `file:${configPath}`,
        before,
        after: next,
        result: "ok",
      });
    } catch (error) {
      console.error("[panel] 审计写入失败：", error);
    }
    sendJson(res, 200, { ok: true, config: next });
  };

  return { read, write };
}
