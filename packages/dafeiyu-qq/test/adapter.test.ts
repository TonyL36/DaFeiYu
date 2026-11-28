import { describe, it, expect, vi, beforeEach } from "vitest";
import { WebSocket } from "ws";
import { QQAdapter } from "../src/adapter";
import { extractText, isMessageEvent } from "../src/types";

describe("extractText", () => {
  it("extracts text from segment array", () => {
    expect(extractText([{ type: "text", data: { text: "你好" } }])).toBe("你好");
  });

  it("ignores non-text segments", () => {
    expect(
      extractText([
        { type: "at", data: { qq: "123" } },
        { type: "text", data: { text: "在吗" } },
        { type: "face", data: { id: "1" } },
      ]),
    ).toBe("在吗");
  });

  it("handles string messages", () => {
    expect(extractText("hello")).toBe("hello");
  });

  it("returns empty string for empty segments", () => {
    expect(extractText([])).toBe("");
  });
});

describe("isMessageEvent", () => {
  it("identifies message events", () => {
    expect(isMessageEvent({ time: 1, self_id: 1, post_type: "message" } as never)).toBe(true);
  });
  it("rejects meta events", () => {
    expect(isMessageEvent({ time: 1, self_id: 1, post_type: "meta_event" } as never)).toBe(false);
  });
});

describe("QQAdapter.handleMessage", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("forwards text to the router and returns the reply content", async () => {
    const fakeResp = new Response(
      JSON.stringify({ choices: [{ message: { content: "我是大肥鱼" } }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
    const fetchMock = vi.fn().mockResolvedValue(fakeResp);
    vi.stubGlobal("fetch", fetchMock);

    const adapter = new QQAdapter({ port: 0, routerUrl: "http://test-router/v1" });
    const event = {
      time: 1,
      self_id: 10001,
      post_type: "message",
      message_type: "private",
      message_id: 1,
      user_id: 20001,
      message: [{ type: "text", data: { text: "你好" } }],
      raw_message: "你好",
    } as never;

    const reply = await adapter.handleMessage(event);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://test-router/v1/chat/completions");
    const body = JSON.parse(init.body as string);
    expect(body.messages[0].role).toBe("system");
    expect(body.messages[1].content).toBe("你好");
    expect(reply).toBe("我是大肥鱼");

    adapter.close();
  });

  it("returns null when text is empty", async () => {
    const adapter = new QQAdapter({ port: 0 });
    const event = {
      time: 1,
      self_id: 10001,
      post_type: "message",
      message_type: "private",
      message_id: 1,
      user_id: 20001,
      message: [{ type: "face", data: { id: "1" } }],
      raw_message: "",
    } as never;

    const reply = await adapter.handleMessage(event);
    expect(reply).toBeNull();

    adapter.close();
  });

  it("throws when router returns an error status", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("bad", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);

    const adapter = new QQAdapter({ port: 0 });
    const event = {
      time: 1,
      self_id: 10001,
      post_type: "message",
      message_type: "private",
      message_id: 1,
      user_id: 20001,
      message: [{ type: "text", data: { text: "hi" } }],
      raw_message: "hi",
    } as never;

    await expect(adapter.handleMessage(event)).rejects.toThrow(/router returned 500/);
    adapter.close();
  });
});

describe("QQAdapter.sendReply", () => {
  it("sends a send_msg action with group_id for group messages", () => {
    const sent: string[] = [];
    const mockWs = { send: (d: string) => sent.push(d) } as unknown as WebSocket;
    const adapter = new QQAdapter({ port: 0 });

    const event = {
      time: 1,
      self_id: 10001,
      post_type: "message",
      message_type: "group",
      message_id: 1,
      user_id: 20001,
      group_id: 30001,
      message: [{ type: "text", data: { text: "hi" } }],
      raw_message: "hi",
    } as never;

    adapter.sendReply(mockWs, event, "你好呀");

    expect(sent).toHaveLength(1);
    const action = JSON.parse(sent[0]);
    expect(action.action).toBe("send_msg");
    expect(action.params.group_id).toBe(30001);
    expect(action.params.message).toEqual([{ type: "text", data: { text: "你好呀" } }]);

    adapter.close();
  });

  it("sends a send_msg action with user_id for private messages", () => {
    const sent: string[] = [];
    const mockWs = { send: (d: string) => sent.push(d) } as unknown as WebSocket;
    const adapter = new QQAdapter({ port: 0 });

    const event = {
      time: 1,
      self_id: 10001,
      post_type: "message",
      message_type: "private",
      message_id: 1,
      user_id: 20001,
      message: [{ type: "text", data: { text: "hi" } }],
      raw_message: "hi",
    } as never;

    adapter.sendReply(mockWs, event, "你好");

    const action = JSON.parse(sent[0]);
    expect(action.params.user_id).toBe(20001);
    expect(action.params.group_id).toBeUndefined();

    adapter.close();
  });
});
