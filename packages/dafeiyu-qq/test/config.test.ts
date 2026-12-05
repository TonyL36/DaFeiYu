import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConfigStore,
  DEFAULT_HISTORY_MAX,
  DEFAULT_OWNER_QQ,
  DEFAULT_RETENTION_DAYS,
  HISTORY_MAX_LIMIT,
  biliRecipients,
  envConfig,
  parseConfig,
} from "../src/config";
import {
  DEFAULT_OWNER_TIMEOUT_MS,
  MAX_AGENT_TIMEOUT_MS,
  MIN_AGENT_TIMEOUT_MS,
} from "../src/agent";

describe("envConfig", () => {
  it("空环境变量用内置默认，而不是把空串当 0", () => {
    const cfg = envConfig({} as NodeJS.ProcessEnv);
    expect(cfg.ownerQQ).toBe(DEFAULT_OWNER_QQ);
    expect(cfg.biliPushEnabled).toBe(true);
    expect(cfg.biliPushTargets).toEqual([]);
    expect(cfg.historyMaxMessages).toBe(DEFAULT_HISTORY_MAX);
    expect(cfg.retentionDays).toBe(DEFAULT_RETENTION_DAYS);
    expect(cfg.agentTimeoutMs).toBe(DEFAULT_OWNER_TIMEOUT_MS);
    expect(cfg.groups).toEqual([]);
  });

  it("主人单轮上限可配，越界值收口", () => {
    expect(envConfig({ DAFEIYU_QQ_AGENT_TIMEOUT_MS: "600000" }).agentTimeoutMs).toBe(600_000);
    expect(envConfig({ DAFEIYU_QQ_AGENT_TIMEOUT_MS: "1000" }).agentTimeoutMs).toBe(MIN_AGENT_TIMEOUT_MS);
    expect(envConfig({ DAFEIYU_QQ_AGENT_TIMEOUT_MS: "999999999" }).agentTimeoutMs).toBe(
      MAX_AGENT_TIMEOUT_MS,
    );
    expect(envConfig({ DAFEIYU_QQ_AGENT_TIMEOUT_MS: "abc" }).agentTimeoutMs).toBe(DEFAULT_OWNER_TIMEOUT_MS);
  });

  it("读环境变量并做边界收口", () => {
    const cfg = envConfig({
      DAFEIYU_QQ_OWNER_ID: "10001",
      DAFEIYU_QQ_GROUPS: "111, 222 333",
      DAFEIYU_BILI_PUSH_TARGETS: "10001, 10002 10001",
      DAFEIYU_QQ_HISTORY: "999",
      DAFEIYU_QQ_RETENTION_DAYS: "999",
    } as NodeJS.ProcessEnv);
    expect(cfg.ownerQQ).toBe(10001);
    expect(cfg.groups).toEqual([111, 222, 333]);
    expect(cfg.biliPushTargets).toEqual([10001, 10002]); // 去重
    expect(cfg.historyMaxMessages).toBe(HISTORY_MAX_LIMIT);
    expect(cfg.retentionDays).toBe(90);
  });

  it("DAFEIYU_BILI_PUSH_ENABLED=0 关掉推送桥", () => {
    const cfg = envConfig({ DAFEIYU_BILI_PUSH_ENABLED: "0" } as NodeJS.ProcessEnv);
    expect(cfg.biliPushEnabled).toBe(false);
  });
});

describe("biliRecipients", () => {
  const base = envConfig({} as NodeJS.ProcessEnv);

  it("没列收件人 → 跟随主人 QQ", () => {
    expect(biliRecipients({ ...base, ownerQQ: 10086, biliPushTargets: [] })).toEqual([10086]);
  });

  it("主人 QQ 改变 → 收件人随之改（默认跟随）", () => {
    expect(biliRecipients({ ...base, ownerQQ: 1, biliPushTargets: [] })).toEqual([1]);
    expect(biliRecipients({ ...base, ownerQQ: 2, biliPushTargets: [] })).toEqual([2]);
  });

  it("显式列了额外收件人 → 主人照收，额外的人也在", () => {
    expect(biliRecipients({ ...base, ownerQQ: 1, biliPushTargets: [7, 8] })).toEqual([1, 7, 8]);
  });

  it("额外收件人里写了主人自己 → 去重，主人只收一条", () => {
    expect(biliRecipients({ ...base, ownerQQ: 9, biliPushTargets: [9, 7] })).toEqual([9, 7]);
  });

  it("开关关闭 → 空（不推送），即便列了收件人", () => {
    expect(biliRecipients({ ...base, biliPushEnabled: false, biliPushTargets: [7] })).toEqual([]);
  });
});

describe("parseConfig", () => {
  const fallback = envConfig({} as NodeJS.ProcessEnv);

  it("非法值逐字段回退到兜底，其余字段照常生效", () => {
    const cfg = parseConfig({ ownerQQ: -5, groups: [0, 7, "x"], historyMaxMessages: 3.5 }, fallback);
    expect(cfg.ownerQQ).toBe(DEFAULT_OWNER_QQ); // 负数非法 → 兜底
    expect(cfg.groups).toEqual([7]); // 只留正整数
    expect(cfg.historyMaxMessages).toBe(DEFAULT_HISTORY_MAX); // 非整数 → 兜底
  });

  it("收件人列表去重、过滤非法值、截断到上限", () => {
    const many = Array.from({ length: 25 }, (_, i) => 100 + i);
    const cfg = parseConfig({ biliPushTargets: [7, 0, "x", 7, ...many] }, fallback);
    expect(cfg.biliPushTargets[0]).toBe(7);
    expect(cfg.biliPushTargets).toHaveLength(20); // 去重 + 上限
    expect(cfg.biliPushTargets).not.toContain(0);
  });

  it("biliPushEnabled 非布尔 → 回退默认（true）", () => {
    expect(parseConfig({ biliPushEnabled: "yes" }, fallback).biliPushEnabled).toBe(true);
    expect(parseConfig({ biliPushEnabled: false }, fallback).biliPushEnabled).toBe(false);
  });

  it("非对象输入整体回退，且不共享 groups 引用", () => {
    const cfg = parseConfig("nope", fallback);
    expect(cfg.ownerQQ).toBe(DEFAULT_OWNER_QQ);
    cfg.groups.push(1);
    expect(fallback.groups).toEqual([]);
  });

  it("agentTimeoutMs：合法值收边、类型不对回退兜底", () => {
    expect(parseConfig({ agentTimeoutMs: 600_000 }, fallback).agentTimeoutMs).toBe(600_000);
    expect(parseConfig({ agentTimeoutMs: 1_000 }, fallback).agentTimeoutMs).toBe(MIN_AGENT_TIMEOUT_MS);
    expect(parseConfig({ agentTimeoutMs: 999 * 60 * 60_000 }, fallback).agentTimeoutMs).toBe(
      MAX_AGENT_TIMEOUT_MS,
    );
    expect(parseConfig({ agentTimeoutMs: "600000" }, fallback).agentTimeoutMs).toBe(fallback.agentTimeoutMs);
  });
});

describe("ConfigStore", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dafeiyu-config-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("文件不存在时退回环境变量兜底值", () => {
    const store = new ConfigStore({ file: join(dir, "qq", "config.json"), env: {} as NodeJS.ProcessEnv, log: () => {} });
    expect(store.get().ownerQQ).toBe(DEFAULT_OWNER_QQ);
  });

  it("save 合并写入、只落白名单字段，reload 能读回", () => {
    const file = join(dir, "qq", "config.json");
    const store = new ConfigStore({ file, env: {} as NodeJS.ProcessEnv, log: () => {} });
    const next = store.save({ ownerQQ: 10086, groups: [7], bogus: "垃圾键" });
    expect(next?.ownerQQ).toBe(10086);
    expect(next?.groups).toEqual([7]);

    // 白名单之外的字段不落盘。
    const reread = new ConfigStore({ file, env: {} as NodeJS.ProcessEnv, log: () => {} });
    expect(reread.get().ownerQQ).toBe(10086);
    expect((reread.get() as unknown as Record<string, unknown>).bogus).toBeUndefined();
  });

  it("get() 返回副本，外部改动不会污染内部状态", () => {
    const store = new ConfigStore({ file: join(dir, "qq", "config.json"), env: {} as NodeJS.ProcessEnv, log: () => {} });
    store.get().groups.push(123);
    store.get().biliPushTargets.push(123);
    expect(store.get().groups).toEqual([]);
    expect(store.get().biliPushTargets).toEqual([]);
  });

  it("agentTimeoutMs 在白名单内：save 落盘、reload 读回", () => {
    const file = join(dir, "qq", "config.json");
    const store = new ConfigStore({ file, env: {} as NodeJS.ProcessEnv, log: () => {} });
    expect(store.save({ agentTimeoutMs: 600_000 })?.agentTimeoutMs).toBe(600_000);

    const reread = new ConfigStore({ file, env: {} as NodeJS.ProcessEnv, log: () => {} });
    expect(reread.get().agentTimeoutMs).toBe(600_000);
  });
});
