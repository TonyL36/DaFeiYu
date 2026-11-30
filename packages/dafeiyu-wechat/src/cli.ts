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
import { startControlServer } from "./control";
import { HistoryStore } from "./history";
import { createEchoPlugin, GroupPluginRegistry, loadPluginSwitches } from "./plugins";
import { HttpSidecar, type SidecarPort } from "./sidecar";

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
const history = new HistoryStore(config.historyMaxMessages);
const pluginDir = resolve(repoRoot, "data", "wechat", "plugins");
const plugins = new GroupPluginRegistry(loadPluginSwitches(pluginDir));
plugins.register(createEchoPlugin());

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
}

const sidecar: SidecarPort = new HttpSidecar({
  port: config.sidecarPort,
  token: process.env.DAFEIYU_WECHAT_SIDECAR_TOKEN,
});

const adapter = new WeChatAdapter({
  config,
  sidecar,
  agent: ownerAgent,
  guestAgent,
  history,
  plugins,
  personaSource: persona.source,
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

const control = startControlServer({
  adapter,
  port: config.controlPort,
  token: process.env.DAFEIYU_WECHAT_CONTROL_TOKEN,
  config: configStore,
  applyConfig: (next: WeChatConfig) => {
    adapter.applyConfig(next);
    config = next;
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

/** 探活：失败只记日志，不退出（sidecar 可能比 Node 晚起）。 */
async function probe(): Promise<boolean> {
  try {
    const health = await sidecar.health();
    adapter.applyHealth(health);
    return true;
  } catch (err) {
    console.warn(`[dafeiyu-wechat] sidecar 探活失败：${(err as Error).message}`);
    return false;
  }
}

let stopping = false;

async function startListener(): Promise<void> {
  if (!config.enabled) {
    console.log("[dafeiyu-wechat] 通道已关闭（enabled=false），不起 listener");
    return;
  }
  if (!(await probe())) return;
  try {
    const ok = await sidecar.listenerStart();
    console.log(`[dafeiyu-wechat] listener ${ok ? "已启动" : "启动失败（sidecar 返回 false）"}`);
  } catch (err) {
    console.warn(`[dafeiyu-wechat] listener 启动失败：${(err as Error).message}`);
  }
}

const probeTimer = setInterval(() => {
  if (!stopping) void probe();
}, 30_000);
probeTimer.unref?.();

void startListener();

process.on("SIGINT", () => {
  stopping = true;
  clearInterval(probeTimer);
  void sidecar
    .listenerStop()
    .catch(() => false)
    .finally(() => {
      control?.server.close();
      process.exit(0);
    });
});