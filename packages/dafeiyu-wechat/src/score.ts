/**
 * 群消息评分器（纯函数）：供「监听打分」策略在每个窗口挑「回哪几条」。
 * ============================================================================
 * 分数只用于排序（同窗口内谁更值得回），不决定「要不要回」——要不要回由
 * 窗口 + 条数上限决定（每分钟有消息就回 1 条，消息多就打分挑前 N 条）。
 * `reasons` 写进日志，方便事后对账「为什么挑这条」。
 */
import type { InboundMessage } from "./channel";

export interface ScoreResult {
  score: number;
  reasons: string[];
}

/** 判断是否疑问句：问号或常见疑问词。 */
const QUESTION_RE = /[?？]|怎么|什么|为什么|如何|哪|吗|呢|能不能|可以|多少|几点/;

/** 判断是否请求/任务：让机器人帮忙做事的词。 */
const REQUEST_RE = /帮忙|帮我|求助|教我|查一下|查查|搜|写|做|给|来一|推荐|介绍|讲|翻译|总结|算/;

/** 人设相关名字：提到就算「在叫它」。 */
const NAME_RE = /大肥鱼|肥鱼|鱼鱼|鲸鱼|谨旸/;

export function scoreGroupMessage(inbound: InboundMessage, triggers: readonly string[]): ScoreResult {
  let score = 0;
  const reasons: string[] = [];
  const text = (inbound.text ?? "").trim();

  if (inbound.mentionsSelf) {
    score += 50;
    reasons.push("@机器人");
  }
  if (inbound.quotesSelf) {
    score += 50;
    reasons.push("引用机器人");
  }
  for (const trigger of triggers) {
    const t = String(trigger ?? "").trim();
    if (!t) continue;
    if (text.toLowerCase().startsWith(t.toLowerCase())) {
      score += 30;
      reasons.push(`前缀「${t}」`);
      break;
    }
  }
  if (QUESTION_RE.test(text)) {
    score += 20;
    reasons.push("疑问");
  }
  if (REQUEST_RE.test(text)) {
    score += 15;
    reasons.push("请求");
  }
  if (NAME_RE.test(text)) {
    score += 10;
    reasons.push("提到名字");
  }
  if (text.length >= 25) {
    // 有实质内容（不是「[强]」这种表情/寒暄）：@ 或引用时值得回。
    score += 20;
    reasons.push("内容充实");
  } else if (text.length >= 4 && text.length <= 200) {
    score += 5;
    reasons.push("内容适中");
  }
  return { score, reasons };
}
