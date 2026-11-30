import { describe, expect, it } from "vitest";
import { isValidTarget, sessionKey } from "../src/channel";

describe("isValidTarget", () => {
  it("接受私聊与群聊", () => {
    expect(isValidTarget({ scene: "private", id: "wxid_a" })).toBe(true);
    expect(isValidTarget({ scene: "group", id: "1@chatroom", at: ["某人"] })).toBe(true);
  });

  it("拒绝空 id / 空白 id", () => {
    expect(isValidTarget({ scene: "private", id: "" })).toBe(false);
    expect(isValidTarget({ scene: "private", id: "   " })).toBe(false);
  });

  it("拒绝非法 scene", () => {
    expect(isValidTarget({ scene: "channel" as never, id: "x" })).toBe(false);
  });

  it("at 必须是数组", () => {
    expect(isValidTarget({ scene: "group", id: "g", at: "某人" as never })).toBe(false);
  });
});

describe("sessionKey", () => {
  it("私聊键带 u 前缀", () => {
    expect(sessionKey("wechat", "wxid_self", { scene: "private", id: "wxid_a" })).toBe(
      "wechat:wxid_self:uwxid_a",
    );
  });

  it("群聊键带 g 前缀", () => {
    expect(sessionKey("wechat", "wxid_self", { scene: "group", id: "1@chatroom" })).toBe(
      "wechat:wxid_self:g1@chatroom",
    );
  });

  it("不同通道同 id 不会撞键", () => {
    expect(sessionKey("qq", "10000", { scene: "private", id: "1" })).not.toBe(
      sessionKey("wechat", "10000", { scene: "private", id: "1" }),
    );
  });
});