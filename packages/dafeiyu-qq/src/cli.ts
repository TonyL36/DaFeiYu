import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { QQAdapter } from "./adapter";
import { BiliReporter } from "./bili";
import { BiliCommentReporter } from "./biliComment";
import { Archive } from "./archive";
import { sendMessage, listKnownContacts } from "./backfill";
import { EmojiLibrary } from "./emoji";
import { StickerService } from "./sticker";
import { startControlServer } from "./control";
import { ConfigStore, biliRecipients, type QqConfig } from "./config";
import { Greeter } from "./greeter";
import { ConversationStore } from "./history";
import { MemoryStore, routerSummarizer } from "./memory";
import { MissedService, STARTUP_LOOKBACK_MS, STARTUP_MAX_WINDOW_MS } from "./missed";
import { ScheduleDeliverer } from "./scheduler";

// 启动阶段日志：launcher 隐藏启动时若卡住，日志尾部能定位卡在哪一步（2026-12-07 两次开机启动挂起就是靠这个排查）。
console.log("[dafeiyu-qq] 启动：开始加载模块…");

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
// 这里只作为「文件里没写」时的兜底（占位群号，非真实群）。
if (!process.env.DAFEIYU_QQ_GROUPS) {
  process.env.DAFEIYU_QQ_GROUPS = "10003";
}

// 运行时配置：data/qq/config.json 优先，环境变量兜底；面板改完 reload 即生效，不重启进程。
const configStore = new ConfigStore({ file: resolve(repoRoot, "data", "qq", "config.json") });
let config = configStore.get();

console.log(`[dafeiyu-qq] 启动：配置就绪（主人=${config.ownerQQ}，端口=${port}）`);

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

console.log("[dafeiyu-qq] 启动：创建适配器（含 Agent 引导）…");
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
  agentTimeoutMs: config.agentTimeoutMs,
});

// eslint-disable-next-line no-console
console.log("[dafeiyu-qq] 启动：适配器已创建，开始监听");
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
    ` ｜ 主人：${config.ownerQQ} ｜ 单轮上限：${Math.round(config.agentTimeoutMs / 60_000)} 分钟（超时主动告知）` +
    ` ｜ 群白名单：${config.groups.join(",") || "无"}`,
);

// B站日报 QQ 推送桥：收件人 = biliRecipients(config)。
// **主人始终在内**；`biliPushTargets` 是额外收件人——填了就在主人之外顺带推给他们，空的就只推主人。
// 轮询 dsh-bili-scroll 的报告文件，只推「每个目标还没见过的**新增条目**」；面板改配置后按 reload 即时切换。
let reporter: BiliReporter | undefined;
let commentReporter: BiliCommentReporter | undefined;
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
  if (commentReporter) {
    commentReporter.stop();
    commentReporter = undefined;
  }
  reporterTargets = key;

  if (targets.length === 0) {
    // eslint-disable-next-line no-console
    console.log("[dafeiyu-qq] B站日报推送桥已关闭（开关关闭或未设收件人）");
    return;
  }

  // 默认路径必须跟着仓库走：2026-12-07 仓库从 D:\DaFeiYu 迁到 C:\DaFeiYu 后，
  // 这里写死 d:/... 导致日报桥读不到报告、整条推送静默失效（不报错）。用 repoRoot 派生。
  const reportDir =
    process.env.DAFEIYU_BILI_REPORT_DIR ?? resolve(repoRoot, ".dsh", "bili-duty", "out");
  const seenPath =
    process.env.DAFEIYU_BILI_SEEN_PATH ?? resolve(repoRoot, ".dsh", "bili-duty", "seen.md");
  const intervalMs = Number(process.env.DAFEIYU_BILI_PUSH_INTERVAL_MS ?? 60_000);
  const makeSend = (kind: "日报" | "评论") => (uid2: number, text: string) => {
    const ok = adapter.sendPrivate(uid2, text);
    archive?.recordDelivery({
      channel: "qq",
      to: String(uid2),
      kind,
      status: ok ? "accepted" : "unknown",
      detail: ok ? "已交给连接发送" : "无在线连接，下个周期重试",
    });
    if (ok) archive?.appendPush("qq", text);
    return ok;
  };

  reporter = new BiliReporter({
    reportDir,
    pushUserIds: targets,
    intervalMs,
    send: makeSend("日报"),
  });
  adapter.setReporter(reporter);
  reporter.start();

  commentReporter = new BiliCommentReporter({
    seenPath,
    reportDir,
    pushUserIds: targets,
    intervalMs,
    send: makeSend("评论"),
  });
  commentReporter.start();
  const extra = next.biliPushTargets.length
    ? `（主人 ${next.ownerQQ} + 额外 ${next.biliPushTargets.join(" / ")}）`
    : `（仅主人 ${next.ownerQQ}）`;
  // eslint-disable-next-line no-console
  console.log(`[dafeiyu-qq] B站日报推送桥已启用 -> QQ ${targets.join(" / ")}${extra}`);
}

applyPushBridge(config);

// 定时投递桥：读 DSH schedule 存储，到点的任务通过控制口发给主人（幂等，不重复发）。
// headless Agent 是短命进程，靠它登记；真正到点发消息由这个常驻循环来做。
const scheduleDeliverer = new ScheduleDeliverer(
  resolve(process.env.DSH_HOME ?? "", "storages", "schedule.json"),
  resolve(repoRoot, "data", "qq"),
);
const scheduleTimer = setInterval(() => {
  for (const task of scheduleDeliverer.dueTasks()) {
    const text = task.title && task.prompt
      ? `【定时提醒】${task.title}\n${task.prompt}`
      : (task.prompt || task.title);
    if (!text.trim()) continue;
    const ok = adapter.sendPrivate(config.ownerQQ, text);
    // eslint-disable-next-line no-console
    console.log(`[dafeiyu-qq] 定时投递 -> 主人 ${config.ownerQQ}：${text.slice(0, 60)}${ok ? "" : "（无在线连接，下轮重试？已标记，不重复）"}`);
  }
}, 60_000);
scheduleTimer.unref?.();

// 早安问候：每天固定时段给指定好友现写一句可爱问候（一天一次，失败重试）。
const greeter = new Greeter(
  resolve(repoRoot, "data", "qq", "greetings.json"),
  resolve(repoRoot, "data", "qq", "greeting-state.json"),
  async (prompt: string): Promise<string> => {
    const resp = await fetch(`${routerUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "dafeiyu",
        messages: [{ role: "user", content: prompt }],
        stream: false,
      }),
    });
    if (!resp.ok) throw new Error(`router returned ${resp.status}`);
    const data = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> };
    return data.choices?.[0]?.message?.content ?? "";
  },
  (to, text) => adapter.sendPrivate(to, text),
);
const greeterTimer = setInterval(() => {
  void greeter.tick();
}, 60_000);
greeterTimer.unref?.();
// eslint-disable-next-line no-console
console.log(`[dafeiyu-qq] 早安问候：${greeter.ready ? `每天 ${greeter.target} 号问好` : "未启用（data/qq/greetings.json 未配）"}`);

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
const backfillLedger = resolve(repoRoot, "data", "qq", "backfill.jsonl");

/** 机器人自己的 QQ 号：拼逐字记忆的会话键要用它（缺文件时退回 0 = 不写记忆）。 */
function readSelfId(): number {
  try {
    const n = Number(readFileSync(resolve(repoRoot, "data", "qq", "bot-account.txt"), "utf-8").trim());
    return Number.isInteger(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}
const selfId = readSelfId();

/** NapCat 日志来源：console 日志 + 最近两份文件日志（漏回检测的旁证）。 */
function napcatLogFiles(): string[] {
  const files = [resolve(repoRoot, "logs", "napcat.out.log")];
  try {
    const dir = resolve(repoRoot, "napcat-shell", "logs");
    const names = readdirSync(dir)
      .filter((n) => n.endsWith(".log"))
      .sort()
      .slice(-2);
    for (const name of names) files.push(resolve(dir, name));
  } catch {
    /* 没有文件日志也能只靠 console 日志 */
  }
  return files;
}

const missedService = new MissedService({
  adapter,
  archive,
  history,
  selfId,
  memoryDir,
  logFiles: napcatLogFiles,
  statePath: resolve(repoRoot, "data", "qq", "missed-state.json"),
  log: (m) => console.log(m),
});

const control = startControlServer({
  adapter,
  port: Number(process.env.DAFEIYU_QQ_CONTROL_PORT ?? 8081),
  token: process.env.DAFEIYU_QQ_CONTROL_TOKEN,
  config: configStore,
  send: (body) => {
    const outcome = sendMessage(body, {
      ownerQQ: configStore.get().ownerQQ,
      sendAllowlist: () => configStore.get().sendAllowlist,
      knownContacts: () => listKnownContacts(memoryDir, selfId),
      // 记账由 backfill 负责，这里用裸发送避免重复写逐字记忆。
      send: (to, text) => adapter.sendPrivate(to, text, { record: false }),
      archive,
      history,
      selfId,
      ledger: backfillLedger,
      log: (m) => console.log(m),
    });
    if (outcome.error) {
      const status = outcome.error.startsWith("收件人不在允许名单") ? 403 : 400;
      return { status, payload: { ok: false, error: outcome.error } };
    }
    return {
      status: 200,
      payload: {
        ok: outcome.ok,
        deduped: outcome.deduped,
        deliveryId: outcome.deliveryId,
        results: outcome.results,
        renderedChars: outcome.renderedChars,
      },
    };
  },
  missed: (hours) => ({
    status: 200,
    payload: {
      ok: true,
      hours,
      items: missedService.list(hours).map((i) => ({
        uid: i.uid,
        text: i.text,
        at: new Date(i.at).toISOString(),
      })),
    },
  }),
  answerMissed: async (limit) => {
    const result = await missedService.answer(limit);
    return { status: 200, payload: { ok: true, ...result } };
  },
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
        ` 推送=${push.join("/") || "关闭"} 回放=${next.historyMaxMessages} 条` +
        ` 单轮上限=${Math.round(next.agentTimeoutMs / 60_000)} 分钟`,
    );
  },
});

// 漏回补答：**每次启动后只扫一次**，而且只扫「上次进程停止 → 本次启动」这段（不做定时扫描、不做全量扫描）。
// 窗口取上次心跳时间 lastAliveAt（没有就用 30 分钟前），并限制最长 6 小时；每轮最多 2 条、
// 同一人 1 小时最多 1 条、两条间隔 20s。DAFEIYU_QQ_AUTO_MISSED=0 可关闭。
if (!/^(0|off|false|no)$/i.test(String(process.env.DAFEIYU_QQ_AUTO_MISSED ?? "").trim())) {
  // 先读心跳再开始打点，否则窗口会被自己覆盖成「现在」。
  const lastAliveAt = missedService.lastAlive();
  const heartbeat = setInterval(() => missedService.touchAlive(), 60_000);
  heartbeat.unref?.();

  let attempts = 0;
  const startupScan = () => {
    attempts += 1;
    if (!adapter.isOnline()) {
      if (attempts < 20) {
        const retry = setTimeout(startupScan, 15_000);
        retry.unref?.();
      }
      return;
    }
    const now = Date.now();
    const sinceRaw = lastAliveAt ?? now - STARTUP_LOOKBACK_MS;
    const since = Math.max(sinceRaw, now - STARTUP_MAX_WINDOW_MS);
    void missedService
      .answer(2, { since })
      .then((r) => {
        console.log(
          `[dafeiyu-qq] 启动后漏回补答：补 ${r.answered} 条（跳过 ${r.skipped} 条；` +
            `窗口 ${new Date(since).toLocaleString()} → 现在）`,
        );
      })
      .catch((err) => console.error("[dafeiyu-qq] 启动后漏回补答失败：", err));
  };
  const startupTimer = setTimeout(startupScan, 60_000);
  startupTimer.unref?.();
  console.log(
    "[dafeiyu-qq] 漏回补答：每次启动后只扫一次（窗口=上次停止→本次启动，最长 6 小时，最多 2 条）",
  );
}

process.on("SIGINT", () => {
  clearInterval(pruneTimer);
  clearInterval(scheduleTimer);
  clearInterval(greeterTimer);
  adapter.close();
  reporter?.stop();
  control?.server.close();
  process.exit(0);
});
