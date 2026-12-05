import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveProfileMemo } from "../src/profile";
import { resolveStyleFragment } from "../src/style";

let dir: string | null = null;

afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = null;
  delete process.env.DAFEIYU_PROFILE_DIR;
});

describe("人物背景备忘 / 关系默认语气", () => {
  it("读取导出的人物背景 memo（按会话键编码）", async () => {
    dir = await mkdtemp(join(tmpdir(), "dfy-profile-"));
    process.env.DAFEIYU_PROFILE_DIR = dir;
    await writeFile(join(dir, `${encodeURIComponent("wechat:wxid_self:uwxid_friend")}.md`), "# 背景\n\n谨旸的母亲，成都。\n", "utf8");
    expect(resolveProfileMemo("wechat:wxid_self:uwxid_friend")).toContain("成都");
    expect(resolveProfileMemo("wechat:wxid_self:missing")).toBe("");
  });

  it("关系档位导出的默认语气作为低优先级基线", async () => {
    dir = await mkdtemp(join(tmpdir(), "dfy-style-"));
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "style-defaults.json"),
      JSON.stringify({
        "wechat:user:wxid_friend": { preset: "认真", tsundere: 20, kindness: 55, chattiness: 40, emoji: 10 },
      }),
      "utf8",
    );
    const fragment = resolveStyleFragment({ userId: "wxid_friend" }, dir);
    expect(fragment).toContain("认真可靠");
  });
});
