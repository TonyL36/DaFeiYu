import { describe, expect, it } from "vitest";
import { parseKey } from "../src/routes/conversations.js";

describe("parseKey（会话键 → 作用域）", () => {
  it("私聊键 selfId:userId → 只有 userId（每人一份）", () => {
    expect(parseKey("10001:20001")).toEqual({ selfId: 10001, userId: 20001, groupId: null });
  });

  it("群聊键 selfId:g群号 → 只有 groupId（每群一份）", () => {
    expect(parseKey("10001:g30001")).toEqual({ selfId: 10001, userId: null, groupId: 30001 });
  });

  it("旧版群内单人键 selfId:g群号:u用户号 仍可解析（已成孤儿）", () => {
    expect(parseKey("10001:g30001:u20001")).toEqual({ selfId: 10001, userId: 20001, groupId: 30001 });
  });

  it("无法识别时三段全为 null", () => {
    expect(parseKey("garbage")).toEqual({ selfId: null, userId: null, groupId: null });
  });
});
