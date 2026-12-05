import { describe, expect, it } from "vitest";
import { parseKey } from "../src/routes/conversations.js";

describe("parseKey（会话键 → 作用域）", () => {
  it("QQ 私聊键 selfId:userId → 只有 userId（每人一份）", () => {
    expect(parseKey("10001:20001")).toEqual({ channel: "qq", selfId: "10001", userId: "20001", groupId: null });
  });

  it("QQ 群聊键 selfId:g群号 → 只有 groupId（每群一份）", () => {
    expect(parseKey("10001:g30001")).toEqual({ channel: "qq", selfId: "10001", userId: null, groupId: "30001" });
  });

  it("QQ 旧版群内单人键 selfId:g群号:u用户号 仍可解析（已成孤儿）", () => {
    expect(parseKey("10001:g30001:u20001")).toEqual({
      channel: "qq",
      selfId: "10001",
      userId: "20001",
      groupId: "30001",
    });
  });

  it("QQ 无法识别时三段全为 null", () => {
    expect(parseKey("garbage")).toEqual({ channel: "qq", selfId: null, userId: null, groupId: null });
  });

  it("微信私聊键 wechat:self:u对方wxid → 只有 userId", () => {
    expect(parseKey("wechat:wxid_self:uwxid_friend")).toEqual({
      channel: "wechat",
      selfId: "wxid_self",
      userId: "wxid_friend",
      groupId: null,
    });
  });

  it("微信群聊键 wechat:self:g群id → 只有 groupId（可为 xxx@chatroom）", () => {
    expect(parseKey("wechat:wxid_self:g12345@chatroom")).toEqual({
      channel: "wechat",
      selfId: "wxid_self",
      userId: null,
      groupId: "12345@chatroom",
    });
  });

  it("微信键无法识别时三段全为 null", () => {
    expect(parseKey("wechat:only")).toEqual({ channel: "wechat", selfId: null, userId: null, groupId: null });
  });
});
