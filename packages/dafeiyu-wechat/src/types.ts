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
}

export interface SidecarSendResponse {
  ok: boolean;
  /** 库内确认消息已落库时为 true；未确认但已提交时也返回 ok，附 verified=false。 */
  verified?: boolean;
  reason?: string;
  elapsedMs?: number;
}