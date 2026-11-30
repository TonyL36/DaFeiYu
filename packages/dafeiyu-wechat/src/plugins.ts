/**
 * 群级二次开发扩展点（计划 §W4）。
 * ============================================================================
 * 目标：后续给「特定群」加专属功能（签到、抽奖、群规问答…）时，不需要动
 * `adapter.ts` 主流程。插件按群注册，只有命中白名单的群且配置启用的插件才会
 * 被调用；插件返回 `null` 表示「不接管」，交回默认 Agent——纯增量，不影响
 * 既有行为。
 *
 * 红包：本期**不实现抢**。`GroupPluginRegistry.notifyRedPacket()` 提供空钩子，
 * 后续要接抢红包只需注册一个 hook，主流程无需改动。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentTurn } from "./agent";

/** 插件回复。`at` 只在群聊有意义（微信按昵称 OCR 匹配）。 */
export interface GroupPluginReply {
  text: string;
  at?: string[];
}

/** 插件在群内能看到的上下文与能力。 */
export interface GroupPluginContext {
  groupId: string;
  groupName?: string;
  senderWxid: string;
  senderName?: string;
  /** 发言人是否主人。群内插件可据此开放主人专属命令。 */
  isOwner: boolean;
  /** 已剥掉群消息 `wxid_xxx:\n` 前缀的原始正文（未剥触发前缀，插件自定义命令）。 */
  text: string;
  /** 微信原始类型标签（`文本` / `红包` …）。 */
  rawType: string;
  /** 直接向本群发一条消息。 */
  send(text: string, opts?: { at?: string[] }): Promise<boolean>;
  /** 本群最近的逐字历史（只读）。 */
  history(): readonly AgentTurn[];
}

export interface GroupPlugin {
  id: string;
  /** 默认生效的群；可在 `data/wechat/plugins/*.json` 里覆盖。 */
  groups: string[];
  /** 返回 null 表示不接管，交回默认 Agent。 */
  handle(ctx: GroupPluginContext): Promise<GroupPluginReply | null>;
}

/** 红包/转账事件（本期只通知，不抢）。 */
export interface RedPacketEvent {
  groupId: string;
  senderWxid: string;
  senderName?: string;
  rawType: string;
  content: string;
}

export type RedPacketHook = (event: RedPacketEvent) => void | Promise<void>;

/** `data/wechat/plugins/<file>.json` 的开关结构。 */
export interface PluginSwitch {
  id: string;
  groups?: string[];
  enabled?: boolean;
}

export interface PluginDispatchResult {
  pluginId: string;
  reply: GroupPluginReply;
}

const MAX_PLUGIN_SWITCHES = 50;

/** 从插件目录读开关；目录不存在或文件损坏都当「没配」（默认不启用）。 */
export function loadPluginSwitches(dir: string): PluginSwitch[] {
  if (!existsSync(dir)) return [];
  const switches: PluginSwitch[] = [];
  let files: string[] = [];
  try {
    files = readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".json"));
  } catch {
    return [];
  }
  for (const file of files.slice(0, MAX_PLUGIN_SWITCHES)) {
    try {
      const raw = JSON.parse(readFileSync(join(dir, file), "utf-8")) as Record<string, unknown>;
      const id = String(raw.id ?? "").trim();
      if (!id) continue;
      const groups = Array.isArray(raw.groups)
        ? raw.groups.map((g) => String(g).trim()).filter((g) => g.length > 0)
        : undefined;
      switches.push({ id, groups, enabled: raw.enabled === true });
    } catch {
      /* 单个坏文件不影响其它插件 */
    }
  }
  return switches;
}

/**
 * 插件注册表。
 * - 插件默认**不启用**，必须在配置里显式 `enabled: true`；
 * - 群范围：配置里的 `groups` 优先，否则用插件自带的 `groups`；
 * - 插件抛错一律吞掉并回落默认 Agent，绝不让监视线程挂掉。
 */
export class GroupPluginRegistry {
  private readonly plugins = new Map<string, GroupPlugin>();
  private switches = new Map<string, PluginSwitch>();
  private readonly redPacketHooks: RedPacketHook[] = [];
  private readonly log: (message: string) => void;

  constructor(switches: PluginSwitch[] = [], log?: (message: string) => void) {
    this.log = log ?? ((message: string) => console.log(message));
    this.setSwitches(switches);
  }

  setSwitches(switches: PluginSwitch[]): void {
    this.switches = new Map(switches.map((s) => [s.id, s]));
  }

  register(plugin: GroupPlugin): void {
    this.plugins.set(plugin.id, plugin);
  }

  /** 已注册且已启用的插件 id 列表（供 `/internal/state` 排障）。 */
  get enabledIds(): string[] {
    return [...this.plugins.values()].filter((p) => this.enabledFor(p).length > 0).map((p) => p.id);
  }

  has(groupId: string): boolean {
    return [...this.plugins.values()].some((p) => this.enabledFor(p).includes(groupId));
  }

  /** 依次询问启用插件；第一个返回非 null 的接管。 */
  async dispatch(ctx: GroupPluginContext): Promise<PluginDispatchResult | null> {
    for (const plugin of this.plugins.values()) {
      if (!this.enabledFor(plugin).includes(ctx.groupId)) continue;
      try {
        const reply = await plugin.handle(ctx);
        if (reply && reply.text.trim()) return { pluginId: plugin.id, reply };
      } catch (err) {
        this.log(`[plugins] 插件 ${plugin.id} 在群 ${ctx.groupId} 抛错，回落默认 Agent：${(err as Error).message}`);
      }
    }
    return null;
  }

  registerRedPacketHook(hook: RedPacketHook): void {
    this.redPacketHooks.push(hook);
  }

  async notifyRedPacket(event: RedPacketEvent): Promise<void> {
    for (const hook of this.redPacketHooks) {
      try {
        await hook(event);
      } catch (err) {
        this.log(`[plugins] 红包钩子抛错：${(err as Error).message}`);
      }
    }
  }

  private enabledFor(plugin: GroupPlugin): string[] {
    const sw = this.switches.get(plugin.id);
    if (sw) {
      if (sw.enabled !== true) return [];
      return sw.groups ?? plugin.groups;
    }
    // 没写开关 = 不启用：群插件必须是显式选择，避免注册即生效。
    return [];
  }
}

/**
 * 内置示例插件：`/echo xxx` 原样回。仅演示骨架，默认不启用。
 * 注意：它拿到的是未剥触发前缀的正文，所以能自己定义 `/echo`。
 */
export function createEchoPlugin(): GroupPlugin {
  return {
    id: "echo",
    groups: [],
    handle: async (ctx) => {
      const match = ctx.text.match(/^\/echo\s+([\s\S]+)$/);
      if (!match) return null;
      return { text: match[1].trim(), at: ctx.senderName ? [ctx.senderName] : undefined };
    },
  };
}