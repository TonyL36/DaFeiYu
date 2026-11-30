import { describe, it, expect } from "vitest";
import { toPlainText, splitForQQ } from "../src/format";

describe("toPlainText", () => {
  it("strips headings, bold and bullet markers", () => {
    const md = "### 标题\n\n**重点**内容\n\n- 第一条\n- 第二条";
    expect(toPlainText(md)).toBe("标题\n\n重点内容\n\n· 第一条\n· 第二条");
  });

  it("removes code fences but keeps the code", () => {
    const md = "看这段：\n```js\nconst a = 1;\n```\n就这样";
    expect(toPlainText(md)).toBe("看这段：\nconst a = 1;\n就这样");
  });

  it("converts links to readable text with url", () => {
    expect(toPlainText("见 [文档](https://example.com/a) 一节")).toBe(
      "见 文档（https://example.com/a） 一节",
    );
  });

  it("drops horizontal rules", () => {
    expect(toPlainText("上\n---\n下")).toBe("上\n下");
  });

  it("returns empty string for blank input", () => {
    expect(toPlainText("   \n  ")).toBe("");
  });

  it("leaves plain text untouched", () => {
    expect(toPlainText("在。说吧，今天折腾什么？")).toBe("在。说吧，今天折腾什么？");
  });
});

describe("splitForQQ", () => {
  it("keeps short text as a single part", () => {
    expect(splitForQQ("短消息")).toEqual(["短消息"]);
  });

  it("splits long text on line breaks", () => {
    const line = "一句话。".repeat(40); // ~240 chars
    const parts = splitForQQ(`${line}\n${line}`, 100);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(100);
  });

  it("returns empty array for empty input", () => {
    expect(splitForQQ("")).toEqual([]);
  });
});
