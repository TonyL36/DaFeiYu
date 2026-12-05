/**
 * sidecar（Python）与本进程之间的线协议类型。
 * ----------------------------------------------------------------------------
 * sidecar 只回传「库里读到的原始事实」，不做任何判断：发送者、类型、正文、
 * 会话都保持微信原样；归一化（剥前缀、判群、判自己）全部在 Node 侧完成。
 */

export interface SidecarSelf {
  wxid: string;
  nick: string;
  remark?: string;
}

export interface SidecarHealth {
  ok: boolean;
  self?: SidecarSelf;
  dbReady: boolean;
  guiReady: boolean;
  listenerRunning: boolean;
  /**
   * 微信客户端进程级事实：weixin.exe 的 Qt 主窗口是否存在（sidecar 枚举窗口得出）。
   * `ok` 只说明 sidecar 自己活着——客户端关掉后它仍会回 ok / dbReady，所以
   * 「在线」必须另看这一项。旧版 sidecar 不返回该字段。
   */
  clientAlive?: boolean;
  /** 窗口枚举本身失败时的原因（不是「客户端不在」）。 */
  clientError?: string;
  /** GUI 初始化失败原因（如「未找到微信主窗口，请确认微信已登录并运行」）。 */
  guiError?: string;
  /** 待发队列积压条数：推给 Node 失败的消息先落盘，等控制口恢复后重放。 */
  pendingCount?: number;
  /** 永久丢弃条数（Node 4xx 拒收 / 队列超限），只增不减。 */
  droppedCount?: number;
  /** 最近一次推送失败的原因（成功重放后清空）。 */
  lastIngestError?: string;
  /** sidecar 版本，便于排查 */
  version?: string;
}

export interface SidecarSession {
  /** 会话原始 username：好友 wxid 或 `xxx@chatroom`。 */
  username: string;
  /** 显示名（群名 / 备注 / 昵称）。 */
  name?: string;
  unread?: number;
  isGroup: boolean;
  lastTime?: number;
}

/** sidecar 推送过来的单条消息（字段与 `wechatauto` 的 `_msg_row_to_dict` 对齐）。 */
export interface SidecarMessage {
  /** 所属会话原始 username。 */
  session: string;
  localId: number | string;
  shard?: string;
  sortSeq: number;
  /** 中文类型标签：`文本` / `图片` / `红包` … */
  type: string;
  /** 发送者 wxid；群消息里是群成员，私聊里是对方。 */
  senderWxid: string;
  /** 群成员的群昵称（能取到就带）。 */
  senderName?: string;
  /** 原始正文；群消息带 `wxid_xxx:\n` 前缀，需在 Node 侧剥。 */
  content: string;
  createTime: number;
  /** 图片消息的本地绝对路径（sidecar 已解密落盘）；非图片 / 取不到时缺省。 */
  imagePath?: string;
}

export interface SidecarSendResponse {
  ok: boolean;
  /** 库内确认消息已落库时为 true；未确认但已提交时也返回 ok，附 verified=false。 */
  verified?: boolean;
  reason?: string;
  elapsedMs?: number;
}

/** 微信窗口几何（`x/y/w/h`，屏幕像素）；面板可配置。 */
export interface WindowGeometry {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** sidecar `/window/prepare`、`/window/release` 的返回。 */
export interface SidecarWindowResponse {
  ok?: boolean;
  hwnd?: number;
  moved?: boolean;
  visible?: boolean;
  uiaWoken?: boolean;
  rect?: number[];
  size?: number[];
  /** `/window/release` 还原的遮挡窗口个数。 */
  restored?: number;
  reason?: string;
}