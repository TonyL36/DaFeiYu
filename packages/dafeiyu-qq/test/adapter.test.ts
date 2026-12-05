import { describe, it, expect, vi, beforeEach } from "vitest";
import { WebSocket } from "ws";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QQAdapter, buildVisionContent } from "../src/adapter";
import { AgentTimeoutError } from "../src/agent";
import { ConversationStore } from "../src/history";
import type { MemoryStore } from "../src/memory";
import { extractText, isMessageEvent, extractImages, isStickerImage } from "../src/types";

/** 只读注入用的假长期记忆：给一段固定文本，写入永远返回 false。 */
function fakeMemory(text: string): MemoryStore {
  return { text: () => text, maybeSummarize: async () => false } as unknown as MemoryStore;
}

// 原生 Agent / 看图现在默认开启。默认路径的用例显式关掉，避免真去 spawn dsh。
beforeEach(() => {
  process.env.DAFEIYU_QQ_AGENT = "0";
  process.env.DAFEIYU_QQ_VISION = "0";
});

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

describe("QQAdapter 上下文与长期记忆注入", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("把历史逐字与长期摘要一起发给模型（第二句接得住上文）", async () => {
    // 每次调用返回全新的 Response（body 只能被读一次）。
    const fetchMock = vi.fn(
      async (_url: string, _init: { body: string }) =>
        new Response(JSON.stringify({ choices: [{ message: { content: "接着上文说" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const adapter = new QQAdapter({
      port: 0,
      routerUrl: "http://test-router/v1",
      history: new ConversationStore({ maxMessages: 12 }),
      memory: fakeMemory("【长期摘要】\n用户在打歧路旅人"),
    });
    const event = {
      time: 1,
      self_id: 10001,
      post_type: "message",
      message_type: "private",
      message_id: 1,
      user_id: 20001,
      message: [{ type: "text", data: { text: "打到哪了" } }],
      raw_message: "打到哪了",
    } as never;

    await adapter.handleMessage(event);
    await adapter.handleMessage(event);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const body = JSON.parse(fetchMock.mock.calls[1][1].body as string);
    expect(body.messages[0].role).toBe("system");
    expect(body.messages[0].content).toContain("用户在打歧路旅人");
    // 上一轮的问答作为上文出现在第二次请求里，最后才是本轮问题。
    expect(body.messages[1]).toEqual({ role: "user", content: "打到哪了" });
    expect(body.messages[2]).toEqual({ role: "assistant", content: "接着上文说" });
    expect(body.messages[body.messages.length - 1]).toEqual({ role: "user", content: "打到哪了" });

    adapter.close();
  });
});

describe("QQAdapter 图片带上下文（onMessage 主链路）", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("发图时把长期摘要与最近逐字一起送给视觉模型", async () => {
    const fakeResp = new Response(
      JSON.stringify({ choices: [{ message: { content: "这图跟你打的那个游戏有关" } }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
    const fetchMock = vi.fn().mockResolvedValue(fakeResp);
    vi.stubGlobal("fetch", fetchMock);

    const history = new ConversationStore({ maxMessages: 12 });
    history.append("10001:20001", "user", "我在打歧路旅人");
    history.append("10001:20001", "assistant", "打到哪一章了");

    const adapter = new QQAdapter({
      port: 0,
      routerUrl: "http://test-router/v1",
      history,
      vision: true,
      memory: fakeMemory("【长期摘要】\n用户在打歧路旅人"),
    });

    const sent: string[] = [];
    const mockWs = {
      send: (d: string) => sent.push(d),
      close: () => {},
      readyState: 1,
    } as unknown as WebSocket;
    const event = {
      time: 1,
      self_id: 10001,
      post_type: "message",
      message_type: "private",
      message_id: 1,
      user_id: 20001,
      message: [
        { type: "text", data: { text: "这个呢" } },
        { type: "image", data: { url: "http://img.example.com/1.png" } },
      ],
      raw_message: "这个呢",
    } as never;

    const onMessage = (adapter as unknown as { onMessage: (ws: WebSocket, data: Buffer) => Promise<void> }).onMessage.bind(
      adapter,
    );
    await onMessage(mockWs, Buffer.from(JSON.stringify(event)));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.messages[0].role).toBe("system");
    expect(body.messages[0].content).toContain("用户在打歧路旅人");
    expect(body.messages[1]).toEqual({ role: "user", content: "我在打歧路旅人" });
    expect(body.messages[2]).toEqual({ role: "assistant", content: "打到哪一章了" });
    const last = body.messages[body.messages.length - 1];
    expect(last.role).toBe("user");
    expect(last.content[0]).toEqual({ type: "text", text: "这个呢" });
    expect(last.content[1].type).toBe("image_url");

    // 回复走的是 send_msg，结合了上文而不是只描述一张孤立的图。
    expect(sent.join("\n")).toContain("这图跟你打的那个游戏有关");

    adapter.close();
  });
});

describe("QQAdapter 表情包按「理解+回应」处理（onMessage 主链路）", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("发表情包时给表情包占位，并把「不要只描述」的看图指引放进 system", async () => {
    const fakeResp = new Response(JSON.stringify({ choices: [{ message: { content: "哈哈哈你这是在阴阳我" } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    const fetchMock = vi.fn().mockResolvedValue(fakeResp);
    vi.stubGlobal("fetch", fetchMock);

    const adapter = new QQAdapter({ port: 0, routerUrl: "http://test-router/v1", vision: true });

    const sent: string[] = [];
    const mockWs = {
      send: (d: string) => sent.push(d),
      close: () => {},
      readyState: 1,
    } as unknown as WebSocket;
    // NapCat 给表情包的 image 段带 sub_type:1（见 napcat-shell/logs 实证）。
    const event = {
      time: 1,
      self_id: 10001,
      post_type: "message",
      message_type: "private",
      message_id: 1,
      user_id: 20001,
      message: [
        { type: "image", data: { url: "https://multimedia.nt.qq.com.cn/x.gif", sub_type: 1 } },
      ],
      raw_message: "[CQ:image,file=x.gif,sub_type=1,url=https://multimedia.nt.qq.com.cn/x.gif]",
    } as never;

    const onMessage = (
      adapter as unknown as { onMessage: (ws: WebSocket, data: Buffer) => Promise<void> }
    ).onMessage.bind(adapter);
    await onMessage(mockWs, Buffer.from(JSON.stringify(event)));

    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.messages[0].role).toBe("system");
    expect(body.messages[0].content).toContain("不要只做视觉描述");
    expect(body.messages[0].content).toContain("表情包");
    const last = body.messages[body.messages.length - 1];
    expect(last.content[0]).toEqual({ type: "text", text: "（对方发来一个表情包，没有配文字）" });
    // 回应的是情绪，而不是描述画面。
    expect(sent.join("\n")).toContain("阴阳我");

    adapter.close();
  });
});

describe("extractImages 保留表情包元数据", () => {
  it("array 形式：保留 sub_type，识别为表情包", () => {
    const imgs = extractImages([{ type: "image", data: { file: "x.gif", sub_type: 1, summary: "" } }]);
    expect(imgs[0].subType).toBe(1);
    expect(isStickerImage(imgs[0])).toBe(true);
  });

  it("CQ 字符串形式：解析 sub_type 与 url", () => {
    const imgs = extractImages("[CQ:image,file=x.gif,sub_type=1,url=https://a/x.gif]");
    expect(imgs[0].subType).toBe(1);
    expect(imgs[0].url).toBe("https://a/x.gif");
    expect(isStickerImage(imgs[0])).toBe(true);
  });

  it("普通图片（无 sub_type）不算表情包", () => {
    const imgs = extractImages([{ type: "image", data: { url: "https://a/1.png" } }]);
    expect(imgs[0].subType).toBeUndefined();
    expect(isStickerImage(imgs[0])).toBe(false);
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

  it("没被解析成图片的 [sticker:] 标记不会当正文发出去", () => {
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

    adapter.sendReply(mockWs, event, "好的[sticker:绝对不存在的名字]收到");

    expect(sent).toHaveLength(1);
    const action = JSON.parse(sent[0]);
    expect(action.params.message).toEqual([{ type: "text", data: { text: "好的收到" } }]);

    adapter.close();
  });
});

describe("QQAdapter 群聊按「每群一份」隔离，并标注发言人", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("同一个群共用一个会话键，进模型前带上「昵称(QQ号)：」前缀", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init: { body: string }) =>
        new Response(JSON.stringify({ choices: [{ message: { content: "收到" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const history = new ConversationStore({ maxMessages: 12 });
    const adapter = new QQAdapter({ port: 0, routerUrl: "http://test-router/v1", history });

    const groupEvent = (userId: number, card: string, text: string) =>
      ({
        time: 1,
        self_id: 10001,
        post_type: "message",
        message_type: "group",
        message_id: 1,
        user_id: userId,
        group_id: 30001,
        sender: { user_id: userId, card },
        message: [{ type: "text", data: { text } }],
        raw_message: text,
      }) as never;

    await adapter.handleMessage(groupEvent(20001, "阿甲", "早上好"));
    await adapter.handleMessage(groupEvent(20002, "阿乙", "中午好"));

    // 键是 selfId:g群号（每群一份）；两个人的发言落在同一份记忆里。
    const key = "10001:g30001";
    const stored = history.get(key).map((m) => m.content);
    expect(stored).toContain("阿甲(20001)：早上好");
    expect(stored).toContain("阿乙(20002)：中午好");
    // 不再按「群内每人一份」各存——旧键不该再被写入。
    expect(history.get("10001:20001")).toHaveLength(0);
    expect(history.get("10001:g30001:u20001")).toHaveLength(0);

    // 第二个人发言时，群里上一轮发言作为上文出现，且带前缀，谁说的分得清。
    const body = JSON.parse(fetchMock.mock.calls[1][1].body as string);
    expect(body.messages[1]).toEqual({ role: "user", content: "阿甲(20001)：早上好" });
    expect(body.messages[body.messages.length - 1]).toEqual({ role: "user", content: "阿乙(20002)：中午好" });

    adapter.close();
  });

  it("私聊不加前缀，键仍是 selfId:userId", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: "在" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const history = new ConversationStore({ maxMessages: 12 });
    const adapter = new QQAdapter({ port: 0, routerUrl: "http://test-router/v1", history });
    const event = {
      time: 1,
      self_id: 10001,
      post_type: "message",
      message_type: "private",
      message_id: 1,
      user_id: 20001,
      sender: { user_id: 20001, card: "阿甲" },
      message: [{ type: "text", data: { text: "你好" } }],
      raw_message: "你好",
    } as never;

    await adapter.handleMessage(event);

    expect(history.get("10001:20001").map((m) => m.content)).toContain("你好");
    expect(history.get("10001:20001").map((m) => m.content)).not.toContain("阿甲(20001)：你好");

    adapter.close();
  });
});

describe("QQAdapter 主动推送计入会话历史（B站日报可追问）", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("sendPrivate 推送后再追问，模型能看到被推送的日报作为上文", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init: { body: string }) =>
        new Response(JSON.stringify({ choices: [{ message: { content: "因为信息密度高" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const history = new ConversationStore({ maxMessages: 12 });
    const adapter = new QQAdapter({ port: 0, routerUrl: "http://test-router/v1", history });

    const sent: string[] = [];
    const mockWs = {
      send: (d: string) => sent.push(d),
      close: () => {},
      readyState: 1,
    } as unknown as WebSocket;
    const onMessage = (
      adapter as unknown as { onMessage: (ws: WebSocket, data: Buffer) => Promise<void> }
    ).onMessage.bind(adapter);
    // 先登记连接（心跳事件也带 self_id），模拟 NapCat 已连上。
    await onMessage(mockWs, Buffer.from(JSON.stringify({ time: 1, self_id: 10001, post_type: "meta_event" })));

    const ok = adapter.sendPrivate(20001, "今日B站日报：1. xxx 2. yyy");
    expect(ok).toBe(true);
    expect(sent.join("\n")).toContain("今日B站日报");
    // 关键不变量：推送内容进了该私聊会话历史。
    expect(history.get("10001:20001").map((m) => m.content)).toContain("今日B站日报：1. xxx 2. yyy");

    // 用户追问：本轮请求必须带上被推送的日报作为上文，模型不再「没接上上下文」。
    const event = {
      time: 2,
      self_id: 10001,
      post_type: "message",
      message_type: "private",
      message_id: 2,
      user_id: 20001,
      message: [{ type: "text", data: { text: "为什么值得" } }],
      raw_message: "为什么值得",
    } as never;
    await adapter.handleMessage(event);

    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.messages[1]).toEqual({ role: "assistant", content: "今日B站日报：1. xxx 2. yyy" });
    expect(body.messages[body.messages.length - 1]).toEqual({ role: "user", content: "为什么值得" });

    adapter.close();
  });

  it("离线时只发不记，不产生幻觉上下文", () => {
    const history = new ConversationStore({ maxMessages: 12 });
    const adapter = new QQAdapter({ port: 0, history });

    expect(adapter.sendPrivate(20001, "没连上就不该记账")).toBe(false);
    expect(history.get("10001:20001")).toHaveLength(0);

    adapter.close();
  });
});

describe("QQAdapter native agent", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("uses the injected agent and skips the router", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const agent = { ask: async () => "本鱼在，说吧" };

    const adapter = new QQAdapter({ port: 0, agent: agent as never, ownerId: 20001 });
    const event = {
      time: 1,
      self_id: 10001,
      post_type: "message",
      message_type: "private",
      message_id: 1,
      user_id: 20001,
      message: [{ type: "text", data: { text: "在吗" } }],
      raw_message: "在吗",
    } as never;

    const reply = await adapter.handleMessage(event);
    expect(reply).toBe("本鱼在，说吧");
    expect(fetchMock).not.toHaveBeenCalled();

    adapter.close();
  });

  it("falls back to the router when the agent throws", async () => {
    const fakeResp = new Response(JSON.stringify({ choices: [{ message: { content: "回退回答" } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    const fetchMock = vi.fn().mockResolvedValue(fakeResp);
    vi.stubGlobal("fetch", fetchMock);
    const agent = {
      ask: async () => {
        throw new Error("agent blew up");
      },
    };

    const adapter = new QQAdapter({
      port: 0,
      routerUrl: "http://test-router/v1",
      agent: agent as never,
      ownerId: 20001,
    });
    const event = {
      time: 1,
      self_id: 10001,
      post_type: "message",
      message_type: "private",
      message_id: 1,
      user_id: 20001,
      message: [{ type: "text", data: { text: "在吗" } }],
      raw_message: "在吗",
    } as never;

    const reply = await adapter.handleMessage(event);
    expect(reply).toBe("回退回答");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    adapter.close();
  });

  it("非主人借不到主人的全工具 Agent：没有受限 Agent 就走单轮转发", async () => {
    const fakeResp = new Response(JSON.stringify({ choices: [{ message: { content: "路由回答" } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    const fetchMock = vi.fn().mockResolvedValue(fakeResp);
    vi.stubGlobal("fetch", fetchMock);
    const ask = vi.fn(async () => "来自全工具 Agent");

    const adapter = new QQAdapter({ port: 0, routerUrl: "http://test-router/v1", agent: { ask } as never });
    const event = {
      time: 1,
      self_id: 10001,
      post_type: "message",
      message_type: "private",
      message_id: 1,
      user_id: 20001,
      message: [{ type: "text", data: { text: "在吗" } }],
      raw_message: "在吗",
    } as never;

    const reply = await adapter.handleMessage(event);
    expect(ask).not.toHaveBeenCalled();
    expect(reply).toBe("路由回答");

    adapter.close();
  });

  it("主人那条链路超时：主动私聊告知，回退回答照发", async () => {
    const fakeResp = new Response(JSON.stringify({ choices: [{ message: { content: "回退回答" } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(fakeResp));
    const agent = {
      ask: async () => {
        throw new AgentTimeoutError(900_000);
      },
    };

    const adapter = new QQAdapter({
      port: 0,
      routerUrl: "http://test-router/v1",
      agent: agent as never,
      ownerId: 20001,
      agentTimeoutMs: 900_000,
    });
    const notify = vi.spyOn(adapter, "sendPrivate").mockReturnValue(true);
    const event = {
      time: 1,
      self_id: 10001,
      post_type: "message",
      message_type: "private",
      message_id: 1,
      user_id: 20001,
      message: [{ type: "text", data: { text: "帮我查一下" } }],
      raw_message: "帮我查一下",
    } as never;

    const reply = await adapter.handleMessage(event);
    expect(reply).toBe("回退回答");
    expect(notify).toHaveBeenCalledTimes(1);
    const [uid, text] = notify.mock.calls[0] as [number, string];
    expect(uid).toBe(20001);
    expect(text).toContain("超时");
    expect(text).toContain("15 分钟");
    expect(text).toContain("没查证");

    adapter.close();
  });

  it("主人那条链路给了空答案：也要主动说，而不是静默换成单轮回答", async () => {
    const fakeResp = new Response(JSON.stringify({ choices: [{ message: { content: "回退回答" } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(fakeResp));
    const agent = { ask: async () => null };

    const adapter = new QQAdapter({
      port: 0,
      routerUrl: "http://test-router/v1",
      agent: agent as never,
      ownerId: 20001,
    });
    const notify = vi.spyOn(adapter, "sendPrivate").mockReturnValue(true);
    const event = {
      time: 1,
      self_id: 10001,
      post_type: "message",
      message_type: "private",
      message_id: 1,
      user_id: 20001,
      message: [{ type: "text", data: { text: "在吗" } }],
      raw_message: "在吗",
    } as never;

    await adapter.handleMessage(event);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(String(notify.mock.calls[0]?.[1])).toContain("没跑成");

    adapter.close();
  });

  it("非主人没有受限 Agent、只走单轮转发：不会误给主人发失败告知", async () => {
    const fakeResp = new Response(JSON.stringify({ choices: [{ message: { content: "路由器回答" } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(fakeResp));
    const guest = {
      ask: async () => {
        throw new Error("guest agent blew up");
      },
    };

    const adapter = new QQAdapter({
      port: 0,
      routerUrl: "http://test-router/v1",
      agent: guest as never,
      ownerId: 20001,
    });
    // 测试里没有受限 Agent，非主人本来就只走单轮转发；这里确认不会误把主人当收件人。
    const notify = vi.spyOn(adapter, "sendPrivate").mockReturnValue(true);
    const event = {
      time: 1,
      self_id: 10001,
      post_type: "message",
      message_type: "private",
      message_id: 1,
      user_id: 20002,
      message: [{ type: "text", data: { text: "在吗" } }],
      raw_message: "在吗",
    } as never;

    const reply = await adapter.handleMessage(event);
    expect(reply).toBe("路由器回答");
    expect(notify).not.toHaveBeenCalled();

    adapter.close();
  });

  it("面板改单轮上限：热更新到 Agent，不重启进程", () => {
    const setTimeoutMs = vi.fn();
    const agent = { ask: async () => "嗯", setTimeoutMs };

    const adapter = new QQAdapter({ port: 0, agent: agent as never, ownerId: 20001 });
    adapter.applyConfig({ ownerQQ: 20001, groups: [], historyMaxMessages: 12, agentTimeoutMs: 600_000 });

    expect(setTimeoutMs).toHaveBeenCalledWith(600_000);
    adapter.close();
  });
});

describe("QQAdapter defaults", () => {
  it("wires the native agent by default when DAFEIYU_QQ_AGENT is unset", () => {
    const prevAgent = process.env.DAFEIYU_QQ_AGENT;
    const prevBin = process.env.DAFEIYU_DSH_BIN;
    const prevOverlay = process.env.DAFEIYU_QQ_AGENT_OVERLAY;
    const bin = join(tmpdir(), "fake-dsh-bin.js");
    writeFileSync(bin, "//");
    process.env.DAFEIYU_DSH_BIN = bin;
    process.env.DAFEIYU_QQ_AGENT_OVERLAY = join(tmpdir(), "fake-overlay.yml");
    delete process.env.DAFEIYU_QQ_AGENT;

    const adapter = new QQAdapter({ port: 0 });
    expect(adapter.agentEnabled).toBe(true);
    adapter.close();

    process.env.DAFEIYU_QQ_AGENT = prevAgent ?? "0";
    if (prevBin === undefined) delete process.env.DAFEIYU_DSH_BIN;
    else process.env.DAFEIYU_DSH_BIN = prevBin;
    if (prevOverlay === undefined) delete process.env.DAFEIYU_QQ_AGENT_OVERLAY;
    else process.env.DAFEIYU_QQ_AGENT_OVERLAY = prevOverlay;
  });
});

describe("buildVisionContent", () => {
  it("builds a text + image_url content array", () => {
    const content = buildVisionContent("看看这个", ["http://img/1.png"]);
    expect(content[0]).toEqual({ type: "text", text: "看看这个" });
    expect(content[1]).toEqual({ type: "image_url", image_url: { url: "http://img/1.png" } });
  });

  it("无配文时给中性占位，不再引导「描述你看到了什么」，并封顶 3 张图", () => {
    const content = buildVisionContent("", ["a", "b", "c", "d"]);
    const text = (content[0] as { text: string }).text;
    expect(text).toBe("（对方发来一张图片，没有配文字）");
    expect(text).not.toContain("说说你看到了什么");
    expect(content).toHaveLength(4); // 1 text + 3 images
  });

  it("表情包（isSticker）用表情包占位", () => {
    const content = buildVisionContent("", ["a"], true);
    expect((content[0] as { text: string }).text).toBe("（对方发来一个表情包，没有配文字）");
  });

  it("有配文时原样透传用户文字（表情包也一样）", () => {
    const content = buildVisionContent("这是什么梗", ["a"], true);
    expect((content[0] as { text: string }).text).toBe("这是什么梗");
  });
});
