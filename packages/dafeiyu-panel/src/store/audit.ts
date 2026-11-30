/**
 * append-only 链式哈希审计（设计 §7）。
 *
 * 每条记录：{seq, at, actor, action, target, before, after, result, prev, hash}
 *   - prev：上一条的 hash，首条固定 "GENESIS"
 *   - hash：sha256(prev + canonical(entry))，canonical 为键序稳定的 JSON
 *
 * 特点：
 *   - 只追加，不改不删（tamper-evident）
 *   - verifyChain() 从第一条开始逐条校验链路，返回首个断裂位置
 *   - 尾部残缺行（进程崩溃导致半行）会被如实报告，但不重置、不删数据
 */
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";

export const GENESIS = "GENESIS";

export interface AuditEntryInput {
  actor: string;
  action: string;
  target: string;
  before?: unknown;
  after?: unknown;
  result: string;
}

export interface AuditRecord extends AuditEntryInput {
  seq: number;
  at: string;
  prev: string;
  hash: string;
}

export type VerifyResult =
  | { ok: true; count: number; headHash: string }
  | { ok: false; count: number; seq: number; reason: string };

/** 键序稳定的 JSON 序列化：对象键按字典序排列，递归生效。 */
export function canonicalize(value: unknown): string {
  return JSON.stringify(sortDeep(value));
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value && typeof value === "object") {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(src).sort()) out[key] = sortDeep(src[key]);
    return out;
  }
  return value;
}

/** 计算一条记录的 hash：对除 hash 外的全部字段做稳定序列化。 */
export function computeHash(prev: string, entry: Omit<AuditRecord, "hash"> & { hash?: string }): string {
  const { hash: _ignored, ...rest } = entry;
  return createHash("sha256").update(prev + canonicalize(rest)).digest("hex");
}

export class AuditLog {
  private queue: Promise<unknown> = Promise.resolve();
  private loaded: { seq: number; prev: string } | null = null;

  constructor(private readonly file: string) {}

  /** 串行追加一条记录，返回写入后的完整记录（含 seq/prev/hash）。 */
  append(input: AuditEntryInput): Promise<AuditRecord> {
    const task = this.queue.then(() => this.doAppend(input));
    this.queue = task.catch(() => undefined);
    return task;
  }

  private async doAppend(input: AuditEntryInput): Promise<AuditRecord> {
    const tail = await this.loadTail();
    const record: AuditRecord = {
      seq: tail.seq + 1,
      at: new Date().toISOString(),
      actor: input.actor,
      action: input.action,
      target: input.target,
      before: input.before,
      after: input.after,
      result: input.result,
      prev: tail.prev,
      hash: "",
    };
    record.hash = computeHash(record.prev, record);
    await mkdir(dirname(this.file), { recursive: true });
    await appendFile(this.file, JSON.stringify(record) + "\n", "utf8");
    this.loaded = { seq: record.seq, prev: record.hash };
    return record;
  }

  /** 读取（或复用缓存）尾部有效记录的 seq 与 hash；残缺尾行不回滚链。 */
  private async loadTail(): Promise<{ seq: number; prev: string }> {
    if (this.loaded) return this.loaded;
    const records = await this.readRecords();
    const last = records.filter((r): r is AuditRecord => r !== null).pop();
    this.loaded = last ? { seq: last.seq, prev: last.hash } : { seq: 0, prev: GENESIS };
    return this.loaded;
  }

  private async readRecords(): Promise<(AuditRecord | null)[]> {
    let raw: string;
    try {
      raw = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const lines = raw.split("\n");
    // 末尾换行会产生空串，忽略；其余空行与损坏行记为 null（保留位置以便定位）。
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
    return lines.map((line) => {
      if (!line.trim()) return null;
      try {
        return JSON.parse(line) as AuditRecord;
      } catch {
        return null;
      }
    });
  }

  /** 校验整条链，返回首个断裂位置。 */
  async verifyChain(): Promise<VerifyResult> {
    let raw: string;
    try {
      raw = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { ok: true, count: 0, headHash: GENESIS };
      }
      throw error;
    }

    const lines = raw.split("\n");
    const endsWithNewline = lines.length > 0 && lines[lines.length - 1] === "";
    if (endsWithNewline) lines.pop();
    // 完全空文件
    if (lines.length === 1 && lines[0] === "") return { ok: true, count: 0, headHash: GENESIS };

    let prev = GENESIS;
    let index = 0;
    for (const line of lines) {
      index += 1;
      let record: AuditRecord;
      try {
        record = JSON.parse(line) as AuditRecord;
      } catch {
        return {
          ok: false,
          count: index - 1,
          seq: index,
          reason: `第 ${index} 行不是合法 JSON（疑似残缺或损坏的行）`,
        };
      }
      if (record.seq !== index) {
        return {
          ok: false,
          count: index - 1,
          seq: index,
          reason: `第 ${index} 行 seq=${record.seq}，与位置不符（记录被删除或重排）`,
        };
      }
      if (record.prev !== prev) {
        return {
          ok: false,
          count: index - 1,
          seq: index,
          reason: `第 ${index} 行 prev 与上一条 hash 不一致（${record.prev} ≠ ${prev}）`,
        };
      }
      const expected = computeHash(record.prev, record);
      if (record.hash !== expected) {
        return {
          ok: false,
          count: index - 1,
          seq: index,
          reason: `第 ${index} 行 hash 校验失败（内容被篡改）`,
        };
      }
      prev = record.hash;
    }

    return { ok: true, count: lines.length, headHash: prev };
  }
}