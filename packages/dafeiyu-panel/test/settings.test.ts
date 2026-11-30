import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HttpError } from "../src/errors.js";
import {
  applyStylePatch,
  DEFAULT_SETTINGS,
  NOTE_MAX,
  normalizeProfileKey,
  normalizeStylePatch,
  PRESET_DEFAULTS,
  readProfiles,
  readSettings,
  writeProfiles,
  writeSettings,
} from "../src/store/settings.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dfy-settings-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("风格字段白名单", () => {
  it("白名单外字段 → 400", () => {
    expect(() => normalizeStylePatch({ ownerId: 2281612947 })).toThrow(HttpError);
    expect(() => normalizeStylePatch({ DAFEIYU_QQ_OWNER_ID: "1" })).toThrow(HttpError);
  });

  it("滑杆越界 / 非整数 → 400", () => {
    expect(() => normalizeStylePatch({ tsundere: -1 })).toThrow(HttpError);
    expect(() => normalizeStylePatch({ kindness: 101 })).toThrow(HttpError);
    expect(() => normalizeStylePatch({ emoji: 50.5 })).toThrow(HttpError);
    expect(() => normalizeStylePatch({ chattiness: "50" })).toThrow(HttpError);
  });

  it("preset 非枚举值 → 400", () => {
    expect(() => normalizeStylePatch({ preset: "随便" })).toThrow(HttpError);
    expect(normalizeStylePatch({ preset: "温柔" })).toEqual({ preset: "温柔" });
  });

  it("note 过滤控制字符并截断到 200 字", () => {
    const patch = normalizeStylePatch({ note: "你好\u0000世界" + "啊".repeat(NOTE_MAX) });
    expect(patch.note).toBe("你好世界" + "啊".repeat(NOTE_MAX - 4));
    expect(patch.note!.length).toBe(NOTE_MAX);
  });

  it("note 非字符串 → 400", () => {
    expect(() => normalizeStylePatch({ note: 123 })).toThrow(HttpError);
  });

  it("非对象请求体 → 400", () => {
    expect(() => normalizeStylePatch(null)).toThrow(HttpError);
    expect(() => normalizeStylePatch([])).toThrow(HttpError);
    expect(() => normalizeStylePatch("x")).toThrow(HttpError);
  });
});

describe("画像键白名单", () => {
  it("合法键通过", () => {
    expect(normalizeProfileKey("user:2281612947")).toBe("user:2281612947");
    expect(normalizeProfileKey("group:1039812577")).toBe("group:1039812577");
    expect(normalizeProfileKey("group:1039812577:user:2281612947")).toBe("group:1039812577:user:2281612947");
  });

  it("路径穿越 / 非数字 / 缺前缀 → 400", () => {
    expect(() => normalizeProfileKey("../etc/passwd")).toThrow(HttpError);
    expect(() => normalizeProfileKey("user:abc")).toThrow(HttpError);
    expect(() => normalizeProfileKey("2281612947")).toThrow(HttpError);
    expect(() => normalizeProfileKey("D:/x")).toThrow(HttpError);
  });
});

describe("预设与滑杆联动", () => {
  it("换预设时未显式给出的滑杆跟随预设默认值", () => {
    const next = applyStylePatch(DEFAULT_SETTINGS, { preset: "摸鱼" });
    expect(next.preset).toBe("摸鱼");
    expect(next.chattiness).toBe(PRESET_DEFAULTS.摸鱼.chattiness);
  });

  it("显式滑杆不被预设覆盖", () => {
    const next = applyStylePatch(DEFAULT_SETTINGS, { preset: "摸鱼", tsundere: 99 });
    expect(next.tsundere).toBe(99);
  });
});

describe("落盘读写", () => {
  it("settings 写入后可读回", async () => {
    const file = join(dir, "settings.json");
    const next = applyStylePatch(DEFAULT_SETTINGS, { preset: "傲娇加强", note: "对主人更黏一点" });
    await writeSettings(file, next);
    await expect(readSettings(file)).resolves.toEqual(next);
  });

  it("settings 缺失 → 默认值", async () => {
    await expect(readSettings(join(dir, "nope.json"))).resolves.toEqual(DEFAULT_SETTINGS);
  });

  it("settings 被改坏 → 回退默认值，不让坏值生效", async () => {
    const file = join(dir, "settings.json");
    await writeFile(file, JSON.stringify({ tsundere: 999 }), "utf8");
    await expect(readSettings(file)).resolves.toEqual(DEFAULT_SETTINGS);
  });

  it("profiles 只保留合法键，坏画像被跳过", async () => {
    const file = join(dir, "profiles.json");
    await writeProfiles(file, {
      "user:2281612947": { kindness: 90 },
      "group:1039812577": { preset: "温柔" },
    });
    const raw = JSON.parse(await (await import("node:fs/promises")).readFile(file, "utf8")) as Record<
      string,
      unknown
    >;
    raw["../evil"] = { kindness: 10 };
    raw["user:1"] = { badField: 1 };
    await writeFile(file, JSON.stringify(raw), "utf8");

    const profiles = await readProfiles(file);
    expect(Object.keys(profiles).sort()).toEqual(["group:1039812577", "user:2281612947"]);
  });
});