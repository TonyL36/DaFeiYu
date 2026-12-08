/**
 * NapCat WebUI 客户端：登录失败必须分清「连不上」和「令牌不对」。
 *
 * 背景（2026-12-05）：6099 没监听时，旧实现把网络错误也吞成「登录失败」，
 * 面板对用户说「WebUI 令牌可能已改」——把人往改令牌的方向带。这里锁住两条结论。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PanelConfig } from "../src/config.js";
import { napcatClient, webuiPasswordHash } from "../src/napcat.js";

const config = { repoRoot: process.cwd() } as PanelConfig;

/** 只填客户端真正会用到的字段；其余由被测代码忽略。 */
function res(json: unknown, status = 200) {
  return { status, ok: status >= 200 && status < 300, contentType: "application/json", body: JSON.stringify(json), json };
}

beforeEach(() => {
  process.env.DAFEIYU_NAPCAT_WEBUI_TOKEN = "test-token";
});

afterEach(() => {
  delete process.env.DAFEIYU_NAPCAT_WEBUI_TOKEN;
});

describe("NapCat WebUI 客户端", () => {
  it("6099 连不上：报「连不上」，不报令牌问题", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:6099");
    });
    const client = napcatClient(config, fetchImpl as never);
    const result = await client.call("/api/QQLogin/CheckLoginStatus");

    expect(result.ok).toBe(false);
    expect(result.reachable).toBe(false);
    expect(result.configured).toBe(true);
    expect(result.error).toContain("连不上");
    expect(result.error).toContain("ECONNREFUSED");
    expect(result.error).not.toContain("令牌不匹配");
  });

  it("WebUI 拒绝登录（令牌错）：报「令牌不匹配」且 reachable 为 true", async () => {
    const fetchImpl = vi.fn(async () => res({ code: -1, message: "password error" }));
    const client = napcatClient(config, fetchImpl as never);
    const result = await client.call("/api/QQLogin/CheckLoginStatus");

    expect(result.ok).toBe(false);
    expect(result.reachable).toBe(true);
    expect(result.error).toContain("令牌不匹配");
    expect(result.error).not.toContain("连不上");
    expect(result.message).toBe("password error");
  });

  /** 2026-12-08 实测：连点几次后 NapCat 回 {"code":-1,"message":"login rate limit"}。 */
  it("登录被限流：报「限流」，不要误导成「令牌不匹配」", async () => {
    const fetchImpl = vi.fn(async () => res({ code: -1, message: "login rate limit" }));
    const client = napcatClient(config, fetchImpl as never);
    const result = await client.call("/api/QQLogin/CheckLoginStatus");

    expect(result.ok).toBe(false);
    expect(result.reachable).toBe(true);
    expect(result.error).toContain("限流");
    expect(result.error).not.toContain("令牌不匹配");
  });

  it("正常路径：先换 Credential，再带 Bearer 调目标接口", async () => {
    const calls: Array<{ path: string; init?: { headers?: Record<string, string>; body?: string } }> = [];
    const fetchImpl = vi.fn(async (_target: string, path: string, init?: { headers?: Record<string, string>; body?: string }) => {
      calls.push({ path, init });
      if (path === "/api/auth/login") return res({ code: 0, data: { Credential: "cred-1" } });
      return res({ code: 0, data: { isLogin: true } });
    });
    const client = napcatClient(config, fetchImpl as never);
    const result = await client.call("/api/QQLogin/CheckLoginStatus");

    expect(result.ok).toBe(true);
    expect(result.data).toEqual({ isLogin: true });
    expect(calls.length).toBe(2);
    expect(JSON.parse(String(fetchImpl.mock.calls[0][2]?.body))).toEqual({ hash: webuiPasswordHash("test-token") });
    expect(calls[1].init?.headers?.Authorization).toBe("Bearer cred-1");
  });

  it("Credential 过期（401）会重登一次再重试", async () => {
    let authCount = 0;
    let statusCount = 0;
    const fetchImpl = vi.fn(async (_target: string, path: string) => {
      if (path === "/api/auth/login") {
        authCount += 1;
        return res({ code: 0, data: { Credential: `cred-${authCount}` } });
      }
      statusCount += 1;
      return statusCount === 1 ? res({ code: -1 }, 401) : res({ code: 0, data: { isLogin: true } });
    });
    const client = napcatClient(config, fetchImpl as never);
    const result = await client.call("/api/QQLogin/CheckLoginStatus");

    expect(result.ok).toBe(true);
    expect(authCount).toBe(2);
  });

  /**
   * 2026-12-08 现场：QQ 掉线后 NapCat 重启（02:59），面板进程（12-07 22:38 起）还攥着旧
   * Credential。NapCat 回的是 HTTP 200 + `{"code":-1,"message":"Unauthorized"}`，旧实现只认
   * 401，于是永不自愈——「获取二维码」每次都报 Unauthorized，扫码重登整个用不了。
   */
  it("Credential 过期（HTTP 200 + code:-1 Unauthorized）也会重登一次再重试", async () => {
    let authCount = 0;
    let statusCount = 0;
    const fetchImpl = vi.fn(async (_target: string, path: string) => {
      if (path === "/api/auth/login") {
        authCount += 1;
        return res({ code: 0, data: { Credential: `cred-${authCount}` } });
      }
      statusCount += 1;
      return statusCount === 1
        ? res({ code: -1, message: "Unauthorized" })
        : res({ code: 0, data: { isLogin: false, loginPhase: "waiting_qrcode" } });
    });
    const client = napcatClient(config, fetchImpl as never);

    const first = await client.call("/api/QQLogin/CheckLoginStatus");
    expect(first.ok).toBe(true);
    expect(authCount).toBe(2);
    expect(statusCount).toBe(2);

    // 重登后 Credential 已换新：下一次调用不该再触发登录。
    const second = await client.call("/api/QQLogin/CheckLoginStatus");
    expect(second.ok).toBe(true);
    expect(authCount).toBe(2);
  });

  it("换新 Credential 仍被拒：只重登一次，照实报，不空转", async () => {
    let authCount = 0;
    let statusCount = 0;
    const fetchImpl = vi.fn(async (_target: string, path: string) => {
      if (path === "/api/auth/login") {
        authCount += 1;
        return res({ code: 0, data: { Credential: `cred-${authCount}` } });
      }
      statusCount += 1;
      return res({ code: -1, message: "Unauthorized" });
    });
    const client = napcatClient(config, fetchImpl as never);
    const result = await client.call("/api/QQLogin/CheckLoginStatus");

    expect(result.ok).toBe(false);
    expect(result.reachable).toBe(true);
    expect(authCount).toBe(2);
    expect(statusCount).toBe(2);
    expect(result.error).toContain("仍拒绝");
  });
});
