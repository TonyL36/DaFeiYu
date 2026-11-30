/**
 * 会话级逐字历史（内存环形，不落盘）。
 * ----------------------------------------------------------------------------
 * 与 QQ 侧同构：同会话串行，不同会话隔离。只保留最近 N 条（user + assistant 都算），
 * 落盘与长期记忆不属本期。
 */
import type { AgentTurn } from "./agent";

export class HistoryStore {
  private readonly map = new Map<string, AgentTurn[]>();
  private readonly max: number;

  constructor(max = 12) {
    this.max = Math.max(1, Math.floor(max));
  }

  get(key: string): AgentTurn[] {
    return [...(this.map.get(key) ?? [])];
  }

  /** 追加一轮问答；超出上限时从最旧处截断。 */
  append(key: string, userText: string, answer: string): void {
    const list = this.map.get(key) ?? [];
    list.push({ role: "user", content: userText });
    list.push({ role: "assistant", content: answer });
    while (list.length > this.max) list.shift();
    this.map.set(key, list);
  }

  clear(key: string): void {
    this.map.delete(key);
  }

  get size(): number {
    return this.map.size;
  }
}