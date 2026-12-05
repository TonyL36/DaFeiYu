/**
 * 定时任务投递桥：把 DSH schedule 存储里到点的任务，通过 QQ 控制口发给主人。
 *
 * 为什么需要它：headless Agent 是一跑就结束的进程，DSH 的 schedule 服务在它体内
 * 到点也没人投递（且 headless 不能创建会话，`target: new/new_once` 被拒）。
 * 本桥挂在常驻的 dafeiyu-qq 进程里，周期性读同一份 `storages/schedule.json`，
 * 到点的任务直接发给主人，补上「登记 → 到点投递」这最后一段。
 *
 * 幂等：用 `data/qq/schedule-sent.json` 记录已投递的任务 id，不重复发。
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
      console.error("[dafeiyu-qq] 定时投递：写 sent 文件失败：", err);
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
      // 不看 status：headless 里的 schedule 服务死后没人推进状态，这里以时间 + 本桥的已投递记录为准。
      if (new Date(rec.scheduledAt).getTime() > now) continue;
      due.push({ id, title: rec.title ?? "", prompt: rec.prompt ?? "" });
      this.sent.add(id);
      changed = true;
    }
    if (changed) this.saveSent();
    return due;
  }

  /** 供诊断：当前已投递过的任务数。 */
  get sentCount(): number {
    return this.sent.size;
  }
}
