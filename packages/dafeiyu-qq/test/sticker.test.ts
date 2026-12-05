import { describe, it, expect } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { StickerKit } from "../src/nekowhale/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const bundledMeta = join(__dirname, "..", "meta", "nekowhale.json");

/** 离线实例：autoSync=off 不联网，bundledMeta 提供知识库，足够解析/拒掉标记。 */
function makeKit(log: string[] = []) {
  return new StickerKit({
    dataDir: mkdtempSync(join(tmpdir(), "nk-parse-")),
    bundledMeta,
    autoSync: "off",
    log: (msg) => log.push(msg),
  });
}

function textOf(segments: Array<{ type: string; text?: string }>): string {
  return segments
    .filter((s) => s.type === "text")
    .map((s) => s.text ?? "")
    .join("");
}

describe("StickerKit.parseReply 不把标记漏成正文", () => {
  it("未知参考名：标记被丢弃，前后文字拼接完整", async () => {
    const segments = await makeKit().parseReply("好的[sticker:绝对不存在的名字]收到");
    expect(textOf(segments)).toBe("好的收到");
    expect(textOf(segments)).not.toContain("[sticker:");
  });

  it("未知标记在开头/结尾都不残留", async () => {
    expect(textOf(await makeKit().parseReply("[sticker:不存在]开头"))).toBe("开头");
    expect(textOf(await makeKit().parseReply("结尾[sticker:不存在]"))).toBe("结尾");
  });

  it("多个未知标记只丢标记，正文顺序不变", async () => {
    expect(textOf(await makeKit().parseReply("一[sticker:x1]二[sticker:x2]三"))).toBe("一二三");
  });

  it("能解析的情绪词仍然是表情段（不退回文本）", async () => {
    const segments = await makeKit().parseReply("笑死[sticker:开心]");
    expect(textOf(segments)).toBe("笑死");
    expect(segments.some((s) => s.type === "sticker")).toBe(true);
  });
});
