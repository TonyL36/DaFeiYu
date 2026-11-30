import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync, existsSync } from "node:fs";
import { QQAdapter } from "./adapter";
import { BiliReporter } from "./bili";
import { Archive } from "./archive";
import { EmojiLibrary } from "./emoji";
import { StickerService } from "./sticker";
import { startControlServer } from "./control";
import { ConfigStore, biliRecipients, type QqConfig } from "./config";
import { ConversationStore } from "./history";
import { MemoryStore, routerSummarizer } from "./memory";

const port = Number(process.env.DAFEIYU_QQ_PORT ?? 8080);
const routerUrl = process.env.DAFEIYU_ROUTER_URL ?? "http://localhost:8787/v1";
const accessToken = process.env.DAFEIYU_QQ_ACCESS_TOKEN;

// 本地分类归档：默认写 <repo>/data/archive（已被 .gitignore 忽略）。
// DAFEIYU_ARCHIVE_DIR 覆盖目录；DAFEIYU_ARCHIVE=0 关闭。
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

// 钉死 DSH_HOME 到仓库内的 .dsh，避免 DSH 跑到用户目录（C:\Users\...\.dsh）导致权限错误。
// 必须在创建 QQAdapter（内部 new QqAgent 会 spawn dsh）之前设置。
if (!process.env.DSH_HOME) {
  process.env.DSH_HOME = resolve(repoRoot, ".dsh");
}

// 从 DSH credentials.yaml 读取 ZAI key 给 CogView 用（环境变量优先）。
if (!process.env.ZAI_CODING_CN_API_KEY) {
  const credPath = resolve(process.env.DSH_HOME, ".credentials.yaml");
  if (existsSync(credPath)) {
    const m = readFileSync(credPath, "utf-8").match(/ZAI_CODING_CN_API_KEY:\s*(\S+)/);
    if (m) process.env.ZAI_CODING_CN_API_KEY = m[1].trim();
  }
}

// 群白名单兜底：DAFEIYU_QQ_GROUPS 逗号分隔。正式值以 data/qq/config.json 为准，
// 这里只作为「文件里没写」时的兜底（保持旧的默认群不变）。
if (!process.env.DAFEIYU_QQ_GROUPS) {
  process.env.DAFEIYU_QQ_GROUPS = "1039812577";
}

// 运行时配置：data/qq/config.json 优先，环境变量兜底；面板改完 reload 即生效，不重启进程。
const configStore = new ConfigStore({ file: resolve(repoRoot, "data", "qq", "config.json") });
let config = configStore.get();

const archiveOff = /^(0|off|false|no)$/i.test(String(process.env.DAFEIYU_ARCHIVE ?? "").trim());
const archiveDir = process.env.DAFEIYU_ARCHIVE_DIR ?? resolve(repoRoot, "data", "archive");
const archive = archiveOff ? undefined : new Archive({ root: archiveDir });

// 表情库：DAFEIYU_QQ_EMOJI=0 关闭。
const emojiOff = /^(0|off|false|no)$/i.test(String(process.env.DAFEIYU_QQ_EMOJI ?? "").trim());
const emoji = emojiOff ? undefined : new EmojiLibrary({
  dir: resolve(repoRoot, "data", "emojis"),
  routerUrl,
});

// 大肥鱼表情包（nekowhale）：DAFEIYU_STICKER=0 关闭。
// 数据目录 <repo>/data/nekowhale（已 .gitignore），GIF 懒下载，知识库离线兜底。
const stickerOff = /^(0|off|false|no)$/i.test(String(process.env.DAFEIYU_STICKER ?? "").trim());
const sticker = stickerOff
  ? undefined
  : new StickerService({
      dataDir: resolve(repoRoot, "data", "nekowhale"),
    });
if (sticker) {
  // 后台加载知识库（首次可能等网络刷 manifest，不阻塞启动）
  sticker.ready().catch((e) => console.error("[sticker] 加载失败：", e));
}

// 会话与长期记忆：逐字落 data/memory/qq（保留 retentionDays 天），摘要是长期记忆、永久保留。
const memoryDir = resolve(repoRoot, "data", "memory", "qq");
const history = new ConversationStore({
  maxMessages: config.historyMaxMessages,
  persist: { dir: memoryDir, retentionMs: config.retentionDays * 24 * 60 * 60_000 },
});
const memory = new MemoryStore({ dir: memoryDir, summarize: routerSummarizer(routerUrl) });

const adapter = new QQAdapter({
  port,
  routerUrl,
  accessToken,
  archive,
  emoji,
  sticker,
  history,
  memory,
  ownerId: config.ownerQQ,
  groups: config.groups,
  historyMaxMessages: config.historyMaxMessages,
});

// eslint-disable-next-line no-console
console.log(`[dafeiyu-qq] reverse-WS server on ws://localhost:${port}`);
// eslint-disable-next-line no-console
console.log(`[dafeiyu-qq] forwarding to router at ${routerUrl}`);
// eslint-disable-next-line no-console
console.log(`[dafeiyu-qq] 人设来源：${adapter.personaSource}`);
// eslint-disable-next-line no-console
console.log(`[dafeiyu-qq] 归档目录：${archive ? archive.base : "（未启用）"}`);
// eslint-disable-next-line no-console
console.log(`[dafeiyu-qq] 记忆目录：${memoryDir}（逐字保留 ${config.retentionDays} 天，摘要永久）`);
// eslint-disable-next-line no-console
console.log(`[dafeiyu-qq] 运行时配置：${configStore.path}`);
// eslint-disable-next-line no-console
console.log(
  `[dafeiyu-qq] 表情包：nekowhale=${sticker ? "已启用（大肥鱼表情包 + [sticker:] 标记）" : "关闭"}` +
    ` ｜ CogView=${emoji ? "已启用（兜底生图）" : "关闭"}`,
);
const envOff = (v: string | undefined) => /^(0|false|no|off)$/i.test(String(v ?? "").trim());
// eslint-disable-next-line no-console
console.log(
  `[dafeiyu-qq] 原生 Agent：${envOff(process.env.DAFEIYU_QQ_AGENT) ? "关闭（单轮转发）" : "已启用（搜索 / 多轮）"}` +
    ` ｜ 看图：${envOff(process.env.DAFEIYU_QQ_VISION) ? "关闭（仅兜底回复）" : "已启用"}` +
    ` ｜ 主人：${config.ownerQQ} ｜ 群白名单：${config.groups.join(",") || "无"}`,
);

// B站日报 QQ 推送桥：收件人 = biliRecipients(config)。
// **主人始终在内**；`biliPushTargets` 是额外收件人——填了就在主人之外顺带推给他们，空的就只推主人。
// 轮询 dsh-bili-scroll 的报告文件，只推「每个目标还没见过的**新增条目**」；面板改配置后按 reload 即时切换。
let reporter: BiliReporter | undefined;
/** 当前已生效的收件人指纹（逗号分隔）；空串 = 未启用。 */
let reporterTargets = "";

function applyPushBridge(next: QqConfig): void {
  const targets = biliRecipients(next);
  const key = targets.join(",");
  // 收件人没变且桥的状态没漂，就别重建（重建会丢掉已有的轮询节奏）。
  if (key === reporterTargets && (targets.length === 0 || reporter)) return;

  if (reporter) {
    reporter.stop();
    reporter = undefined;
    adapter.setReporter(undefined);
  }
  reporterTargets = key;

  if (targets.length === 0) {
    // eslint-disable-next-line no-console
    console.log("[dafeiyu-qq] B站日报推送桥已关闭（开关关闭或未设收件人）");
    return;
  }

  reporter = new BiliReporter({
    reportDir: process.env.DAFEIYU_BILI_REPORT_DIR ?? "d:/DaFeiYu/.dsh/bili-duty/out",
    pushUserIds: targets,
    intervalMs: Number(process.env.DAFEIYU_BILI_PUSH_INTERVAL_MS ?? 60_000),
    send: (uid2, text) => {
      const ok = adapter.sendPrivate(uid2, text);
      archive?.recordDelivery({
        channel: "qq",
        to: String(uid2),
        kind: "日报",
        status: ok ? "accepted" : "unknown",
        detail: ok ? "已交给连接发送" : "无在线连接，下个周期重试",
      });
      if (ok) archive?.appendPush("qq", text);
      return ok;
    },
  });
  adapter.setReporter(reporter);
  reporter.start();
  const extra = next.biliPushTargets.length
    ? `（主人 ${next.ownerQQ} + 额外 ${next.biliPushTargets.join(" / ")}）`
    : `（仅主人 ${next.ownerQQ}）`;
  // eslint-disable-next-line no-console
  console.log(`[dafeiyu-qq] B站日报推送桥已启用 -> QQ ${targets.join(" / ")}${extra}`);
}

applyPushBridge(config);

// 逐字落盘清理：启动时一次 + 每天一次。摘要是长期记忆，不受此影响。
function pruneNow(): void {
  const removed = history.prune();
  if (removed) console.log(`[dafeiyu-qq] 逐字记忆清理：删除 ${removed} 条超期记录`);
}
pruneNow();
const pruneTimer = setInterval(pruneNow, 24 * 60 * 60_000);
pruneTimer.unref?.();

// 内部控制口（面板用）：仅回环、必须带 token，缺 token 即不启动。
// 面板改配置走这里：写 data/qq/config.json 并即时应用，不重启进程。
const control = startControlServer({
  adapter,
  port: Number(process.env.DAFEIYU_QQ_CONTROL_PORT ?? 8081),
  token: process.env.DAFEIYU_QQ_CONTROL_TOKEN,
  config: configStore,
  applyConfig: (next: QqConfig) => {
    adapter.applyConfig(next);
    applyPushBridge(next);
    if (next.retentionDays !== config.retentionDays) {
      console.log(
        `[dafeiyu-qq] 逐字保留天数 ${config.retentionDays} → ${next.retentionDays} 天（按下次启动生效）`,
      );
    }
    config = next;
    const push = biliRecipients(next);
    console.log(
      `[dafeiyu-qq] 运行时配置已应用：主人=${next.ownerQQ} 群白名单=${next.groups.join(",") || "无"}` +
        ` 推送=${push.join("/") || "关闭"} 回放=${next.historyMaxMessages} 条`,
    );
  },
});

process.on("SIGINT", () => {
  clearInterval(pruneTimer);
  adapter.close();
  reporter?.stop();
  control?.server.close();
  process.exit(0);
});
