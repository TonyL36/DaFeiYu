/**
 * 风格写面（设计 §9「风格」行）。
 *
 * - GET/PUT /api/style/global               全局设置（preset + 四滑杆 + note）
 * - GET/PUT /api/style/target/:kind/:id     按目标覆盖；群内单人用 ?user=<uid>
 *
 * 只写 data/panel 下的固定文件；字段白名单由 normalizeStylePatch 把关（未知字段 400）。
 * 每次写入都落审计（before/after），便于回看「谁在什么时候把语气改成了什么样」。
 */
import { HttpError } from "../errors.js";
import { sendJson } from "../http.js";
import { readJsonObject } from "../middleware/limits.js";
import type { PanelConfig } from "../config.js";
import type { AuditLog } from "../store/audit.js";
import {
  applyStylePatch,
  DEFAULT_SETTINGS,
  NOTE_MAX,
  normalizeProfileKey,
  normalizeStylePatch,
  PRESETS,
  PRESET_DEFAULTS,
  readProfiles,
  readSettings,
  writeProfiles,
  writeSettings,
  type StylePatch,
  type StyleSettings,
} from "../store/settings.js";
import type { Handler } from "./upstream.js";

/**
 * `/api/style/target/{user|group}/{id}`；群内单人另带 `?user=<uid>`。
 * id 放宽到可含 `@`/`.`/`-`/`_`，以便承载微信 wxid / 群 id（`xxx@chatroom`）；
 * 微信目标须带 `?channel=wechat`，缺省（含纯数字）一律按 QQ 解释。
 */
export const STYLE_TARGET_PATTERN = /^\/api\/style\/target\/(user|group)\/([A-Za-z0-9_@.\-]{1,64})$/;

const SLIDERS = ["tsundere", "kindness", "chattiness", "emoji"] as const;

export interface StyleRoutes {
  getGlobal: Handler;
  putGlobal: Handler;
  getTarget: Handler;
  putTarget: Handler;
}

function at(): string {
  return new Date().toISOString();
}

async function record(
  audit: AuditLog,
  action: string,
  target: string,
  result: string,
  before?: unknown,
  after?: unknown,
): Promise<void> {
  try {
    await audit.append({ actor: "owner", action, target, result, before, after });
  } catch (error) {
    console.error("[panel] 审计写入失败：", error);
  }
}

/** 从 `/api/style/target/group/123?user=456` 解析出画像键。 */
export function targetKeyFromUrl(rawUrl: string): string {
  const raw = rawUrl ?? "/";
  const queryIndex = raw.indexOf("?");
  const pathname = queryIndex === -1 ? raw : raw.slice(0, queryIndex);
  const match = STYLE_TARGET_PATTERN.exec(pathname);
  if (!match) throw new HttpError(404, `没有这个接口：${pathname}`);
  const [, kind, id] = match;
  const query = new URLSearchParams(queryIndex === -1 ? "" : raw.slice(queryIndex + 1));

  // 微信目标：键加 `wechat:` 前缀，与 QQ 的纯数字键在同一份 profiles.json 里并存。
  if (query.get("channel") === "wechat") {
    if (kind === "group" && query.get("user") !== null) {
      throw new HttpError(400, "微信暂不支持「群内单人」覆盖，只支持按群 / 按人");
    }
    return normalizeProfileKey(`wechat:${kind}:${id}`);
  }

  if (kind === "user") return normalizeProfileKey(`user:${id}`);

  const user = query.get("user");
  if (user === null) return normalizeProfileKey(`group:${id}`);
  if (!/^\d{1,20}$/.test(user)) throw new HttpError(400, `user 必须是 QQ 号：${user}`);
  return normalizeProfileKey(`group:${id}:user:${user}`);
}

/** 把新补丁合并到已有画像上；预设变更时未显式给出的滑杆跟随该预设默认值。 */
function mergeProfile(existing: StylePatch, incoming: StylePatch): StylePatch {
  const merged: StylePatch = { ...existing, ...incoming };
  if (incoming.preset) {
    for (const field of SLIDERS) {
      if (!(field in merged)) merged[field] = PRESET_DEFAULTS[incoming.preset][field];
    }
  }
  return merged;
}

export function styleRoutes(config: PanelConfig, audit: AuditLog): StyleRoutes {
  const settingsFile = config.settingsFile;
  const profilesFile = config.profilesFile;

  const getGlobal: Handler = async (_req, res) => {
    const style = await readSettings(settingsFile);
    sendJson(res, 200, {
      ok: true,
      at: at(),
      style,
      presets: PRESETS,
      presetDefaults: PRESET_DEFAULTS,
      defaults: DEFAULT_SETTINGS,
      noteMax: NOTE_MAX,
    });
  };

  const putGlobal: Handler = async (req, res) => {
    const patch = normalizeStylePatch(await readJsonObject(req));
    const before = await readSettings(settingsFile);
    const next: StyleSettings = applyStylePatch(before, patch);
    await writeSettings(settingsFile, next);
    await record(audit, "style.global.update", "settings.json", "ok", before, next);
    sendJson(res, 200, { ok: true, at: at(), style: next });
  };

  const getTarget: Handler = async (req, res) => {
    const key = targetKeyFromUrl(req.url ?? "/");
    const [global, profiles] = await Promise.all([readSettings(settingsFile), readProfiles(profilesFile)]);
    const override = profiles[key] ?? null;
    sendJson(res, 200, {
      ok: true,
      at: at(),
      key,
      override,
      /** 套用本键覆盖后的实际生效值（未覆盖时等于全局）。 */
      style: override ? applyStylePatch(global, override) : global,
      presets: PRESETS,
      presetDefaults: PRESET_DEFAULTS,
      noteMax: NOTE_MAX,
    });
  };

  const putTarget: Handler = async (req, res) => {
    const key = targetKeyFromUrl(req.url ?? "/");
    const body = await readJsonObject(req);
    const profiles = await readProfiles(profilesFile);
    const before = profiles[key] ?? null;

    if (body.clear === true) {
      delete profiles[key];
      await writeProfiles(profilesFile, profiles);
      await record(audit, "style.profile.clear", key, "ok", before, null);
      const global = await readSettings(settingsFile);
      sendJson(res, 200, { ok: true, at: at(), key, override: null, style: global });
      return;
    }

    const incoming = normalizeStylePatch(body);
    if (!Object.keys(incoming).length) throw new HttpError(400, "没有可写入的字段（清空覆盖请传 {\"clear\": true}）");
    const merged = mergeProfile(before ?? {}, incoming);
    profiles[key] = merged;
    await writeProfiles(profilesFile, profiles);

    const global = await readSettings(settingsFile);
    await record(audit, "style.profile.update", key, "ok", before, merged);
    sendJson(res, 200, { ok: true, at: at(), key, override: merged, style: applyStylePatch(global, merged) });
  };

  return { getGlobal, putGlobal, getTarget, putTarget };
}