/**
 * 微信只认纯文本（与 QQ 同理）。
 * ============================================================================
 * 模型经常把回复写成 markdown，微信里不会渲染。这里是**确定性**兜底：回复落地
 * 前一律走 `toPlainText`。人设里也有同样要求（双保险）。
 *
 * 与 QQ 的差异：微信单条气泡更窄，切分阈值取 500（QQ 是 800）。
 */

/** 把一段 markdown 转成适合微信阅读的纯文本；空输入返回空串。 */
export function toPlainText(input: string): string {
  let s = String(input ?? "");
  if (!s.trim()) return "";

  // 代码块 ```lang\n...\n``` → 只留里面的内容（并吃掉紧贴的换行）
  s = s.replace(/```[^\n]*\n([\s\S]*?)\n?```/g, "$1");
  s = s.replace(/```/g, "");

  // 行内代码 `x` → x
  s = s.replace(/`([^`\n]+)`/g, "$1");

  // 标题 ### x → x
  s = s.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, "");

  // 引用 > x → x
  s = s.replace(/^[ \t]{0,3}>[ \t]?/gm, "");

  // 链接 [文字](url) → 文字（url）；裸链接保持原样
  s = s.replace(/\[([^\]\n]*)\]\((https?:\/\/[^)\s]+)\)/g, (_m, text: string, url: string) =>
    text ? `${text}（${url}）` : url,
  );

  // 图片 ![alt](url) → url
  s = s.replace(/!\[([^\]\n]*)\]\((https?:\/\/[^)\s]+)\)/g, "$2");

  // 强调 **x** __x__ *x* _x_ ~~x~~ → x
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "$1");
  s = s.replace(/__([^_\n]+)__/g, "$1");
  s = s.replace(/~~([^~\n]+)~~/g, "$1");
  s = s.replace(/(^|[^*\w])\*([^*\n]+)\*/g, "$1$2");
  s = s.replace(/(^|[^_\w])_([^_\n]+)_/g, "$1$2");

  // 无序列表 - / * / + → ·
  s = s.replace(/^[ \t]{0,3}[-*+][ \t]+/gm, "· ");

  // 分隔线 --- / *** / ___ → 整行去掉
  s = s.replace(/^[ \t]{0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*\r?\n?/gm, "");

  // 多余空行压紧
  s = s.replace(/\n{3,}/g, "\n\n");

  return s.trim();
}

/**
 * 按 maxLen 切成多段，优先在换行或句号处切。
 * 微信单条气泡窄，默认 500。
 */
export function splitForWeChat(input: string, maxLen = 500): string[] {
  const text = String(input ?? "");
  if (!text) return [];
  if (text.length <= maxLen) return [text];

  const parts: string[] = [];
  let rest = text;
  while (rest.length > maxLen) {
    const window = rest.slice(0, maxLen);
    const cut = Math.max(window.lastIndexOf("\n"), window.lastIndexOf("。"));
    const at = cut > maxLen * 0.5 ? cut + 1 : maxLen;
    parts.push(rest.slice(0, at).trim());
    rest = rest.slice(at);
  }
  if (rest.trim()) parts.push(rest.trim());
  return parts;
}