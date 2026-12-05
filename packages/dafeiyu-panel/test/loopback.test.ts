import { describe, expect, it } from "vitest";
import { LOOPBACK_BASE, loopbackFetch } from "../src/loopback.js";
import { isSensitive, MAX_LINE_CHARS, REDACTED, redact, redactDeep, redactLine } from "../src/redact.js";

describe("回环出站白名单", () => {
  it("只声明 dsh / qq / napcat / router / wechat 五个目标", () => {
    expect(Object.keys(LOOPBACK_BASE).sort()).toEqual(["dsh", "napcat", "qq", "router", "wechat"]);
    expect(LOOPBACK_BASE.dsh).toBe("http://127.0.0.1:3080");
    expect(LOOPBACK_BASE.qq).toBe("http://127.0.0.1:8081");
    expect(LOOPBACK_BASE.napcat).toBe("http://127.0.0.1:6099");
    expect(LOOPBACK_BASE.router).toBe("http://127.0.0.1:8787");
    expect(LOOPBACK_BASE.wechat).toBe("http://127.0.0.1:8083");
  });

  it("非白名单目标 → 抛错（不接受外部 URL）", async () => {
    await expect(loopbackFetch("http://evil.example.com" as never, "/")).rejects.toThrow(/白名单/);
    await expect(loopbackFetch("localhost" as never, "/")).rejects.toThrow(/白名单/);
  });

  it("非法路径 → 抛错", async () => {
    await expect(loopbackFetch("dsh", "api/bili-duty/status")).rejects.toThrow(/以 \/ 开头/);
    await expect(loopbackFetch("dsh", "/api/../secret")).rejects.toThrow(/非法片段/);
    await expect(loopbackFetch("dsh", "/api\\secret")).rejects.toThrow(/非法片段/);
    await expect(loopbackFetch("dsh", "/" + "a".repeat(2000))).rejects.toThrow(/过长/);
  });
});

describe("脱敏", () => {
  it("识别并遮盖敏感关键词", () => {
    expect(isSensitive("SESSDATA=abc")).toBe(true);
    expect(isSensitive("bili_jct: xxx")).toBe(true);
    expect(isSensitive("api_key=123")).toBe(true);
    expect(isSensitive("sk-abcdefghijklmnop1234")).toBe(true);
    expect(isSensitive("今天摸鱼了吗")).toBe(false);

    expect(redact("SESSDATA=abc")).toContain(REDACTED);
    expect(redact("SESSDATA=abc")).not.toContain("abc");
  });

  it("遮盖 QQ 多媒体下载链接里的 rkey 临时凭证", () => {
    const url =
      "https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=abc123&rkey=CAMSMEL2PbDkyxopP2aEVPFK5aPk_cufv05GVj4kip8quI0KyUqOlnut9jhzNiEDhG_rLA";
    expect(isSensitive(url)).toBe(true);
    const masked = redact(url);
    expect(masked).not.toContain("CAMSMEL2PbDky");
    expect(masked).toContain("rkey=");
    expect(masked).toContain(REDACTED);
  });

  it("redactLine 截断超长行且不残留被切断的凭证明文", () => {
    const short = "普通日志一行";
    expect(redactLine(short)).toBe(short);

    // 超长行：先截断再脱敏
    const long = "x".repeat(MAX_LINE_CHARS + 500);
    const clamped = redactLine(long);
    expect(clamped).toContain("[截断，原长 " + long.length + "]");
    expect(clamped.length).toBeLessThan(MAX_LINE_CHARS + 100);

    // 凭证值正好跨在截断边界上
    const boundary = `${"y".repeat(MAX_LINE_CHARS - 20)}rkey=SECRETVALUE1234`;
    const masked = redactLine(boundary);
    expect(masked).not.toContain("SECRETVALUE");
    expect(masked).toContain(REDACTED);
  });

  it("redactDeep 递归处理对象与数组", () => {
    const out = redactDeep({
      cookie: "SESSDATA=deadbeef",
      list: [{ token: "api_key=1" }, "普通文本"],
      n: 1,
    }) as Record<string, unknown>;

    expect(JSON.stringify(out)).not.toContain("deadbeef");
    expect(JSON.stringify(out)).toContain(REDACTED);
    expect(JSON.stringify(out)).toContain("普通文本");
  });
});