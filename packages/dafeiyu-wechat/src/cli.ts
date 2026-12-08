/**
 * 微信通道启动编排（计划 §W2 第 7 条 / §W3）。
 * ============================================================================
 * 启动顺序：
 *   1. 钉死 DSH_HOME（与 QQ 侧一致，避免 DSH 写用户目录）
 *   2. 读运行时配置（data/wechat/config.json > 环境变量 > 默认）
 *   3. 建适配器（双 Agent：主人完整工具集 / 其余受限工具集）
 *   4. 起控制口（缺 token 不启动）—— 面板后续从这里接
 *   5. 探活 sidecar → 回填身份 → 起 listener
 *
 * 可逆性：`DAFEIYU_WECHAT=0` 一行关停；sidecar 与 Node 任一挂掉都不影响 QQ 与面板。
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WeChatAgent } from "./agent";
import { WeChatAdapter } from "./adapter";
import { ConfigStore, type WeChatConfig } from "./config";
import { ContactBook } from "./contacts";
import { startControlServer } from "./control";
import { HistoryStore } from "./history";
import { MemoryStore, routerSummarizer } from "./memory";
import { createEchoPlugin, GroupPluginRegistry, loadPluginSwitches } from "./plugins";
import { GewuService } from "./gewu";
import { ScheduleDeliverer } from "./scheduler";
import { HttpSidecar, type SidecarPort } from "./sidecar";
import { StickerService } from "./sticker";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

if (!process.env.DSH_HOME) {
  process.env.DSH_HOME = resolve(repoRoot, ".dsh");
}

const DEFAULT_PERSONA =
  "你是「大肥鱼」，一条住在用户本机与服务器上的鲸鱼娘 AI 伙伴。语气平辈、亲切、有点俏皮；" +
  "自称「我」，称用户「你」。只输出纯文本，日常一两句话，别写成分点汇报。不确定的事就说不确定，不编造。";

const PERSONA_REL = join("config", "persona", "dafeiyu.persona.md");

/** 与 QQ 侧同一套查找顺序：环境变量 > 从包目录/工作目录向上找 `config/persona/...`。 */
function loadPersona(): { text: string; source: string } {
  const envPath = process.env.DAFEIYU_PERSONA_PATH;
  if (envPath && existsSync(envPath)) {
    try {
      return { text: readFileSync(envPath, "utf-8"), source: envPath };
    } catch {
      /* 落到下面的搜索 */
    }
  }
  const here = dirname(fileURLToPath(import.meta.url));
  for (const start of [here, process.cwd()]) {
    let dir = start;
    for (let i = 0; i < 8; i++) {
      const candidate = join(dir, PERSONA_REL);
      if (existsSync(candidate)) {
        try {
          return { text: readFileSync(candidate, "utf-8"), source: candidate };
        } catch {
          break;
        }
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return { text: DEFAULT_PERSONA, source: "(内置默认人设)" };
}

const configStore = new ConfigStore({ file: resolve(repoRoot, "data", "wechat", "config.json") });
let config: WeChatConfig = configStore.get();

const persona = loadPersona();
// 会话与长期记忆：逐字落 data/memory/wechat（保留 DAFEIYU_WECHAT_RETENTION_DAYS，默认 30 天；
// 2026-12-02 主人要求「原话多留些日子、别急着压」，与 QQ 侧一致），摘要是长期记忆、永久保留。
const memoryDir = resolve(repoRoot, "data", "memory", "wechat");
const routerUrl = process.env.DAFEIYU_ROUTER_URL ?? "http://localhost:8787/v1";
// 看图默认开；DAFEIYU_WECHAT_VISION=0 关（与 QQ 的 DAFEIYU_QQ_VISION 同语义）。
const visionEnabled = !/^(0|false|no|off)$/i.test(
  String(process.env.DAFEIYU_WECHAT_VISION ?? "").trim(),
);
/** 逐字保留天数：环境变量可调，默认 30 天（原话多留些日子）。 */
const retentionDays = (() => {
  const raw = Number(String(process.env.DAFEIYU_WECHAT_RETENTION_DAYS ?? "").trim());
  return Number.isFinite(raw) && raw >= 1 ? Math.min(Math.floor(raw), 90) : 30;
})();
const history = new HistoryStore({
  maxMessages: config.historyMaxMessages,
  persist: { dir: memoryDir, retentionMs: retentionDays * 24 * 60 * 60_000 },
});
const memory = new MemoryStore({ dir: memoryDir, summarize: routerSummarizer(routerUrl) });
// 昵称 ↔ id 映射：面板按昵称显示会话，落盘与会话逐字同目录（改备注/改名只刷值、不丢历史）。
const contacts = new ContactBook({
  dir: memoryDir,
  log: (message: string) => console.warn(message),
});
const pluginDir = resolve(repoRoot, "data", "wechat", "plugins");
const plugins = new GroupPluginRegistry(loadPluginSwitches(pluginDir));
plugins.register(createEchoPlugin());

// 格物班心得机制：抓取新发心得 → 归档 → 点评 →（配置开启才）引用回复。默认不回复。
const gewu = new GewuService({
  rootDir: resolve(repoRoot, "data", "wechat", "gewu"),
  log: (message: string) => console.log(`[dafeiyu-wechat] ${message}`),
});

function makeAgent(restricted: boolean): WeChatAgent | undefined {
  try {
    return new WeChatAgent({ persona: persona.text, restricted });
  } catch (err) {
    console.error(
      `[dafeiyu-wechat] ${restricted ? "受限" : "完整"} Agent 未启用：${(err as Error).message}`,
    );
    return undefined;
  }
}

// 完整工具集只给主人私聊；受限工具集给非主人私聊与全部群聊。
const ownerAgent = makeAgent(false);
const guestAgent = makeAgent(true);
if (!ownerAgent && !guestAgent) {
  console.error("[dafeiyu-wechat] 两个 Agent 都没起来：通道只会记录消息，不会回复");
} else if (ownerAgent && !guestAgent) {
  console.error("[dafeiyu-wechat] 受限 Agent 未启用：非主人私聊与群聊不会回复（不借用主人的全工具 Agent）");
}

const sidecar: SidecarPort = new HttpSidecar({
  port: config.sidecarPort,
  token: process.env.DAFEIYU_WECHAT_SIDECAR_TOKEN,
});

// 表情包：与 QQ 共用 data/nekowhale 里已下载的 GIF，走懒加载（用到才下）。
const sticker = new StickerService();
sticker
  .ready()
  .then(() => console.log(`[dafeiyu-wechat] 表情包就绪（情绪 ${sticker.emotions.length} 类）`))
  .catch((err) => console.warn(`[dafeiyu-wechat] 表情包初始化失败：${(err as Error).message}`));

const adapter = new WeChatAdapter({
  config,
  sidecar,
  agent: ownerAgent,
  guestAgent,
  history,
  memory,
  contacts,
  plugins,
  gewu,
  sticker,
  personaSource: persona.source,
  persona: persona.text,
  routerUrl,
  vision: visionEnabled,
});

console.log(`[dafeiyu-wechat] 人设来源：${persona.source}`);
console.log(`[dafeiyu-wechat] 运行时配置：${configStore.path}`);
console.log(
  `[dafeiyu-wechat] 主人=${config.ownerWxid}（${config.ownerAlias}）` +
    ` ｜ 群白名单=${config.groups.join(",") || "无（不响应任何群）"}` +
    ` ｜ 触发词=${config.groupTriggers.join("/")}` +
    ` ｜ 限流=${config.groupReplyMax} 条 / ${Math.round(config.groupReplyWindowMs / 1000)} 秒`,
);
console.log(
  `[dafeiyu-wechat] sidecar=http://127.0.0.1:${config.sidecarPort}` +
    ` ｜ 插件=${plugins.enabledIds.join(",") || "无"}`,
);
console.log(
  `[dafeiyu-wechat] 记忆目录：${memoryDir}` +
    `（逐字保留 ${retentionDays} 天，摘要永久）`,
);

// 逐字落盘清理：启动时一次 + 每天一次。摘要是长期记忆，不受此影响。
function pruneNow(): void {
  const removed = history.prune();
  if (removed) console.log(`[dafeiyu-wechat] 逐字记忆清理：删除 ${removed} 条超期记录`);
}
pruneNow();
const pruneTimer = setInterval(pruneNow, 24 * 60 * 60_000);
pruneTimer.unref?.();

// 定时投递桥：读 DSH schedule 存储，到点的任务通过控制口发给主人（幂等，不重复发）。
const scheduleDeliverer = new ScheduleDeliverer(
  resolve(process.env.DSH_HOME ?? "", "storages", "schedule.json"),
  resolve(repoRoot, "data", "wechat"),
);
const scheduleTimer = setInterval(() => {
  for (const task of scheduleDeliverer.dueTasks()) {
    const text = task.title && task.prompt
      ? `【定时提醒】${task.title}\n${task.prompt}`
      : (task.prompt || task.title);
    if (!text.trim()) continue;
    void adapter.send({ scene: "private", id: config.ownerWxid }, text).then((r) => {
      // eslint-disable-next-line no-console
      console.log(`[dafeiyu-wechat] 定时投递 -> 主人 ${config.ownerWxid}：${text.slice(0, 60)}（${r.ok ? "已发" : "失败"}）`);
    });
  }
}, 60_000);
scheduleTimer.unref?.();

const control = startControlServer({
  adapter,
  port: config.controlPort,
  token: process.env.DAFEIYU_WECHAT_CONTROL_TOKEN,
  config: configStore,
  reconnect,
  applyConfig: (next: WeChatConfig) => {
    const prev = config;
    adapter.applyConfig(next);
    config = next;
    // 通道开关：关掉就停 listener、停止再操控微信；打开则重新起 listener。
    if (prev.enabled !== next.enabled) {
      if (!next.enabled) {
        void sidecar.listenerStop().then(
          (ok) => console.log(`[dafeiyu-wechat] 通道已关闭，listener ${ok ? "已停" : "停止失败"}`),
          (err) => console.warn(`[dafeiyu-wechat] 停 listener 失败：${(err as Error).message}`),
        );
      } else {
        void startListener();
      }
    }
    const geometryChanged =
      prev.windowX !== next.windowX ||
      prev.windowY !== next.windowY ||
      prev.windowWidth !== next.windowWidth ||
      prev.windowHeight !== next.windowHeight;
    if (geometryChanged) {
      // 窗口几何改了：异步按新几何定位窗口（sidecar 不可达只记日志，不影响配置已生效）。
      void adapter.prepareWindow().then(
        (r) =>
          console.log(
            `[dafeiyu-wechat] 窗口几何已应用：(${next.windowX},${next.windowY}) ${next.windowWidth}x${next.windowHeight}` +
              ` ｜ ${r.ok === true ? "ok" : `失败：${r.reason ?? "sidecar 未就绪"}`}`,
          ),
        (err) => console.warn(`[dafeiyu-wechat] 应用窗口几何失败：${(err as Error).message}`),
      );
    }
    console.log(
      `[dafeiyu-wechat] 配置已应用：主人=${next.ownerWxid}` +
        ` 群白名单=${next.groups.join(",") || "无"}` +
        ` 限流=${next.groupReplyMax} 条/${Math.round(next.groupReplyWindowMs / 1000)} 秒`,
    );
  },
});

if (!process.env.DAFEIYU_WECHAT_SIDECAR_TOKEN) {
  console.warn("[dafeiyu-wechat] 未设置 DAFEIYU_WECHAT_SIDECAR_TOKEN：sidecar 请求会被 401 拒绝");
}

/** 探活：失败只记日志，不退出（sidecar 可能比 Node 晚起）。成功时顺手刷昵称映射。 */
async function probe(): Promise<boolean> {
  try {
    const health = await sidecar.health();
    adapter.applyHealth(health);
    // 昵称刷新失败不该影响「在线」判定，独立吞异常。
    void adapter
      .refreshContacts()
      .then((changed) => {
        if (changed) console.log(`[dafeiyu-wechat] 昵称映射更新：${changed} 条`);
      })
      .catch(() => {});
    return true;
  } catch (err) {
    // 探针失败 = sidecar 不可达（掉线证据）；面板据此显示「已离线」与一键重连。
    adapter.applyHealthFailure();
    console.warn(`[dafeiyu-wechat] sidecar 探活失败：${(err as Error).message}`);
    return false;
  }
}

/**
 * 一键重连（面板「重新连接」按钮代理到这里）：
 * 重新探活 → 成功则重启 listener。sidecar 仍不可达时返回 ok:false，不抛错。
 */
async function reconnect(): Promise<{
  ok: boolean;
  reason?: string;
  online: boolean;
  listenerRunning: boolean;
}> {
  const healthy = await probe();
  if (!healthy) {
    return {
      ok: false,
      reason: "sidecar 探活失败（微信进程或 sidecar 未就绪）",
      online: adapter.status.online,
      listenerRunning: adapter.listener,
    };
  }
  if (!config.enabled) {
    return { ok: false, reason: "通道已关闭（enabled=false）", online: adapter.status.online, listenerRunning: adapter.listener };
  }
  try {
    const started = await sidecar.listenerStart();
    return {
      ok: started,
      reason: started ? undefined : "listener 启动失败（sidecar 返回 false）",
      online: adapter.status.online,
      listenerRunning: adapter.listener,
    };
  } catch (err) {
    return { ok: false, reason: (err as Error).message, online: adapter.status.online, listenerRunning: adapter.listener };
  }
}

let stopping = false;

async function startListener(): Promise<void> {
  if (!config.enabled) {
    console.log("[dafeiyu-wechat] 通道已关闭（enabled=false），不起 listener");
    return;
  }
  if (!(await probe())) return;
  // 先把机器人自己的身份拿到再起 listener：listener 刚启动时可能读到自己发的旧消息，
  // selfWxid 还是空的话会被当成「别人发的」处理（重启后自问自答的根因）。
  try {
    const me = await sidecar.self();
    if (me) adapter.applySelf(me);
  } catch (err) {
    console.warn(`[dafeiyu-wechat] 启动前读取自身份失败（先继续）：${(err as Error).message}`);
  }
  try {
    const ok = await sidecar.listenerStart();
    console.log(`[dafeiyu-wechat] listener ${ok ? "已启动" : "启动失败（sidecar 返回 false）"}`);
  } catch (err) {
    console.warn(`[dafeiyu-wechat] listener 启动失败：${(err as Error).message}`);
  }
}

let listenerRetryAt = 0;
const probeTimer = setInterval(() => {
  if (stopping) return;
  void probe().then(() => {
    // sidecar 在、微信客户端在、但 listener 没起来（典型场景：开机先起了 sidecar，
    // 微信客户端晚几秒才登录完）。每 60 秒补一次，避免「重启后必须手动点重连」。
    if (config.enabled && adapter.status.online && !adapter.listener && Date.now() >= listenerRetryAt) {
      listenerRetryAt = Date.now() + 60_000;
      void sidecar.listenerStart().then(
        (ok) => {
          if (ok) console.log("[dafeiyu-wechat] listener 已自动补起");
        },
        (err) => console.warn(`[dafeiyu-wechat] listener 自动补起失败：${(err as Error).message}`),
      );
    }
  });
}, 30_000);
probeTimer.unref?.();

void startListener();

process.on("SIGINT", () => {
  stopping = true;
  clearInterval(probeTimer);
  clearInterval(scheduleTimer);
  void sidecar
    .listenerStop()
    .catch(() => false)
    .finally(() => {
      control?.server.close();
      process.exit(0);
    });
});