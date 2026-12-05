/**
 * 微信消息的确定性归一化（纯函数，便于单测）。
 * ----------------------------------------------------------------------------
 * 实机事实（探测得到）：
 *   - 群消息 `content` 带 `wxid_xxx:\n` 前缀，正文在后面；
 *   - `sender_username` 已单独给出，优先用它，不要从前缀猜；
 *   - 群内 @ 在正文里形如 `@昵称\u2005`（U+2005 是微信的窄空格）。
 */

/** 剥掉群消息正文里的 `wxid_xxx:\n` 前缀。只在「冒号紧跟换行」时剥，绝不误伤 `http://`。 */
export function stripSenderPrefix(content: string): string {
  const text = String(content ?? "");
  const m = text.match(/^([A-Za-z0-9_@.\-]+):\r?\n/);
  if (!m) return text;
  // 前缀必须是类 wxid / username 的形态，且冒号后直接换行（正文另起一行）。
  const id = m[1];
  if (!/_|^wxid|[0-9]/.test(id)) return text;
  return text.slice(m[0].length);
}

/** 群消息是否 @ 到机器人。按昵称与 wxid 双匹配，容忍全角＠与窄空格。 */
export function mentionsInText(text: string, nicknames: Array<string | undefined>): boolean {
  const body = String(text ?? "").replace(/\u2005/g, " ");
  const names = nicknames.map((n) => String(n ?? "").trim()).filter((n) => n.length > 0);
  if (!names.length) return false;
  for (const name of names) {
    if (body.includes(`@${name}`) || body.includes(`＠${name}`)) return true;
  }
  return false;
}

/** 群触发前缀：命中则剥掉前缀并返回触发标记。 */
export function stripTriggerPrefix(
  text: string,
  triggers: readonly string[],
): { text: string; triggered: boolean } {
  const body = String(text ?? "").trim();
  for (const trigger of triggers) {
    const t = String(trigger ?? "").trim();
    if (!t) continue;
    if (body.toLowerCase().startsWith(t.toLowerCase())) {
      const rest = body.slice(t.length).replace(/^[\s,，:：、]+/, "").trim();
      return { text: rest, triggered: true };
    }
  }
  return { text: body, triggered: false };
}

/** 红包 / 转账类消息：只用于「感知」，本期不实现抢。 */
export function isRedPacketType(type: string): boolean {
  return /红包|转账/.test(String(type ?? ""));
}

/** 图片消息（库里是中文标签 `图片`；`动画表情` 不算，走原逻辑）。 */
export function isImageType(type: string): boolean {
  return /图片/.test(String(type ?? ""));
}

/** 会话 username 是否群聊。 */
export function isGroupSession(username: string): boolean {
  return String(username ?? "").endsWith("@chatroom");
}

/** 消息幂等键：微信 `local_id` 只在分片内唯一，必须带上 shard。 */
export function messageIdOf(message: { shard?: string; localId: number | string }): string {
  return `${message.shard ?? "main"}#${message.localId}`;
}