import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { Archive } from "../src/archive";
import {
  defaultIdempotencyKey,
  listKnownContacts,
  normalizeRecipients,
  sendMessage,
  type SendDeps,
} from "../src/backfill";
import { ConversationStore } from "../src/history";

const SELF = 100;
const OWNER = 1;
const FIXED = new Date(2026, 11, 2, 19, 0, 0).getTime();

let dir = "";
let sent: Array<{ to: number; text: string }> = [];
let online = true;
let archive: Archive;
let history: ConversationStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bf-"));
  sent = [];
  online = true;
  archive = new Archive({ root: join(dir, "archive"), now: () => new Date(FIXED) });
  history = new ConversationStore({ persist: { dir: join(dir, "memory") } });
});

function deps(overrides: Partial<SendDeps> = {}): SendDeps {
  return {
    ownerQQ: OWNER,
    sendAllowlist: () => [2],
    knownContacts: () => [3],
    send: (to, text) => {
      if (!online) return false;
      sent.push({ to, text });
      return true;
    },
    archive,
    history,
    selfId: SELF,
    ledger: join(dir, "backfill.jsonl"),
    now: () => FIXED,
    ...overrides,
  };
}

describe("normalizeRecipients / defaultIdempotencyKey", () => {
  it("正整数、去重、保序，非法项丢弃", () => {
    expect(normalizeRecipients([200, "201", 200, -3, 0, "abc", 2.5])).toEqual([200, 201]);
  });

  it("幂等键与收件人顺序无关，改一个字就变", () => {
    const a = defaultIdempotencyKey([2, 1], "你好");
    const b = defaultIdempotencyKey([1, 2], "你好");
    const c = defaultIdempotencyKey([1, 2], "你好！");
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});

describe("sendMessage", () => {
  it("发给主人、白名单、已有往来的人；正文纯文本化并剥掉表情标记", () => {
    const out = sendMessage(
      { to: [OWNER, 2, 3], text: "**你好** [sticker:不存在] 收到" },
      deps(),
    );
    expect(out.ok).toBe(true);
    expect(out.results.map((r) => r.to)).toEqual([OWNER, 2, 3]);
    expect(sent.every((s) => s.text === "你好 收到")).toBe(true);

    const deliveries = readFileSync(join(dir, "archive", "deliveries", "2026-12-02.jsonl"), "utf-8");
    expect(deliveries).toContain('"kind":"补发"');
    expect(history.get(ConversationStore.key(SELF, 2)).map((m) => m.role)).toEqual(["assistant"]);
  });

  it("收件人不在允许名单 → 一个都不发", () => {
    const out = sendMessage({ to: [4], text: "hi" }, deps());
    expect(out.ok).toBe(false);
    expect(out.error).toContain("允许名单");
    expect(sent).toHaveLength(0);
  });

  it("补记问题：先写 user（带 backfilled 与原时间），再写回复", () => {
    const questionAt = new Date(2026, 11, 2, 14, 51, 0).getTime();
    const out = sendMessage(
      { to: [2], text: "能继续缴", recordQuestion: { text: "满50岁还能买社保吗", at: questionAt } },
      deps(),
    );
    expect(out.ok).toBe(true);
    const list = history.get(ConversationStore.key(SELF, 2));
    expect(list.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(list[0].backfilled).toBe(true);
    expect(list[0].at).toBe(questionAt);
    expect(list[1].content).toBe("能继续缴");
  });

  it("幂等：同一请求 24h 内第二次不再发送", () => {
    const first = sendMessage({ to: [2], text: "在吗" }, deps());
    const second = sendMessage({ to: [2], text: "在吗" }, deps());
    expect(first.ok).toBe(true);
    expect(first.deduped).toBe(false);
    expect(second.deduped).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it("离线：如实失败并记录失败投递", () => {
    online = false;
    const out = sendMessage({ to: [2], text: "在吗" }, deps());
    expect(out.ok).toBe(false);
    expect(out.results[0]).toMatchObject({ to: 2, delivered: false, status: "failed" });
    const deliveries = readFileSync(join(dir, "archive", "deliveries", "2026-12-02.jsonl"), "utf-8");
    expect(deliveries).toContain('"status":"failed"');
  });

  it("参数校验：空正文、超长、未知字段都直接拒", () => {
    expect(sendMessage({ to: [2], text: "  " }, deps()).error).toContain("text 不能为空");
    expect(sendMessage({ to: [2], text: "x".repeat(2001) }, deps()).error).toContain("上限");
    expect(sendMessage({ to: [2], text: "hi", 收件人: 3 }, deps()).error).toContain("不认识的字段");
    expect(sendMessage({ to: [], text: "hi" }, deps()).error).toContain("合法 QQ 号");
  });
});

describe("listKnownContacts", () => {
  it("只认私聊会话键（跳过群与群内单人旧键）", () => {
    const memory = join(dir, "memory");
    const mkdirp = (name: string) => {
      mkdirSync(memory, { recursive: true });
      writeFileSync(join(memory, name), "", "utf-8");
    };
    mkdirp(`${SELF}%3A200.jsonl`);
    mkdirp(`${SELF}%3A201.jsonl`);
    mkdirp(`${SELF}%3Ag300.jsonl`);
    mkdirp(`${SELF}%3Ag300%3Au200.jsonl`);
    mkdirp(`999%3A202.jsonl`);
    expect(listKnownContacts(memory, SELF).sort()).toEqual([200, 201]);
    expect(existsSync(join(memory, `${SELF}%3A200.jsonl`))).toBe(true);
  });
});
