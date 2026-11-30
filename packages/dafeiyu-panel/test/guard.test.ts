import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { loadConfig, normalizeHost, parsePort } from "../src/config.js";
import { checkRequest } from "../src/middleware/auth.js";
import { assertSafePathname, readBody, readJsonObject } from "../src/middleware/limits.js";
import { HttpError } from "../src/errors.js";

function fakeReq(text: string): IncomingMessage {
  return Readable.from([Buffer.from(text, "utf8")]) as unknown as IncomingMessage;
}

describe("config 拒启条件", () => {
  it("缺 token 不再拒启：改用网页密码登录，token 为空串", () => {
    const config = loadConfig({} as NodeJS.ProcessEnv);
    expect(config.token).toBe("");
    expect(config.credentialsFile?.endsWith("credentials.json")).toBe(true);
  });

  it("空白 token 归一化为空串", () => {
    expect(loadConfig({ DAFEIYU_PANEL_TOKEN: "   " } as NodeJS.ProcessEnv).token).toBe("");
  });

  it("host=0.0.0.0 拒启", () => {
    expect(() => normalizeHost("0.0.0.0")).toThrow(/只允许绑定回环地址/);
  });

  it("网卡 IP / 域名 / 空串 均拒启", () => {
    expect(() => normalizeHost("192.168.1.10")).toThrow();
    expect(() => normalizeHost("panel.example.com")).toThrow();
    expect(() => normalizeHost("")).toThrow();
    expect(() => normalizeHost("::")).toThrow();
  });

  it("localhost 被规范化成 127.0.0.1，::1 保留", () => {
    expect(normalizeHost("localhost")).toBe("127.0.0.1");
    expect(normalizeHost("LOCALHOST")).toBe("127.0.0.1");
    expect(normalizeHost("::1")).toBe("::1");
  });

  it("端口非法拒启", () => {
    expect(() => parsePort("0")).toThrow();
    expect(() => parsePort("70000")).toThrow();
    expect(() => parsePort("abc")).toThrow();
    expect(parsePort("8790")).toBe(8790);
  });

  it("默认值与派生路径", () => {
    const config = loadConfig({ DAFEIYU_PANEL_TOKEN: "test-token" } as NodeJS.ProcessEnv);
    expect(config.host).toBe("127.0.0.1");
    expect(config.port).toBe(8790);
    expect(config.settingsFile.endsWith("settings.json")).toBe(true);
    expect(config.profilesFile.endsWith("profiles.json")).toBe(true);
    expect(config.auditFile.endsWith("audit.jsonl")).toBe(true);
  });
});

describe("鉴权四道闸", () => {
  const options = { token: "secret-token", port: 8790 };
  const good = { host: "127.0.0.1:8790", "x-panel-token": "secret-token" };

  it("正常请求放行", () => {
    expect(checkRequest(good, options)).toEqual({ ok: true });
  });

  it("无 token → 401", () => {
    const result = checkRequest({ host: "127.0.0.1:8790" }, options);
    expect(result).toMatchObject({ ok: false, status: 401 });
  });

  it("错 token → 401", () => {
    const result = checkRequest({ host: "127.0.0.1:8790", "x-panel-token": "wrong" }, options);
    expect(result).toMatchObject({ ok: false, status: 401 });
  });

  it("异 Host → 403", () => {
    const result = checkRequest({ ...good, host: "evil.example.com" }, options);
    expect(result).toMatchObject({ ok: false, status: 403 });
  });

  it("DNS rebinding 形态 Host（域名解析到回环）→ 403", () => {
    const result = checkRequest({ ...good, host: "127.0.0.1.nip.io:8790" }, options);
    expect(result).toMatchObject({ ok: false, status: 403 });
  });

  it("跨站 Origin → 403", () => {
    const result = checkRequest({ ...good, origin: "http://evil.example.com" }, options);
    expect(result).toMatchObject({ ok: false, status: 403 });
  });

  it("Sec-Fetch-Site: cross-site → 403", () => {
    const result = checkRequest({ ...good, "sec-fetch-site": "cross-site" }, options);
    expect(result).toMatchObject({ ok: false, status: 403 });
  });

  it("同源 Origin 放行", () => {
    expect(checkRequest({ ...good, origin: "http://127.0.0.1:8790" }, options)).toEqual({ ok: true });
  });

  it("[::1] 形态 Host 放行", () => {
    expect(checkRequest({ ...good, host: "[::1]:8790" }, options)).toEqual({ ok: true });
  });

  it("会话有效时无 token 也放行", () => {
    expect(checkRequest({ host: "127.0.0.1:8790" }, { ...options, sessionValid: true })).toEqual({ ok: true });
  });

  it("未配置 token 且无会话 → 401", () => {
    const result = checkRequest({ host: "127.0.0.1:8790" }, { token: "", port: 8790 });
    expect(result).toMatchObject({ ok: false, status: 401 });
  });

  it("会话有效也挡不住前三道闸：异 Host 仍 403", () => {
    const result = checkRequest(
      { host: "evil.example.com", "x-panel-token": "secret-token" },
      { ...options, sessionValid: true },
    );
    expect(result).toMatchObject({ ok: false, status: 403 });
  });
});

describe("输入上限与路径检查", () => {
  it("请求体超限 → 400", async () => {
    await expect(readBody(fakeReq("x".repeat(200)), 100)).rejects.toBeInstanceOf(HttpError);
  });

  it("空体 / 非 JSON / 数组 → 400", async () => {
    await expect(readJsonObject(fakeReq(""))).rejects.toBeInstanceOf(HttpError);
    await expect(readJsonObject(fakeReq("{oops"))).rejects.toBeInstanceOf(HttpError);
    await expect(readJsonObject(fakeReq("[1,2]"))).rejects.toBeInstanceOf(HttpError);
  });

  it("合法 JSON 对象通过", async () => {
    await expect(readJsonObject(fakeReq('{"preset":"温柔"}'))).resolves.toEqual({ preset: "温柔" });
  });

  it("路径穿越 / 反斜杠 / 编码穿越 / 超长 → 400", () => {
    expect(() => assertSafePathname("/api/../secret")).toThrow(HttpError);
    expect(() => assertSafePathname("/api\\secret")).toThrow(HttpError);
    expect(() => assertSafePathname("/api/%2e%2e/secret")).toThrow(HttpError);
    expect(() => assertSafePathname("/" + "a".repeat(600))).toThrow(HttpError);
    expect(() => assertSafePathname("api/health")).toThrow(HttpError);
    expect(() => assertSafePathname("/api/health")).not.toThrow();
  });
});