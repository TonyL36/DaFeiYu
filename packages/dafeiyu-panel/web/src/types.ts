/** 面板接口的响应类型（与 src/routes/*.ts 的实现逐字段对齐）。 */

export interface HealthResponse {
  ok: true;
  at: string;
  version: string;
  uptimeSec: number;
  host: string;
  port: number;
  audit:
    | { ok: true; count: number; headHash: string }
    | { ok: false; count: number; brokenAtSeq: number; reason: string };
}

/** 所有上游类接口（B 站 / QQ）的统一信封。 */
export interface Upstream<T = unknown> {
  ok: boolean;
  reachable: boolean;
  /** 仅在「面板侧缺配置、根本没发出请求」时为 false。 */
  configured?: boolean;
  upstreamStatus?: number;
  data?: T;
  error?: string;
  at: string;
}

/** QQ 控制口 /internal/state 的 data。 */
export interface QQStateData {
  online: boolean;
  lastOnlineAt: string;
  offlineMs: number;
  connections: number;
  personaSource: string;
  agentEnabled: boolean;
  ownerId: number;
  groupWhitelist: number[];
  visionEnabled: boolean;
}

/** /api/bili-duty/status 的 data（只列前端用到的键，其余保留在索引签名里）。 */
export interface BiliStatusData {
  loggedIn?: boolean;
  version?: string;
  ranToday?: boolean;
  pickedToday?: number;
  lastRunAt?: string | null;
  lastWhy?: string;
  missingDeps?: string[];
  notSynced?: string[];
  installFailed?: boolean;
  installing?: boolean;
  asrReady?: boolean;
  asrModelReady?: boolean;
  asrInstalling?: boolean;
  /** 插件当前配置（status 里回带）；关键词编辑器读这里的 keywords。 */
  config?: { keywords?: string[]; [key: string]: unknown };
  [key: string]: unknown;
}

/** GET /api/bili/report 的 data（代理插件 /api/bili-duty/report）。 */
export interface BiliReportData {
  day?: string;
  exists?: boolean;
  file?: string;
  text?: string;
  [key: string]: unknown;
}

/** GET /api/bili/watched 的单行（读插件归档 `digest/<月>.md`，不是插件 /watched 接口）。 */
export interface BiliWatchedRow {
  day?: string;
  bvid?: string;
  title?: string;
  up?: string;
  status?: string;
  picked?: boolean;
  commented?: boolean;
  delivered?: boolean;
  url?: string;
  tier?: string;
  why?: string;
  note?: boolean;
  [key: string]: unknown;
}

export interface BiliWatchedData {
  /** 读的是哪个月的归档（`YYYY-MM`）。 */
  month?: string;
  total?: number;
  offset?: number;
  limit?: number;
  rows?: BiliWatchedRow[];
  [key: string]: unknown;
}

/** B站自己的小本本（`.dsh/bili-duty/notebook.md`，与 QQ/微信 隔离）。 */
export interface BiliNotebookResponse {
  ok: boolean;
  at: string;
  path: string;
  exists: boolean;
  text: string;
  error?: string;
}

export interface DiagnosticsResponse {
  ok: true;
  at: string;
  state: Upstream<QQStateData>;
  log: {
    file: string | null;
    lines: string[];
    truncated?: boolean;
    size?: number;
    mtime?: string;
    error?: string;
  };
  note: string;
}

export interface ArchiveFile {
  name: string;
  size: number;
  mtime: string;
}

export interface ArchiveKind {
  kind: string;
  label: string;
  dir: string;
  files: ArchiveFile[];
}

export interface ArchiveListResponse {
  ok: true;
  at: string;
  kinds: ArchiveKind[];
}

export interface ArchiveTailResponse {
  ok: true;
  kind: string;
  label: string;
  file: string;
  lines: string[];
  truncated: boolean;
  size: number;
  mtime: string;
}

export interface LoginStartData {
  ok?: boolean;
  key?: string;
  url?: string;
  /** data:image/png;base64,... */
  qr?: string;
  message?: string;
  [key: string]: unknown;
}

export type LoginState = "waiting" | "scanned" | "ok" | "expired" | "unknown";

export interface LoginPollData {
  ok?: boolean;
  state?: LoginState;
  code?: number;
  message?: string;
  file?: string;
  [key: string]: unknown;
}

export type PresetName = "温和小傲娇" | "傲娇加强" | "温柔" | "认真" | "摸鱼";

export interface StyleState {
  preset: PresetName;
  tsundere: number;
  kindness: number;
  chattiness: number;
  emoji: number;
  note: string;
}

export type StylePatch = Partial<StyleState>;

export type SliderKey = "tsundere" | "kindness" | "chattiness" | "emoji";

export type PresetDefaults = Record<PresetName, Record<SliderKey, number>>;

export interface GlobalStyleResponse {
  ok: true;
  at: string;
  style: StyleState;
  presets: PresetName[];
  presetDefaults: PresetDefaults;
  defaults: StyleState;
  noteMax: number;
}

export interface TargetStyleResponse {
  ok: true;
  at: string;
  key: string;
  override: StylePatch | null;
  /** 套用本键覆盖后的实际生效值。 */
  style: StyleState;
  presets: PresetName[];
  presetDefaults: PresetDefaults;
  noteMax: number;
}

/* ---------- NapCat 日志（GET /api/logs/{list,tail}，只读、已脱敏） ---------- */

export interface LogsListResponse {
  ok: true;
  at: string;
  dir: string;
  files: ArchiveFile[];
}

export interface LogsTailResponse {
  ok: true;
  file: string;
  lines: string[];
  truncated: boolean;
  size: number;
  mtime: string;
}

/* ---------- 会话与记忆（GET /api/conversations[/:key]，只读） ---------- */

/** 会话所属通道：QQ 号 / 微信 wxid（两者记忆格式同构，用 `?channel=` 切换数据源）。 */
export type ConversationChannelView = "qq" | "wechat";

/**
 * 私聊关系档位（只做面板本地「记忆 / 画像」，不进入对话、不写聊天记录）。
 * 群聊没有关系这一档；主人由账号配置单独识别，不在此列。
 */
export type RelationKindView =
  | "family"
  | "relative"
  | "friend"
  | "classmate"
  | "junior"
  | "colleague"
  | "mentor"
  | "client"
  | "online"
  | "ambiguous"
  | "acquaintance"
  | "business";

export interface ConversationScopeView {
  channel: ConversationChannelView;
  /** 自身标识（QQ 号 / wxid）。 */
  selfId: string | null;
  /** 私聊对方 id（QQ 号 / wxid）。 */
  userId: string | null;
  /** 群 id（微信为 `xxx@chatroom`）。 */
  groupId: string | null;
}

export interface ConversationEntry {
  key: string;
  scope: ConversationScopeView;
  /** 会话展示名（微信按昵称映射解析；QQ 或取不到名时为 null）。 */
  displayName: string | null;
  /** 关系档位；群聊恒为 null。 */
  relation: RelationKindView | null;
  /** 画像里的称呼（用户/AI 写的「母亲」这类），没有就是 null。 */
  relationTitle: string | null;
  /** 指向「人」的画像 id；群聊/未设置时为 null。 */
  personId: string | null;
  messages: number;
  summaryChars: number;
  segments: number;
  /** 小本本「事」的条数；0 表示没有。 */
  notebook: number;
  updatedAt: string;
  size: number;
}

export interface ConversationsResponse {
  ok: true;
  at: string;
  channel: ConversationChannelView;
  dir: string;
  truncated: boolean;
  conversations: ConversationEntry[];
}

export interface ConversationDetailResponse {
  ok: true;
  at: string;
  channel: ConversationChannelView;
  key: string;
  scope: ConversationScopeView;
  /** 会话展示名（微信按昵称映射解析；取不到时为 null）。 */
  displayName: string | null;
  /** 关系档位；群聊恒为 null。 */
  relation: RelationKindView | null;
  relationTitle: string | null;
  personId: string | null;
  messages: { role: "user" | "assistant"; content: string; at: number }[];
  summary: string;
  segments: { at: number; fromAt: number; toAt: number; text: string }[];
  /** 小本本「事」：带日期/原话/状态，不是聊天消息。 */
  notebook: {
    id: string;
    date: string;
    text: string;
    quote: string;
    by?: string;
    status: "open" | "done" | string;
  }[];
}

/** 关系画像里的一条历史快照。 */
export interface RelationSnapshotView {
  version: number;
  at: string;
  relation: RelationKindView;
  title: string;
  note: string;
  summary: string;
  tags: string[];
  source: "user" | "ai-apply" | "rollback" | "migrate" | "link" | "unlink" | string;
}

/** 一个「人」的画像；可同时挂 QQ 和微信的会话。 */
export interface RelationPersonView {
  id: string;
  relation: RelationKindView;
  title: string;
  note: string;
  summary: string;
  tags: string[];
  channels: string[];
  currentVersion: number;
  updatedAt: string;
  history: RelationSnapshotView[];
}

export interface RelationsResponse {
  ok: true;
  at: string;
  file: string;
  kinds: RelationKindView[];
  labels: Record<RelationKindView, string>;
  limits: { title: number; note: number; summary: number; tags: number; tag: number };
  people: RelationPersonView[];
  keyToPerson: Record<string, { personId: string; relation: RelationKindView; title: string }>;
}

export interface RelationProposalView {
  title: string;
  summary: string;
  questions: string[];
}

export interface RelationProposalResponse {
  ok: true;
  at: string;
  personId: string;
  baseVersion: number;
  proposal: RelationProposalView;
}

export interface RelationRecordView {
  relation: RelationKindView;
  updatedAt: string;
}

export interface RelationsResponse {
  ok: true;
  at: string;
  file: string;
  kinds: RelationKindView[];
  labels: Record<RelationKindView, string>;
  relations: Record<string, RelationRecordView>;
}

export interface AuditVerifyResponse {
  ok: boolean;
  count: number;
  headHash?: string;
  seq?: number;
  reason?: string;
}

/* ---------- 账号（GET /api/account，代理 QQ 控制口 /internal/config） ---------- */

/** 与 `packages/dafeiyu-qq/src/config.ts` 的 `QqConfig` 对齐的只读视图。 */
export interface AccountConfigView {
  ownerQQ?: number;
  groups?: number[];
  biliPushEnabled?: boolean;
  biliPushTargets?: number[];
  historyMaxMessages?: number;
  retentionDays?: number;
  /** 主人每轮原生 Agent 的上限（毫秒）；默认 15 分钟。 */
  agentTimeoutMs?: number;
}

/** QQ 控制口返回的信封（`{ ok, path, config }`）。 */
export interface AccountUpstreamData {
  ok?: boolean;
  path?: string;
  config?: AccountConfigView;
}

/* ---------- 模型路由「多级选择」（GET/POST /api/router/*） ---------- */

export interface RouterProviderView {
  name: string;
  tier: string;
  category: string | null;
  model: string;
  base_url: string;
  priority: number | null;
  enabled: boolean;
  hasKey: boolean;
}

export interface RouterStateResponse {
  ok: true;
  at: string;
  providers: RouterProviderView[];
  selection: Record<string, string> | null;
  providersReachable: boolean;
  health: {
    reachable: boolean;
    upstreamStatus?: number;
    data?: unknown;
    error?: string;
  };
}

export interface RouterSelectionResponse {
  ok: boolean;
  selection?: Record<string, string>;
}

export interface RouterTestResponse {
  ok: boolean;
  at: string;
  results: Record<string, Upstream<unknown>>;
}

export interface RouterImportResponse {
  ok: boolean;
  imported?: string[];
  count?: number;
  error?: string;
  reachable?: boolean;
  upstreamStatus?: number;
}

/* ---------- 微信通道（GET /api/wechat/state，代理微信控制口 /internal/state） ---------- */

/** 与 `packages/dafeiyu-wechat/src/adapter.ts` 的 `WeChatStatus` 对齐。 */
export interface WeChatStateData {
  online: boolean;
  /** 机器人自己的 wxid；sidecar 还没报上来时为空串。 */
  selfWxid: string;
  selfNick: string;
  /** 主人 wxid（只有它可用完整工具集）。 */
  ownerWxid: string;
  ownerAlias: string;
  personaSource: string;
  agentEnabled: boolean;
  /** 非主人私聊 + 群聊用的受限 Agent 是否装配。 */
  guestAgentEnabled: boolean;
  /** 群聊白名单（`xxx@chatroom`）；空 = 不响应任何群。 */
  groupWhitelist: string[];
  /** 已启用的群级插件名。 */
  plugins: string[];
  listenerRunning: boolean;
  lastHealthAt: string;
  /** 最后一次确认在线的时间（ISO）；从未探活过时为空串。 */
  lastOnlineAt: string;
  /** 已离线时长（毫秒）；在线时为 0。对齐 QQ `status` 语义。 */
  offlineMs: number;
  /** sidecar 是否可达的最后一次探针结论（进程级事实，不是 TTL 推测）。 */
  sidecarReachable: boolean;
  /** 微信客户端是否在跑（sidecar 枚举 weixin.exe 主窗口得出的进程级事实）。 */
  clientAlive: boolean;
  /** sidecar 报上来的 GUI/窗口错误原文（如「未找到微信主窗口」）；没有则为空串。 */
  sidecarError: string;
  /** sidecar 待发队列积压条数（推给控制口失败、落盘等重放的消息）。 */
  pendingIngest: number;
  /** sidecar 永久丢弃条数（控制口 4xx 拒收 / 队列超限）。 */
  droppedIngest: number;
}

/** 群回复方式：引用 / @ / 纯文本。 */
export type WeChatGroupReplyMode = "quote" | "at" | "text";
/** 群回复策略：监听打分 / 全回复 / 点名。 */
export type WeChatGroupReplyStrategy = "monitor" | "all" | "mention";

/** 与 `packages/dafeiyu-wechat/src/config.ts` 的 `WeChatConfig` 对齐的只读视图。 */
export interface WeChatConfigView {
  enabled?: boolean;
  ownerWxid?: string;
  ownerAlias?: string;
  groups?: string[];
  groupTriggers?: string[];
  groupReplyWindowMs?: number;
  groupReplyMax?: number;
  groupReplyMode?: WeChatGroupReplyMode;
  groupReplyStrategy?: WeChatGroupReplyStrategy;
  historyMaxMessages?: number;
  /** 微信窗口几何（屏幕像素）；null/缺省表示沿用内置默认 80/40/1180/980。 */
  windowX?: number;
  windowY?: number;
  windowWidth?: number;
  windowHeight?: number;
  /** 端口只在启动时读环境变量，面板不可写。 */
  sidecarPort?: number;
  controlPort?: number;
}

/** 微信控制口返回的信封（`GET /internal/config` 为 `{ ok, path, config }`，写入回 `restartRequired`）。 */
export interface WeChatConfigUpstreamData {
  ok?: boolean;
  path?: string;
  config?: WeChatConfigView;
  restartRequired?: string[];
}

/** GET /api/wechat/groups 的单个群（微信控制口 /internal/groups 回传）。 */
export interface WeChatGroupView {
  id: string;
  name: string;
  /** 当前是否已在群白名单里（面板勾选态仍以 config.groups 为准）。 */
  whitelisted: boolean;
}

/** GET /api/wechat/groups 的 data。 */
export interface WeChatGroupsData {
  groups: WeChatGroupView[];
}

/** `POST /api/wechat/reconnect` 的 data（微信控制口 /internal/reconnect 的返回）。 */
export interface WeChatReconnectData {
  ok?: boolean;
  at?: string;
  reason?: string;
  online?: boolean;
  listenerRunning?: boolean;
  state?: WeChatStateData;
}

/* ---------- QQ 一键重登（NapCat WebUI 代理） ---------- */

export interface NapCatStatusView {
  isLogin?: boolean;
  isOffline?: boolean;
  loginError?: string;
  loginPhase?: string;
  [key: string]: unknown;
}

export interface NapCatLoginData {
  status?: NapCatStatusView;
  /** 快速登录账号列表（NapCat 原样返回）。 */
  accounts?: unknown[];
  /** data:image/png;base64,... —— NapCat 自己写下的二维码，没有则为 null。 */
  qrcode?: string | null;
  qrcodeAt?: string | null;
}

export interface NapCatResult<T = unknown> {
  ok: boolean;
  reachable: boolean;
  /** 面板侧读不到 NapCat WebUI 令牌时为 false（根本没发出请求）。 */
  configured: boolean;
  upstreamStatus?: number;
  data?: T;
  message?: string;
  error?: string;
  at: string;
}

/* ---------- 人设提案流（设计 §5） ---------- */

export interface PersonaSectionView {
  title: string;
  body: string;
  /** immutable 段：提案与「按段落编辑」都不许碰。 */
  immutable: boolean;
  hash?: string;
}

export type PersonaOp =
  | { op: "replace"; section: string; before: string; after: string }
  | { op: "add"; section: string; after: string }
  | { op: "remove"; section: string; before: string };

export interface PersonaVersionView {
  version: number;
  at: string;
  note: string;
  sections: number;
  file: string;
}

export interface PersonaHistoryView {
  current: number;
  versions: PersonaVersionView[];
}

export interface PersonaBiliCopy {
  path: string;
  exists: boolean;
  /** B 站值班副本是否与人设真源一致（只对照，不自动同步）。 */
  upToDate: boolean;
}

export interface PersonaResponse {
  ok: true;
  at: string;
  file: string;
  /** 真源文件是否已存在；不存在时 sections 为空（面板不编内容）。 */
  exists: boolean;
  version: number;
  raw: string;
  preamble: string;
  sections: PersonaSectionView[];
  biliCopy: PersonaBiliCopy;
  history: PersonaHistoryView;
}

export interface PersonaProposeResponse {
  ok: boolean;
  at: string;
  baseVersion: number;
  version?: number;
  reason?: string;
  diff: PersonaOp[];
  /** 校验不通过时的理由（如「要改不可变段落」）；此时 ok=false 且未落盘。 */
  rejected?: string;
}

/* ---------- QQ 发消息与漏回消息（GET /api/qq/contacts 等，代理 QQ 控制口） ---------- */

export interface QQContactView {
  uid: number;
  /** 记忆文件里没有昵称：取不到就是 null，前端回退显示 QQ 号。 */
  label: string | null;
}

/** GET /api/qq/contacts：磁盘上的私聊联系人 + 控制口给出的主人 QQ 号。 */
export interface QQContactsResponse {
  ok: boolean;
  /** 控制口读不到 / 未配置时为 null。 */
  ownerQQ: number | null;
  contacts: QQContactView[];
  /** 仅在「面板侧缺控制口令牌、根本没发出请求」时为 false。 */
  configured?: boolean;
  error?: string;
  at: string;
}

/** 上游 /internal/send 回传的每个收件人状态（字段名做兼容读取）。 */
export interface QQSendResultView {
  uid?: number;
  to?: number;
  ok?: boolean;
  delivered?: boolean;
  status?: string;
  error?: string;
  detail?: string;
  [key: string]: unknown;
}

/** POST /api/qq/send 的响应：上游 JSON 原样回传；4xx/5xx 会变成 ApiError 走 catch。 */
export interface QQSendResponse {
  ok?: boolean;
  sent?: number;
  delivered?: number;
  results?: QQSendResultView[];
  failed?: QQSendResultView[];
  reachable?: boolean;
  configured?: boolean;
  error?: string;
  at?: string;
  [key: string]: unknown;
}

/** 漏回消息的单条（上游字段名保持原样，前端做兼容读取）。 */
export interface QQMissedItemView {
  uid?: number | string;
  at?: string | number;
  text?: string;
  preview?: string;
  content?: string;
  [key: string]: unknown;
}

/**
 * GET /api/qq/missed：面板在代理信封外顺手把 items 提到顶层，便于前端一次取到；
 * 上游原始 JSON 仍完整放在 data 里。
 */
export interface QQMissedResponse {
  ok: boolean;
  reachable?: boolean;
  configured?: boolean;
  upstreamStatus?: number;
  hours?: number;
  items: QQMissedItemView[];
  error?: string;
  at?: string;
  data?: { items?: QQMissedItemView[]; [key: string]: unknown };
  [key: string]: unknown;
}

/** POST /api/qq/answer-missed 的响应（上游 JSON 原样回传）。 */
export interface QQAnswerMissedResponse {
  ok?: boolean;
  answered?: number;
  sent?: number;
  count?: number;
  /** 被限流规则跳过的条数（同一人 1 小时内只补 1 条）。 */
  skipped?: number;
  limit?: number;
  reachable?: boolean;
  configured?: boolean;
  error?: string;
  at?: string;
  [key: string]: unknown;
}

/* ---------- 通道运维 / 一键修复（GET /api/ops/status 与四个 POST） ---------- */

/** 端口自检的一行。 */
export interface OpsPortView {
  name: string;
  port: number;
  listening: boolean;
}

/** 目录完整性：Low 才需要修；Unknown = icacls 读不到（超时 / 无权限）。 */
export type OpsIntegrityView = "Medium" | "Low" | "Unknown";

/** GET /api/ops/status：只读自检，聚合 8 个端口 + 进程数 + QQ 版本 / 完整性 / 热更新。 */
/** 微信看护任务（可选计划任务）：面板开关读它。 */
export interface WechatWatchdogData {
  ok: boolean;
  task: string;
  installed: boolean;
  state?: string;
  lastRun?: string;
  lastResult?: number;
  nextRun?: string;
  intervalMinutes?: number | null;
  paused: boolean;
  scriptPresent: boolean;
  error?: string;
  enabled?: boolean;
  output?: string;
}
export interface OpsStatusResponse {
  ok: boolean;
  at: string;
  ports: OpsPortView[];
  processes: { qq: number | null; napcatBoot: number | null };
  qq: {
    adapterOnline: boolean;
    napcatWebui: boolean;
    version: string | null;
    integrity: OpsIntegrityView;
    hotUpdateReady: string;
    /** 面板有没有读到 QQ 控制口令牌；没有时 adapterOnline 无从判断。 */
    configured: boolean;
  };
  warnings: string[];
}

/** POST /api/ops/restart-qq-adapter 的响应。 */
export interface OpsRestartAdapterResponse {
  ok: boolean;
  waitedMs: number;
  /** 令牌没配置时为 null；否则是控制口 /internal/health 的 online。 */
  health: { online: boolean } | null;
  logTail: string[];
  error?: string;
}

/** POST /api/ops/restart-napcat 的响应。 */
export interface OpsRestartNapcatResponse {
  ok: boolean;
  waitedMs: number;
  qqProcs: number | null;
  webui: boolean;
  note?: string;
  killExitCode?: number | null;
  error?: string;
}

/** 热更新配置里与 NapCat 兼容性相关的那几个字段。 */
export interface OpsHotUpdateView {
  readyVersion: string;
  readyType: string;
  unzipRetryCount: number;
}

/** POST /api/ops/fix-hotupdate 的响应。 */
export interface OpsFixHotupdateResponse {
  ok: boolean;
  before?: OpsHotUpdateView;
  after?: OpsHotUpdateView;
  error?: string;
}

/** POST /api/ops/fix-integrity 的每条 icacls 结果。 */
export interface OpsFixIntegrityRow {
  name: string;
  target: string;
  exitCode: number;
  output: string;
}

/** POST /api/ops/fix-integrity 的响应。 */
export interface OpsFixIntegrityResponse {
  ok: boolean;
  results: OpsFixIntegrityRow[];
  error?: string;
}