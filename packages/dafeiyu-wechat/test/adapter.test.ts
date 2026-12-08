import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IMAGE_UNSUPPORTED_REPLY, WeChatAdapter } from "../src/adapter";
import type { WeChatAgent } from "../src/agent";
import type { WeChatConfig } from "../src/config";
import { HistoryStore } from "../src/history";
import { GroupPluginRegistry } from "../src/plugins";
import type { SidecarPort } from "../src/sidecar";
import type { Segment, Sticker, StickerPort } from "../src/sticker";
import type { SidecarMessage, SidecarSendResponse } from "../src/types";

const OWNER = "wxid_owner0001";
const SELF = "wxid_bot0001";
const GROUP = "12345678901@chatroom";

function makeConfig(patch: Partial<WeChatConfig> = {}): WeChatConfig {
  return {
    enabled: true,
    ownerWxid: OWNER,
    ownerAlias: "abcd10001",
    groups: [GROUP],
    groupTriggers: ["大肥鱼", "/"],
    groupReplyWindowMs: 60_000,
    groupReplyMax: 2,
    groupReplyMode: "quote",
    groupReplyStrategy: "mention",
    historyMaxMessages: 12,
    windowX: 80,
    windowY: 40,
    windowWidth: 1180,
    windowHeight: 980,
    sidecarPort: 8082,
    controlPort: 8083,
    ...patch,
  };
}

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

interface FakeSidecar extends SidecarPort {
  sends: Array<{ to: string; text: string }>;
  groupSends: Array<{ group: string; text: string; at?: string[]; quote?: string }>;
  images: Array<{ to: string; path: string }>;
}

function makeSidecar(
  result: SidecarSendResponse = { ok: true },
  imageResult: SidecarSendResponse = result,
): FakeSidecar {
  const sends: FakeSidecar["sends"] = [];
  const groupSends: FakeSidecar["groupSends"] = [];
  const images: FakeSidecar["images"] = [];
  return {
    sends,
    groupSends,
    images,
    health: async () => ({ ok: true, dbReady: true, guiReady: true, listenerRunning: false }),
    self: async () => null,
    sessions: async () => [],
    messages: async () => [],
    send: async (to, text) => {
      sends.push({ to, text });
      return result;
    },
    sendGroup: async (group, text, at, quote) => {
      groupSends.push({ group, text, at, quote });
      return result;
    },
    sendImage: async (to, path) => {
      images.push({ to, path });
      return imageResult;
    },
    listenerStart: async () => true,
    listenerStop: async () => true,
    releaseForeground: async () => {},
    prepareWindow: async () => ({ ok: true }),
  };
}

function fakeSticker(name: string, emotion = "开心"): Sticker {
  return {
    id: `大肥鱼/${name}`,
    pack: "大肥鱼",
    stem: name,
    code: "10N01",
    name,
    file: `${name}.gif`,
    hash: "",
    bytes: 1024,
    frames: 8,
    w: 100,
    h: 100,
    emotion,
  };
}

/** 极简 StickerPort 替身：`[sticker:xxx]` 解析成一张「已存在」的假图。 */
function makeSticker(): StickerPort {
  return {
    ready: async () => {},
    emotions: ["开心", "无语"],
    searchTheme: async (theme) => fakeSticker(theme),
    pick: async (ref) => fakeSticker(ref),
    ensureFile: async (ref) => `/fake/${typeof ref === "string" ? ref : ref.name}.gif`,
    parseReply: async (text) => {
      const out: Segment[] = [];
      let last = 0;
      for (const m of text.matchAll(/\[sticker:([^\]\n]{1,80})\]/gu)) {
        if (m.index! > last) out.push({ type: "text", text: text.slice(last, m.index) });
        out.push({ type: "sticker", ref: m[1], sticker: fakeSticker(m[1]) });
        last = m.index! + m[0].length;
      }
      if (last < text.length) out.push({ type: "text", text: text.slice(last) });
      return out;
    },
    random: async () => fakeSticker("随机"),
  };
}

function makeAgent(answer: string | null = "好的呀") {
  const calls: Array<{ text: string; scene: string; senderName: string }> = [];
  const agent = {
    calls,
    ask: async (text: string, _history: unknown, scene: "private" | "group", senderName: string) => {
      calls.push({ text, scene, senderName });
      return answer;
    },
  };
  return { agent: agent as unknown as WeChatAgent, calls };
}

function makeAdapter(options: {
  config?: Partial<WeChatConfig>;
  sidecar?: FakeSidecar;
  agent?: WeChatAgent;
  guestAgent?: WeChatAgent;
  plugins?: GroupPluginRegistry;
  sticker?: StickerPort;
  now?: () => number;
  persona?: string;
  routerUrl?: string;
  vision?: boolean;
} = {}) {
  const sidecar = options.sidecar ?? makeSidecar();
  const config = makeConfig(options.config);
  const adapter = new WeChatAdapter({
    config,
    sidecar,
    agent: options.agent,
    guestAgent: options.guestAgent,
    history: new HistoryStore({ maxMessages: config.historyMaxMessages }),
    plugins: options.plugins,
    sticker: options.sticker,
    now: options.now,
    log: () => {},
    self: { wxid: SELF, nick: "谨旸" },
    persona: options.persona,
    routerUrl: options.routerUrl,
    vision: options.vision,
  });
  return { adapter, sidecar, config };
}

describe("私聊", () => {
  it("主人私聊用完整 Agent 并把回复发回私聊", async () => {
    const owner = makeAgent("主人专属回复");
    const guest = makeAgent("访客回复");
    const { adapter, sidecar } = makeAdapter({ agent: owner.agent, guestAgent: guest.agent });

    const result = await adapter.ingest(makeMessage());

    expect(result).toEqual({ action: "replied", reply: "主人专属回复" });
    expect(owner.calls).toHaveLength(1);
    expect(guest.calls).toHaveLength(0);
    expect(sidecar.sends).toEqual([{ to: OWNER, text: "主人专属回复" }]);
  });

  it("非主人私聊走受限 Agent", async () => {
    const owner = makeAgent("主人");
    const guest = makeAgent("访客");
    const { adapter, sidecar } = makeAdapter({ agent: owner.agent, guestAgent: guest.agent });

    const result = await adapter.ingest(
      makeMessage({ senderWxid: "wxid_stranger", senderName: "陌生人" }),
    );

    expect(result.action).toBe("replied");
    expect(guest.calls).toHaveLength(1);
    expect(owner.calls).toHaveLength(0);
    expect(sidecar.sends[0].to).toBe("wxid_stranger");
  });

  it("没有 guestAgent 时非主人借不到完整 Agent（宁可回失败，也不提权）", async () => {
    const owner = makeAgent("回复");
    const { adapter, sidecar } = makeAdapter({ agent: owner.agent });
    const result = await adapter.ingest(makeMessage({ senderWxid: "wxid_stranger" }));
    expect(result.action).toBe("failed");
    expect(owner.calls).toHaveLength(0);
    expect(sidecar.sends).toHaveLength(0);
  });

  it("空正文不回", async () => {
    const { adapter, sidecar } = makeAdapter({ agent: makeAgent().agent });
    const result = await adapter.ingest(makeMessage({ content: "   " }));
    expect(result.action).toBe("ignored-empty");
    expect(sidecar.sends).toHaveLength(0);
  });

  it("自己的消息不回（避免自激）", async () => {
    const agent = makeAgent();
    const { adapter, sidecar } = makeAdapter({ agent: agent.agent });
    const result = await adapter.ingest(makeMessage({ senderWxid: SELF }));
    expect(result.action).toBe("ignored-self");
    expect(agent.calls).toHaveLength(0);
    expect(sidecar.sends).toHaveLength(0);
  });

  it("同一条消息重复推送只处理一次", async () => {
    const agent = makeAgent();
    const { adapter, sidecar } = makeAdapter({ agent: agent.agent });
    const message = makeMessage();
    await adapter.ingest(message);
    const second = await adapter.ingest(message);
    expect(second.action).toBe("ignored-duplicate");
    expect(agent.calls).toHaveLength(1);
    expect(sidecar.sends).toHaveLength(1);
  });

  it("Agent 无产出时记为 failed 且不发送", async () => {
    const { adapter, sidecar } = makeAdapter({ agent: makeAgent(null).agent });
    const result = await adapter.ingest(makeMessage());
    expect(result.action).toBe("failed");
    expect(sidecar.sends).toHaveLength(0);
  });

  it("sidecar 发送失败时记为 failed 并带原因", async () => {
    const sidecar = makeSidecar({ ok: false, reason: "窗口未就绪" });
    const { adapter } = makeAdapter({ agent: makeAgent().agent, sidecar });
    const result = await adapter.ingest(makeMessage());
    expect(result).toMatchObject({ action: "failed", reason: "窗口未就绪" });
  });

  it("回复先转纯文本再发送", async () => {
    const { adapter, sidecar } = makeAdapter({
      agent: makeAgent("**加粗**\n- 第一条\n- 第二条").agent,
    });
    await adapter.ingest(makeMessage());
    expect(sidecar.sends[0].text).toBe("加粗\n· 第一条\n· 第二条");
  });

  it("超长回复按微信气泡切成多段", async () => {
    const long = "字".repeat(1200);
    const { adapter, sidecar } = makeAdapter({ agent: makeAgent(long).agent });
    await adapter.ingest(makeMessage());
    expect(sidecar.sends.length).toBeGreaterThan(1);
    expect(sidecar.sends.every((s) => s.text.length <= 500)).toBe(true);
  });
});

describe("表情包（仅私聊）", () => {
  it("回复里的 [sticker:xxx] 拆成文字 + 图片两条发送", async () => {
    const { adapter, sidecar } = makeAdapter({
      agent: makeAgent("好耶[sticker:开心]").agent,
      sticker: makeSticker(),
    });
    const result = await adapter.ingest(makeMessage());
    expect(result.action).toBe("replied");
    expect(sidecar.sends).toEqual([{ to: OWNER, text: "好耶" }]);
    expect(sidecar.images).toEqual([{ to: OWNER, path: "/fake/开心.gif" }]);
  });

  it("表情发送失败时跳过该段，不发 [表情包:x] 字面", async () => {
    const sidecar = makeSidecar({ ok: true }, { ok: false, reason: "窗口未就绪" });
    const { adapter } = makeAdapter({
      sidecar,
      agent: makeAgent("好耶[sticker:开心]").agent,
      sticker: makeSticker(),
    });
    const result = await adapter.ingest(makeMessage());
    expect(result.action).toBe("replied");
    expect(sidecar.sends.map((s) => s.text)).toEqual(["好耶"]);
    expect(sidecar.sends.some((s) => s.text.includes("表情包"))).toBe(false);
  });

  it("解析残留的 [sticker:xx] 文本也会被剥掉（微信旧拷贝的漏点）", async () => {
    const leaky: StickerPort = {
      ...makeSticker(),
      // 旧版 parseReply 未命中时会把标记留在 text 段里；出站必须再兜一层。
      parseReply: async () => [{ type: "text", text: "羡慕你能亲眼看到。[sticker:羡慕]" }],
    };
    const { adapter, sidecar } = makeAdapter({
      agent: makeAgent("羡慕你能亲眼看到。[sticker:羡慕]").agent,
      sticker: leaky,
    });
    const result = await adapter.ingest(makeMessage());
    expect(result.action).toBe("replied");
    expect(sidecar.sends.map((s) => s.text)).toEqual(["羡慕你能亲眼看到。"]);
  });

  it("用户说「发个开心表情包」直接发图，不惊动 Agent", async () => {
    const agent = makeAgent("不该被调用");
    const { adapter, sidecar } = makeAdapter({ agent: agent.agent, sticker: makeSticker() });
    const result = await adapter.ingest(makeMessage({ content: "发个开心表情包" }));
    expect(result.action).toBe("replied");
    expect(agent.calls).toHaveLength(0);
    expect(sidecar.images).toEqual([{ to: OWNER, path: "/fake/开心.gif" }]);
    expect(sidecar.sends).toHaveLength(0);
  });

  it("群聊里即使出现表情标记也只发纯文字", async () => {
    const { adapter, sidecar } = makeAdapter({
      guestAgent: makeAgent("好耶[sticker:开心]").agent,
      sticker: makeSticker(),
    });
    const result = await adapter.ingest(
      makeMessage({
        session: GROUP,
        senderWxid: "wxid_member",
        senderName: "小明",
        content: "大肥鱼 在吗",
      }),
    );
    expect(result.action).toBe("replied");
    expect(sidecar.images).toHaveLength(0);
    expect(sidecar.groupSends[0].text).toBe("好耶");
  });
});

describe("群聊", () => {
  it("不在白名单的群一律不回（连 Agent 都不调）", async () => {
    const agent = makeAgent();
    const { adapter, sidecar } = makeAdapter({ agent: agent.agent, config: { groups: [] } });
    const result = await adapter.ingest(
      makeMessage({ session: GROUP, senderWxid: "wxid_member", content: "大肥鱼 你好" }),
    );
    expect(result.action).toBe("ignored-group-not-whitelisted");
    expect(agent.calls).toHaveLength(0);
    expect(sidecar.groupSends).toHaveLength(0);
  });

  it("默认引用模式：群回复带原消息引用", async () => {
    const guest = makeAgent("群里的回复");
    const { adapter, sidecar } = makeAdapter({ guestAgent: guest.agent });
    const result = await adapter.ingest(
      makeMessage({
        session: GROUP,
        senderWxid: "wxid_member",
        senderName: "小明",
        content: "wxid_member:\n大肥鱼 讲个笑话",
      }),
    );
    expect(result).toEqual({ action: "replied", reply: "群里的回复" });
    expect(guest.calls[0]).toMatchObject({ text: "讲个笑话", scene: "group", senderName: "小明" });
    expect(sidecar.groupSends).toEqual([
      { group: GROUP, text: "群里的回复", at: undefined, quote: "大肥鱼 讲个笑话" },
    ]);
  });

  it("@ 模式：群回复 @ 发起人", async () => {
    const guest = makeAgent("群里的回复");
    const { adapter, sidecar } = makeAdapter({
      guestAgent: guest.agent,
      config: { groupReplyMode: "at" },
    });
    const result = await adapter.ingest(
      makeMessage({
        session: GROUP,
        senderWxid: "wxid_member",
        senderName: "小明",
        content: "wxid_member:\n大肥鱼 讲个笑话",
      }),
    );
    expect(result).toEqual({ action: "replied", reply: "群里的回复" });
    expect(sidecar.groupSends).toEqual([
      { group: GROUP, text: "群里的回复", at: ["小明"], quote: undefined },
    ]);
  });

  it("text 模式：群回复纯文本直发", async () => {
    const guest = makeAgent("群里的回复");
    const { adapter, sidecar } = makeAdapter({
      guestAgent: guest.agent,
      config: { groupReplyMode: "text" },
    });
    const result = await adapter.ingest(
      makeMessage({
        session: GROUP,
        senderWxid: "wxid_member",
        senderName: "小明",
        content: "wxid_member:\n大肥鱼 讲个笑话",
      }),
    );
    expect(result).toEqual({ action: "replied", reply: "群里的回复" });
    expect(sidecar.groupSends).toEqual([
      { group: GROUP, text: "群里的回复", at: undefined, quote: undefined },
    ]);
  });

  it("@ 机器人也能触发，且正文保留原样", async () => {
    const guest = makeAgent("在的");
    const built = makeAdapter({ guestAgent: guest.agent });
    const result = await built.adapter.ingest(
      makeMessage({
        session: GROUP,
        senderWxid: "wxid_member",
        senderName: "小明",
        content: "wxid_member:\n@谨旸\u2005 在吗",
      }),
    );
    expect(result.action).toBe("replied");
    expect(guest.calls[0].text).toContain("@谨旸");
  });

  it("未触发（既没 @ 也没前缀）不回", async () => {
    const agent = makeAgent();
    const { adapter } = makeAdapter({ guestAgent: agent.agent });
    const result = await adapter.ingest(
      makeMessage({ session: GROUP, senderWxid: "wxid_member", content: "今天好热" }),
    );
    expect(result.action).toBe("ignored-group-not-triggered");
    expect(agent.calls).toHaveLength(0);
  });

  it("群回复限流：窗口内超过上限后不再回复", async () => {
    const agent = makeAgent("回");
    let now = 1_000_000;
    const { adapter } = makeAdapter({ guestAgent: agent.agent, now: () => now });
    const send = (localId: number) =>
      adapter.ingest(
        makeMessage({
          session: GROUP,
          localId,
          senderWxid: "wxid_member",
          senderName: "小明",
          content: "大肥鱼 你好",
        }),
      );

    expect((await send(1)).action).toBe("replied");
    now += 1_000;
    expect((await send(2)).action).toBe("replied");
    now += 1_000;
    expect((await send(3)).action).toBe("rate-limited");
    expect(agent.calls).toHaveLength(2);
  });

  it("限流窗口过去后恢复回复", async () => {
    const agent = makeAgent("回");
    let now = 1_000_000;
    const { adapter } = makeAdapter({ guestAgent: agent.agent, now: () => now });
    const send = (localId: number) =>
      adapter.ingest(
        makeMessage({
          session: GROUP,
          localId,
          senderWxid: "wxid_member",
          senderName: "小明",
          content: "大肥鱼 你好",
        }),
      );
    await send(1);
    await send(2);
    now += 61_000;
    expect((await send(3)).action).toBe("replied");
  });

  it("红包只识别不抢，并触发扩展钩子", async () => {
    const hook = vi.fn();
    const plugins = new GroupPluginRegistry([], () => {});
    plugins.registerRedPacketHook(hook);
    const agent = makeAgent();
    const { adapter, sidecar } = makeAdapter({ guestAgent: agent.agent, plugins });

    const result = await adapter.ingest(
      makeMessage({ session: GROUP, senderWxid: "wxid_member", type: "红包", content: "<msg/>" }),
    );

    expect(result.action).toBe("redpacket");
    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook.mock.calls[0][0]).toMatchObject({ groupId: GROUP, senderWxid: "wxid_member" });
    expect(sidecar.groupSends).toHaveLength(0);
  });

  it("群插件接管后不再走默认 Agent", async () => {
    const plugins = new GroupPluginRegistry([{ id: "echo", enabled: true, groups: [GROUP] }], () => {});
    plugins.register({
      id: "echo",
      groups: [GROUP],
      handle: async (ctx) =>
        ctx.text.startsWith("/echo") ? { text: ctx.text.slice(6).trim() } : null,
    });
    const agent = makeAgent("默认回复");
    const { adapter, sidecar } = makeAdapter({ guestAgent: agent.agent, plugins });

    const result = await adapter.ingest(
      makeMessage({ session: GROUP, senderWxid: "wxid_member", content: "/echo 嘿嘿" }),
    );

    expect(result).toEqual({ action: "plugin", reply: "嘿嘿" });
    expect(agent.calls).toHaveLength(0);
    expect(sidecar.groupSends[0].text).toBe("嘿嘿");
  });

  it("插件未启用时回落到默认 Agent 流程", async () => {
    const plugins = new GroupPluginRegistry([{ id: "echo", enabled: false }], () => {});
    plugins.register({
      id: "echo",
      groups: [GROUP],
      handle: async () => ({ text: "不该出现" }),
    });
    const agent = makeAgent("默认回复");
    const { adapter } = makeAdapter({ guestAgent: agent.agent, plugins });
    const result = await adapter.ingest(
      makeMessage({ session: GROUP, senderWxid: "wxid_member", content: "大肥鱼 你好" }),
    );
    expect(result.action).toBe("replied");
    expect(agent.calls).toHaveLength(1);
  });
});

describe("看图（仅私聊）", () => {
  function makeImageFile(): { dir: string; file: string } {
    const dir = mkdtempSync(join(tmpdir(), "wx-vision-"));
    const file = join(dir, "img.png");
    writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    return { dir, file };
  }

  it("图片消息交给视觉模型并把回复发回私聊（不走 Agent、不当作空消息丢弃）", async () => {
    const { dir, file } = makeImageFile();
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: "这猫挺困的" } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const owner = makeAgent("不该走到这里");
      const { adapter, sidecar } = makeAdapter({
        agent: owner.agent,
        persona: "你是大肥鱼",
        routerUrl: "http://router.test/v1",
        vision: true,
      });

      const result = await adapter.ingest(makeMessage({ type: "图片", content: "", imagePath: file }));

      expect(result).toEqual({ action: "replied", reply: "这猫挺困的" });
      expect(owner.calls).toHaveLength(0);
      expect(sidecar.sends).toEqual([{ to: OWNER, text: "这猫挺困的" }]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe("http://router.test/v1/chat/completions");
      const body = JSON.parse(String(init.body)) as {
        model: string;
        messages: Array<{ role: string; content: unknown }>;
      };
      expect(body.model).toBe("dafeiyu");
      const userContent = body.messages.at(-1)?.content as Array<Record<string, unknown>>;
      expect(String(userContent[0].text)).toContain("没有配文字");
      expect(String((userContent[1].image_url as { url: string }).url)).toMatch(
        /^data:image\/png;base64,/,
      );
    } finally {
      vi.unstubAllGlobals();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("取不到图片文件时回诚实兜底，不调用模型", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    try {
      const owner = makeAgent("不该走到这里");
      const { adapter, sidecar } = makeAdapter({ agent: owner.agent, vision: true });
      const result = await adapter.ingest(
        makeMessage({ type: "图片", content: "", imagePath: "D:/nope/missing.png" }),
      );
      expect(result).toEqual({ action: "replied", reply: IMAGE_UNSUPPORTED_REPLY });
      expect(owner.calls).toHaveLength(0);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(sidecar.sends[0].text).toBe(IMAGE_UNSUPPORTED_REPLY);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("视觉请求失败时回诚实兜底，不假装看见了", async () => {
    const { dir, file } = makeImageFile();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("boom", { status: 500 })),
    );
    try {
      const { adapter, sidecar } = makeAdapter({ vision: true });
      const result = await adapter.ingest(makeMessage({ type: "图片", content: "", imagePath: file }));
      expect(result).toEqual({ action: "replied", reply: IMAGE_UNSUPPORTED_REPLY });
      expect(sidecar.sends[0].text).toBe(IMAGE_UNSUPPORTED_REPLY);
    } finally {
      vi.unstubAllGlobals();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("关掉视觉时不发请求，只回兜底", async () => {
    const { dir, file } = makeImageFile();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    try {
      const { adapter } = makeAdapter({ vision: false });
      const result = await adapter.ingest(makeMessage({ type: "图片", content: "", imagePath: file }));
      expect(result).toEqual({ action: "replied", reply: IMAGE_UNSUPPORTED_REPLY });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("群回复策略", () => {
  it("all 策略：没有触发词也回", async () => {
    const guest = makeAgent("回了");
    const { adapter, sidecar } = makeAdapter({
      guestAgent: guest.agent,
      config: { groupReplyStrategy: "all" },
    });
    const result = await adapter.ingest(
      makeMessage({ session: GROUP, senderWxid: "wxid_member", content: "在吗" }),
    );
    expect(result.action).toBe("replied");
    expect(sidecar.groupSends.length).toBe(1);
  });

  it("monitor 策略：先缓冲，不立即回", async () => {
    const guest = makeAgent("回了");
    const { adapter, sidecar } = makeAdapter({
      guestAgent: guest.agent,
      config: { groupReplyStrategy: "monitor" },
    });
    const result = await adapter.ingest(
      makeMessage({ session: GROUP, senderWxid: "wxid_member", content: "大肥鱼 你好" }),
    );
    expect(result.action).toBe("buffered");
    expect(sidecar.groupSends.length).toBe(0);
  });

  it("monitor 策略：窗口到点只回打分最高的那条", async () => {
    vi.useFakeTimers();
    try {
      const guest = makeAgent("回了");
      const { adapter, sidecar } = makeAdapter({
        guestAgent: guest.agent,
        config: { groupReplyStrategy: "monitor", groupReplyMax: 1 },
      });
      await adapter.ingest(
        makeMessage({ session: GROUP, localId: 1, senderWxid: "wxid_member", content: "在吗" }),
      );
      await adapter.ingest(
        makeMessage({
          session: GROUP,
          localId: 2,
          senderWxid: "wxid_member",
          content: "wxid_member:\n@谨旸 帮我查个东西",
        }),
      );
      expect(sidecar.groupSends.length).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sidecar.groupSends.length).toBe(1);
      expect(guest.calls.length).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("状态快照", () => {
  it("健康探针回填后 online 为 true，超过 60s 转 false", () => {
    let now = 1_000_000;
    const { adapter } = makeAdapter({ now: () => now });
    adapter.applyHealth({
      ok: true,
      dbReady: true,
      guiReady: true,
      listenerRunning: true,
      self: { wxid: SELF, nick: "谨旸" },
    });
    expect(adapter.status.online).toBe(true);
    expect(adapter.status.selfWxid).toBe(SELF);
    expect(adapter.status.listenerRunning).toBe(true);
    now += 61_000;
    expect(adapter.status.online).toBe(false);
  });

  it("sidecar 回了 ok 但客户端没在跑：在线为 false，sidecar 仍算可达", () => {
    const { adapter } = makeAdapter();
    adapter.applyHealth({
      ok: true,
      dbReady: true,
      guiReady: false,
      listenerRunning: true,
      clientAlive: false,
      guiError: "RuntimeError: 未找到微信主窗口，请确认微信已登录并运行",
      self: { wxid: SELF, nick: "谨旸" },
    });
    const status = adapter.status;
    expect(status.sidecarReachable).toBe(true);
    expect(status.clientAlive).toBe(false);
    expect(status.online).toBe(false);
    expect(status.sidecarError).toContain("未找到微信主窗口");
    expect(status.selfWxid).toBe(SELF); // 库还能读，身份照报
  });

  it("先在线、客户端随后消失：下一次探针立刻转离线，不用等 TTL", () => {
    let now = 2_000_000;
    const { adapter } = makeAdapter({ now: () => now });
    adapter.applyHealth({
      ok: true,
      dbReady: true,
      guiReady: true,
      listenerRunning: true,
      clientAlive: true,
      self: { wxid: SELF, nick: "谨旸" },
    });
    expect(adapter.status.online).toBe(true);
    now += 10_000;
    adapter.applyHealth({
      ok: true,
      dbReady: true,
      guiReady: false,
      listenerRunning: true,
      clientAlive: false,
    });
    expect(adapter.status.online).toBe(false);
    expect(adapter.status.offlineMs).toBe(10_000);
  });

  it("sidecar 不可达：可达与客户端都置 false", () => {
    const { adapter } = makeAdapter();
    adapter.applyHealth({
      ok: true,
      dbReady: true,
      guiReady: true,
      listenerRunning: true,
      clientAlive: true,
      self: { wxid: SELF, nick: "谨旸" },
    });
    adapter.applyHealthFailure();
    expect(adapter.status.sidecarReachable).toBe(false);
    expect(adapter.status.clientAlive).toBe(false);
    expect(adapter.status.online).toBe(false);
  });
});