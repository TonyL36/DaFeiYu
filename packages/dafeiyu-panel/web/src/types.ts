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

export interface ConversationScopeView {
  selfId: number | null;
  userId: number | null;
  groupId: number | null;
}

export interface ConversationEntry {
  key: string;
  scope: ConversationScopeView;
  messages: number;
  summaryChars: number;
  segments: number;
  updatedAt: string;
  size: number;
}

export interface ConversationsResponse {
  ok: true;
  at: string;
  dir: string;
  truncated: boolean;
  conversations: ConversationEntry[];
}

export interface ConversationDetailResponse {
  ok: true;
  at: string;
  key: string;
  scope: ConversationScopeView;
  messages: { role: "user" | "assistant"; content: string; at: number }[];
  summary: string;
  segments: { at: number; fromAt: number; toAt: number; text: string }[];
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
}

/** QQ 控制口返回的信封（`{ ok, path, config }`）。 */
export interface AccountUpstreamData {
  ok?: boolean;
  path?: string;
  config?: AccountConfigView;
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