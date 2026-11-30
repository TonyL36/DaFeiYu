/**
 * B 站配置写面（设计 §9「B 站」行）——只代理，不落盘。
 *
 * - 白名单外的字段一律 400（`pythonPath / dshBin / headlessProfile / workspace / personaPrompt`
 *   这类路径或提示词字段永不透传，避免把面板变成代码执行入口）。
 * - `autoComment` / `replyToComments` 是对外发言开关，改动必须带 `confirm: true`（R-5/U5）。
 * - 每次改动写审计；面板不缓存配置，B 站以插件为准（单一事实来源）。
 */
import { HttpError } from "../errors.js";
import { readJsonObject } from "../middleware/limits.js";
import type { AuditLog } from "../store/audit.js";
import { readUpstream, replyUpstream, type Handler, type UpstreamResult } from "./upstream.js";

export const BILI_CONFIG_PATH = "/api/bili-duty/config";

type FieldKind = "bool" | "num" | "text" | "list";

/** 面板允许写的字段（与设计 §9 表格一致）。 */
export const BILI_CONFIG_FIELDS: Record<string, FieldKind> = {
  perDay: "num",
  peakValley: "bool",
  noon: "num",
  night: "num",
  autoComment: "bool",
  mentionName: "text",
  dmMode: "text",
  dmUid: "num",
  /** 关注关键词：插件 schema 是 `z.array(z.string())`，**必须传数组**（传字符串会被插件丢弃）。 */
  keywords: "list",
  reportLevel: "text",
  commentPerRound: "num",
  replyToComments: "bool",
  replyPerRound: "num",
  transcribe: "bool",
  asrModel: "text",
  dmWatch: "bool",
  dmWatchMinutes: "num",
  dmReplyPerDay: "num",
  dmOwnerUid: "num",
};

/** 对外发言开关：改动必须二次确认。 */
export const BILI_CONFIG_CONFIRM_FIELDS = ["autoComment", "replyToComments"] as const;

const TEXT_MAX = 120;
/** 关键词数组：最多 50 个词，每个 ≤ 60 字（插件按词搜视频，过长的词没意义）。 */
const LIST_MAX = 50;
const LIST_ITEM_MAX = 60;
const DM_MODES = ["off", "only", "both"];

function assertField(name: string, kind: FieldKind, value: unknown): void {
  if (kind === "bool") {
    if (typeof value !== "boolean") throw new HttpError(400, `${name} 必须是布尔值`);
    return;
  }
  if (kind === "num") {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new HttpError(400, `${name} 必须是非负数字`);
    }
    return;
  }
  if (kind === "list") {
    const bad =
      !Array.isArray(value) ||
      value.length > LIST_MAX ||
      value.some((item) => typeof item !== "string" || item.trim().length === 0 || item.length > LIST_ITEM_MAX);
    if (bad) throw new HttpError(400, `${name} 必须是不超过 ${LIST_MAX} 项的字符串数组（每项 1–${LIST_ITEM_MAX} 字）`);
    return;
  }
  if (typeof value !== "string" || value.length > TEXT_MAX) {
    throw new HttpError(400, `${name} 必须是字符串（≤${TEXT_MAX} 字）`);
  }
  if (name === "dmMode" && !DM_MODES.includes(value)) {
    throw new HttpError(400, `dmMode 只能是：${DM_MODES.join(" / ")}`);
  }
}

type Probe = (target: "dsh", path: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<UpstreamResult>;

export function biliConfigRoute(audit: AuditLog, probe: Probe = readUpstream): Handler {
  return async (req, res) => {
    const body = await readJsonObject(req, 8 * 1024);
    const confirm = body.confirm === true;

    const unknown = Object.keys(body).filter((key) => key !== "confirm" && !(key in BILI_CONFIG_FIELDS));
    if (unknown.length) throw new HttpError(400, `不允许写入的字段：${unknown.join(" / ")}`);

    const patch: Record<string, unknown> = {};
    for (const [name, kind] of Object.entries(BILI_CONFIG_FIELDS)) {
      if (!(name in body)) continue;
      assertField(name, kind, body[name]);
      patch[name] = body[name];
    }
    if (!Object.keys(patch).length) throw new HttpError(400, "没有可写入的字段");

    const sensitive = BILI_CONFIG_CONFIRM_FIELDS.filter((name) => name in patch);
    if (sensitive.length && !confirm) {
      throw new HttpError(400, `改动 ${sensitive.join(" / ")} 会让账号对外发言，必须带 confirm: true`);
    }

    const result = await probe("dsh", BILI_CONFIG_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });

    try {
      await audit.append({
        actor: "owner",
        action: "bili.config.update",
        target: `dsh:${BILI_CONFIG_PATH}`,
        after: { patch, confirm },
        result: result.ok ? "ok" : `reachable=${result.reachable} upstream=${result.upstreamStatus ?? "-"}`,
      });
    } catch (error) {
      console.error("[panel] 审计写入失败：", error);
    }

    replyUpstream(res, result);
  };
}