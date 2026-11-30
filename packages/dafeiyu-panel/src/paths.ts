/**
 * 只读观测用到的本地路径（全部由仓库根派生，不接受外部传入的绝对路径）。
 */
import { resolve } from "node:path";
import type { PanelConfig } from "./config.js";

export interface ReadOnlyPaths {
  /** QQ / B 站聊天与投递归档根目录 */
  archiveDir: string;
  /** NapCat shell 日志目录 */
  logDir: string;
  /** QQ 记忆目录：逐字 `*.jsonl` + L1 `*.segments.jsonl` + L2 `*.summary.md` */
  memoryDir: string;
}

export function readOnlyPaths(config: PanelConfig): ReadOnlyPaths {
  return {
    archiveDir: process.env.DAFEIYU_ARCHIVE_DIR
      ? resolve(process.env.DAFEIYU_ARCHIVE_DIR)
      : resolve(config.repoRoot, "data", "archive"),
    logDir: process.env.DAFEIYU_QQ_LOG_DIR
      ? resolve(process.env.DAFEIYU_QQ_LOG_DIR)
      : resolve(config.repoRoot, "napcat-shell", "logs"),
    memoryDir: process.env.DAFEIYU_QQ_MEMORY_DIR
      ? resolve(process.env.DAFEIYU_QQ_MEMORY_DIR)
      : resolve(config.repoRoot, "data", "memory", "qq"),
  };
}