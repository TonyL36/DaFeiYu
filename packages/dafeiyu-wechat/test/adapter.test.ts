import { describe, expect, it, vi } from "vitest";
import { WeChatAdapter } from "../src/adapter";
import type { WeChatAgent } from "../src/agent";
import type { WeChatConfig } from "../src/config";
import { HistoryStore } from "../src/history";
import { GroupPluginRegistry } from "../src/plugins";
import type { SidecarPort } from "../src/sidecar";
import type { SidecarMessage, SidecarSendResponse } from "../src/types";

const OWNER = "wxid_ixm06vhtdt0a22";
const SELF = "wxid_xlefails20ou22";
const GROUP = "10891199287@chatroom";

function makeConfig(patch: Partial<WeChatConfig> = {}): WeChatConfig {
  return {
    enabled: true,
    ownerWxid: OWNER,
    ownerAlias: "abcd2281612947",
    groups: [GROUP],
    groupTriggers: ["大肥鱼", "/"],
    groupReplyWindowMs: 60_000,
    groupReplyMax: 2,
    historyMaxMessages: 12,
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
  groupSends: Array<{ group: string; text: string; at?: string[] }>;
}

function makeSidecar(result: SidecarSendResponse = { ok: true }): FakeSidecar {
  const sends: FakeSidecar["sends"] = [];
  const groupSends: FakeSidecar["groupSends"] = [];
  return {
    sends,
    groupSends,
    health: async () => ({ ok: true, dbReady: true, guiReady: true, listenerRunning: false }),
    self: async () => null,
    send: async (to, text) => {
      sends.push({ to, text });
      return result;
    },
    sendGroup: async (group, text, at) => {
      groupSends.push({ group, text, at });
      return result;
    },
    listenerStart: async () => true,
    listenerStop: async () => true,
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
  now?: () => number;
} = {}) {
  const sidecar = options.sidecar ?? makeSidecar();
  const config = makeConfig(options.config);
  const adapter = new WeChatAdapter({
    config,
    sidecar,
    agent: options.agent,
    guestAgent: options.guestAgent,
    history: new HistoryStore(config.historyMaxMessages),
    plugins: options.plugins,
    now: options.now,
    log: () => {},
    self: { wxid: SELF, nick: "骆谨旸" },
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

  it("没有 guestAgent 时非主人回落完整 Agent（不静默不回复）", async () => {
    const owner = makeAgent("回复");
    const { adapter } = makeAdapter({ agent: owner.agent });
    const result = await adapter.ingest(makeMessage({ senderWxid: "wxid_stranger" }));
    expect(result.action).toBe("replied");
    expect(owner.calls).toHaveLength(1);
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

  it("白名单群触发前缀后回复并 @ 发言人", async () => {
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
      { group: GROUP, text: "群里的回复", at: ["小明"] },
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
        content: "wxid_member:\n@骆谨旸\u2005 在吗",
      }),
    );
    expect(result.action).toBe("replied");
    expect(guest.calls[0].text).toContain("@骆谨旸");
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

describe("状态快照", () => {
  it("健康探针回填后 online 为 true，超过 60s 转 false", () => {
    let now = 1_000_000;
    const { adapter } = makeAdapter({ now: () => now });
    adapter.applyHealth({
      ok: true,
      dbReady: true,
      guiReady: true,
      listenerRunning: true,
      self: { wxid: SELF, nick: "骆谨旸" },
    });
    expect(adapter.status.online).toBe(true);
    expect(adapter.status.selfWxid).toBe(SELF);
    expect(adapter.status.listenerRunning).toBe(true);
    now += 61_000;
    expect(adapter.status.online).toBe(false);
  });
});