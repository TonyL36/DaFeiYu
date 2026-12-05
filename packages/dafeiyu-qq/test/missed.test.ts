import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { QQAdapter } from "../src/adapter";
import { Archive } from "../src/archive";
import { collectMissed, MissedService } from "../src/missed";

const SELF = 100;
const NOW = new Date(2026, 11, 2, 18, 0, 0).getTime();

let dir = "";
let logFile = "";
let memoryDir = "";
let statePath = "";
let archive: Archive;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ms-"));
  memoryDir = join(dir, "memory");
  mkdirSync(memoryDir, { recursive: true });
  logFile = join(dir, "napcat.out.log");
  statePath = join(dir, "missed-state.json");
  writeFileSync(logFile, "", "utf-8");
  archive = new Archive({ root: join(dir, "archive"), now: () => new Date(NOW) });
});

function writeMemory(uid: number, userTexts: string[]): void {
  const lines = userTexts.map((content) =>
    JSON.stringify({ role: "user", content, at: NOW - 60_000 }),
  );
  writeFileSync(join(memoryDir, encodeURIComponent(`${SELF}:${uid}`) + ".jsonl"), lines.join("\n"), "utf-8");
}

function writeLog(lines: string[]): void {
  writeFileSync(logFile, lines.join("\n") + "\n", "utf-8");
}

describe("collectMissed", () => {
  it("只报「日志有、记忆里没有」的私聊；同号同文去重；纯图片跳过", () => {
    writeMemory(200, ["你好"]);
    writeLog([
      "12-02 17:50:00 [info] 谨旸的鱼 | 接收 <- 私聊 (200) 你好",
      "12-02 17:51:00 [info] 谨旸的鱼 | 接收 <- 私聊 (200) 在吗",
      "12-02 17:52:00 [info] 谨旸的鱼 | 接收 <- 私聊 (200) 在吗",
      "12-02 17:53:00 [info] 谨旸的鱼 | 接收 <- 私聊 (201) [图片]",
      "12-02 17:53:10 [info] 谨旸的鱼 | 接收 <- 群聊 [某群(300)] [某人(202)] 忽略群消息",
    ]);
    const items = collectMissed({ logFiles: [logFile], memoryDir, selfId: SELF, hours: 12, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0].uid).toBe(200);
    expect(items[0].text).toBe("在吗");
  });

  it("hours 窗口外的不算", () => {
    writeLog(["12-02 10:00:00 [info] x | 接收 <- 私聊 (200) 老早以前的"]);
    const items = collectMissed({ logFiles: [logFile], memoryDir, selfId: SELF, hours: 1, now: NOW });
    expect(items).toHaveLength(0);
  });
});

function stubAdapter(reply = "在呢"): { adapter: QQAdapter; sent: Array<{ uid: number; text: string }> } {
  const sent: Array<{ uid: number; text: string }> = [];
  const stub = {
    handleMessage: async () => reply,
    sendPrivate: (uid: number, text: string) => {
      sent.push({ uid, text });
      return true;
    },
  };
  return { adapter: stub as unknown as QQAdapter, sent };
}

describe("MissedService.answer（限量补答）", () => {
  it("补答一条：发出、写投递记录、写水位（不重复写逐字记忆）", async () => {
    writeLog(["12-02 17:51:00 [info] x | 接收 <- 私聊 (200) 在吗"]);
    const { adapter, sent } = stubAdapter();
    const service = new MissedService({
      adapter,
      archive,
      selfId: SELF,
      memoryDir,
      logFiles: () => [logFile],
      statePath,
      gapMs: 0,
      now: () => NOW,
      log: () => {},
    });
    const result = await service.answer(1);
    expect(result.answered).toBe(1);
    expect(sent).toEqual([{ uid: 200, text: "在呢" }]);
    const deliveries = readFileSync(join(dir, "archive", "deliveries", "2026-12-02.jsonl"), "utf-8");
    expect(deliveries).toContain("漏回补答");
    expect(readFileSync(statePath, "utf-8")).toContain("200");
  });

  it("同一个人 1 小时内只补一次；一次最多按 limit 条", async () => {    writeLog([
      "12-02 17:51:00 [info] x | 接收 <- 私聊 (200) 在吗",
      "12-02 17:52:00 [info] x | 接收 <- 私聊 (201) 喂",
      "12-02 17:53:00 [info] x | 接收 <- 私聊 (202) 人呢",
    ]);
    const { adapter, sent } = stubAdapter();
    const service = new MissedService({
      adapter,
      archive,
      selfId: SELF,
      memoryDir,
      logFiles: () => [logFile],
      statePath,
      gapMs: 0,
      now: () => NOW,
      log: () => {},
    });
    expect((await service.answer(2)).answered).toBe(2);
    expect(sent).toHaveLength(2);
    // 第二次：200/201 已被「同一人 1 小时 1 条」挡住，只剩 202 可补。
    const second = await service.answer(2);
    expect(second.answered).toBe(1);
    expect(sent.map((s) => s.uid)).toEqual([200, 201, 202]);
  });

  it("启动后补答：给了 since 就只补窗口内的，不扫历史", async () => {
    const old = new Date(2026, 11, 2, 11, 0, 0).getTime(); // 启动前很久
    const recent = new Date(2026, 11, 2, 17, 59, 0).getTime();
    const fmt = (d: Date) =>
      `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ` +
      `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:00`;
    writeLog([
      `${fmt(new Date(old))} [info] x | 接收 <- 私聊 (200) 半天前的旧账`,
      `${fmt(new Date(recent))} [info] x | 接收 <- 私聊 (201) 刚才掉线时的`,
    ]);
    const { adapter, sent } = stubAdapter();
    const service = new MissedService({
      adapter,
      archive,
      selfId: SELF,
      memoryDir,
      logFiles: () => [logFile],
      statePath,
      gapMs: 0,
      now: () => NOW,
      log: () => {},
    });
    const since = new Date(2026, 11, 2, 17, 30, 0).getTime();
    const result = await service.answer(2, { since });
    expect(result.answered).toBe(1);
    expect(sent.map((s) => s.uid)).toEqual([201]);
  });

  it("心跳：touchAlive 写下的时间能被 lastAlive 读回（用于界定停止→启动窗口）", () => {
    const service = new MissedService({
      adapter: stubAdapter().adapter,
      selfId: SELF,
      memoryDir,
      logFiles: () => [logFile],
      statePath,
      now: () => NOW,
      log: () => {},
    });
    expect(service.lastAlive()).toBeUndefined();
    service.touchAlive(NOW - 45_000);
    expect(service.lastAlive()).toBe(NOW - 45_000);
  });
});
