import { describe, expect, it } from "vitest";
import { toInboundMessage } from "../src/inbound";
import { scoreGroupMessage } from "../src/score";
import type { SidecarMessage } from "../src/types";

const SELF = "wxid_bot";
const GROUP = "1@chatroom";
const TRIGGERS = ["大肥鱼", "/"];

function inbound(patch: Partial<SidecarMessage> = {}) {
  return toInboundMessage(
    {
      session: GROUP,
      localId: 1,
      shard: "db",
      sortSeq: 1,
      type: "文本",
      senderWxid: "wxid_a",
      content: "你好",
      createTime: 1,
      ...patch,
    },
    { selfId: SELF, selfNicknames: ["谨旸"] },
  );
}

describe("scoreGroupMessage", () => {
  it("@ 机器人得分最高，理由含 @机器人", () => {
    const r = scoreGroupMessage(inbound({ content: "wxid_a:\n@谨旸 帮我查个东西" }), TRIGGERS);
    expect(r.score).toBeGreaterThanOrEqual(50);
    expect(r.reasons).toContain("@机器人");
  });

  it("前缀触发加「前缀」理由", () => {
    const r = scoreGroupMessage(inbound({ content: "大肥鱼 你好" }), TRIGGERS);
    expect(r.reasons).toContain("前缀「大肥鱼」");
  });

  it("疑问句加「疑问」理由", () => {
    const r = scoreGroupMessage(inbound({ content: "今天天气怎么样？" }), TRIGGERS);
    expect(r.reasons).toContain("疑问");
  });

  it("请求类加分高于纯闲聊", () => {
    const plain = scoreGroupMessage(inbound({ content: "在吗" }), TRIGGERS);
    const request = scoreGroupMessage(inbound({ content: "帮我查一下明天天气怎么样？" }), TRIGGERS);
    expect(request.score).toBeGreaterThan(plain.score);
  });
});
