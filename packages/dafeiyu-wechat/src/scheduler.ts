/**
 * 定时任务投递桥（微信侧）：把 DSH schedule 存储里到点的任务发给主人。
 * 与 `packages/dafeiyu-qq/src/scheduler.ts` 同构，差异只有发送通道。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

interface ScheduleRecord {
  id?: string;
  title?: string;
  prompt?: string;
  scheduledAt?: string;
}

interface ScheduleEntry {
  record?: ScheduleRecord;
  status?: string;
}

interface ScheduleStore {
  tables?: { tasks?: Record<string, ScheduleEntry> };
}

export interface DueTask {
  id: string;
  title: string;
  prompt: string;
}

export class ScheduleDeliverer {
  private readonly sentFile: string;
  private sent: Set<string>;

  constructor(
    private readonly storePath: string,
    private readonly dataDir: string,
  ) {
    this.sentFile = join(dataDir, "schedule-sent.json");
    this.sent = this.loadSent();
  }

  private loadSent(): Set<string> {
    try {
      if (!existsSync(this.sentFile)) return new Set();
      const raw = JSON.parse(readFileSync(this.sentFile, "utf8")) as unknown;
      return new Set(Array.isArray(raw) ? (raw as string[]) : []);
    } catch {
      return new Set();
    }
  }

  private saveSent(): void {
    try {
      writeFileSync(this.sentFile, JSON.stringify([...this.sent], null, 2) + "\n", "utf8");
    } catch (err) {
      console.error("[dafeiyu-wechat] 定时投递：写 sent 文件失败：", err);
    }
  }

  /** 返回本次到点且尚未投递过的任务（并立即标记为已投递，避免重复）。 */
  dueTasks(now: number = Date.now()): DueTask[] {
    let store: ScheduleStore;
    try {
      if (!existsSync(this.storePath)) return [];
      store = JSON.parse(readFileSync(this.storePath, "utf8")) as ScheduleStore;
    } catch {
      return [];
    }

    const tasks = store.tables?.tasks ?? {};
    const due: DueTask[] = [];
    let changed = false;
    for (const [id, entry] of Object.entries(tasks)) {
      if (this.sent.has(id)) continue;
      const rec = entry?.record;
      if (!rec?.scheduledAt) continue;
      if (new Date(rec.scheduledAt).getTime() > now) continue;
      due.push({ id, title: rec.title ?? "", prompt: rec.prompt ?? "" });
      this.sent.add(id);
      changed = true;
    }
    if (changed) this.saveSent();
    return due;
  }

  get sentCount(): number {
    return this.sent.size;
  }
}
