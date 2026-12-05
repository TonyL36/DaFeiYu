import { describe, expect, it } from "vitest";
import { toInboundMessage } from "../src/inbound";
import type { SidecarMessage } from "../src/types";

const SELF = "wxid_bot0001";
const OWNER = "wxid_owner0001";
const GROUP = "12345678901@chatroom";

function makeMessage(patch: Partial<SidecarMessage> = {}): SidecarMessage {
  return {
    session: OWNER,
    localId: 1,
    shard: "message__message_0.db",
    sortSeq: 1,
    type: "文本",
    senderWxid: OWNER,
    senderName: "主",
    content: "你好",
    createTime: 1_796_000_000,
    ...patch,
  };
}

describe("toInboundMessage", () => {
  it("私聊归一化成 scene=private、u 前缀会话键、无 groupId", () => {
    const inbound = toInboundMessage(makeMessage(), { selfId: SELF, selfNicknames: ["谨旸"] });
    expect(inbound.channel).toBe("wechat");
    expect(inbound.scene).toBe("private");
    expect(inbound.conversationKey).toBe(`wechat:${SELF}:u${OWNER}`);
    expect(inbound.groupId).toBeUndefined();
    expect(inbound.mentionsSelf).toBe(false);
    expect(inbound.text).toBe("你好");
  });

  it("群聊归一化成 scene=group、g 前缀会话键、带 groupId", () => {
    const inbound = toInboundMessage(
      makeMessage({ session: GROUP, senderWxid: "wxid_member", content: "wxid_member:\n大肥鱼 在吗" }),
      { selfId: SELF, selfNicknames: ["谨旸"] },
    );
    expect(inbound.scene).toBe("group");
    expect(inbound.conversationKey).toBe(`wechat:${SELF}:g${GROUP}`);
    expect(inbound.groupId).toBe(GROUP);
    expect(inbound.text).toBe("大肥鱼 在吗");
  });

  it("群消息剥掉 wxid 前缀后进 text，@ 到机器人时 mentionsSelf=true", () => {
    const inbound = toInboundMessage(
      makeMessage({
        session: GROUP,
        senderWxid: "wxid_member",
        content: "wxid_member:\n@谨旸\u2005 在吗",
      }),
      { selfId: SELF, selfNicknames: ["谨旸"] },
    );
    expect(inbound.text).toBe("@谨旸\u2005 在吗");
    expect(inbound.mentionsSelf).toBe(true);
  });

  it("幂等键带 shard（local_id 只在分片内唯一）", () => {
    const inbound = toInboundMessage(makeMessage({ localId: 12 }), { selfId: SELF, selfNicknames: [] });
    expect(inbound.messageId).toBe("message__message_0.db#12");
  });
});
