import { describe, expect, it } from "vitest";
import {
  isGroupSession,
  isImageType,
  isRedPacketType,
  mentionsInText,
  messageIdOf,
  stripSenderPrefix,
  stripTriggerPrefix,
} from "../src/parse";

describe("stripSenderPrefix", () => {
  it("剥掉群消息的 wxid 前缀", () => {
    expect(stripSenderPrefix("wxid_abc123:\n今天吃什么")).toBe("今天吃什么");
  });

  it("剥掉群消息的 username 前缀（纯数字）", () => {
    expect(stripSenderPrefix("12345678901:\n收到")).toBe("收到");
  });

  it("不误伤 http 链接", () => {
    expect(stripSenderPrefix("https://example.com/a")).toBe("https://example.com/a");
  });

  it("冒号后不是换行时保持原样", () => {
    expect(stripSenderPrefix("他说:你好")).toBe("他说:你好");
  });

  it("普通文本原样返回", () => {
    expect(stripSenderPrefix("早上好")).toBe("早上好");
  });
});

describe("isImageType", () => {
  it("图片消息归为图片", () => {
    expect(isImageType("图片")).toBe(true);
  });

  it("动画表情不算图片（走原逻辑，不触发看图）", () => {
    expect(isImageType("动画表情")).toBe(false);
  });

  it("文本 / 空值不算图片", () => {
    expect(isImageType("文本")).toBe(false);
    expect(isImageType("")).toBe(false);
  });
});

describe("mentionsInText", () => {
  it("识别 @昵称（窄空格 U+2005）", () => {
    expect(mentionsInText("@谨旸\u2005 在吗", ["谨旸"])).toBe(true);
  });

  it("识别全角＠", () => {
    expect(mentionsInText("＠谨旸 在吗", ["谨旸"])).toBe(true);
  });

  it("昵称列表为空时不误判", () => {
    expect(mentionsInText("@谨旸", [])).toBe(false);
    expect(mentionsInText("@谨旸", [undefined, "  "])).toBe(false);
  });

  it("没有 @ 时返回 false", () => {
    expect(mentionsInText("谨旸在吗", ["谨旸"])).toBe(false);
  });
});

describe("stripTriggerPrefix", () => {
  const triggers = ["大肥鱼", "肥鱼", "/"];

  it("命中前缀后剥掉并去掉紧跟的标点", () => {
    expect(stripTriggerPrefix("大肥鱼，讲个笑话", triggers)).toEqual({
      text: "讲个笑话",
      triggered: true,
    });
  });

  it("前缀大小写不敏感", () => {
    expect(stripTriggerPrefix("/Echo hi", ["/echo"])).toEqual({ text: "hi", triggered: true });
  });

  it("未命中时原样返回", () => {
    expect(stripTriggerPrefix("今天天气不错", triggers)).toEqual({
      text: "今天天气不错",
      triggered: false,
    });
  });

  it("只有前缀时正文为空串", () => {
    expect(stripTriggerPrefix("大肥鱼", triggers)).toEqual({ text: "", triggered: true });
  });
});

describe("其它纯函数", () => {
  it("红包/转账类型识别", () => {
    expect(isRedPacketType("红包")).toBe(true);
    expect(isRedPacketType("转账")).toBe(true);
    expect(isRedPacketType("文本")).toBe(false);
  });

  it("群会话判定", () => {
    expect(isGroupSession("12345678901@chatroom")).toBe(true);
    expect(isGroupSession("wxid_owner0001")).toBe(false);
  });

  it("幂等键必须带 shard（local_id 只在分片内唯一）", () => {
    expect(messageIdOf({ shard: "message__message_0.db", localId: 12 })).toBe(
      "message__message_0.db#12",
    );
    expect(messageIdOf({ localId: 12 })).toBe("main#12");
  });
});