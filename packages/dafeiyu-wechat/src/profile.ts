/**
 * 人物背景备忘（关系画像的导出产物，只读）。
 *
 * 面板把关系画像里的 `summary/note` 导出到 `data/memory/profiles/<encodeKey>.md`；
 * 聊天侧只读这份摘要作为长期记忆的一部分，**不读关系档位、不直接读面板的关系存储**。
 * 读不到就返回空串，绝不影响聊天。
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
/** 注入上限：画像只是背景，不该挤掉人设/近期对话。 */
export const PROFILE_MEMO_MAX = 1_200;

function resolveProfileDir(): string | null {
  const env = process.env.DAFEIYU_PROFILE_DIR;
  if (env && existsSync(env)) return env;
  for (const start of [__dirname, process.cwd()]) {
    let dir = start;
    for (let i = 0; i < 8; i++) {
      const candidate = join(dir, "data", "memory", "profiles");
      if (existsSync(candidate)) return candidate;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

export function resolveProfileMemo(key: string): string {
  if (!key) return "";
  const dir = resolveProfileDir();
  if (!dir) return "";
  try {
    const text = readFileSync(join(dir, `${encodeURIComponent(key)}.md`), "utf8").trim();
    return text.slice(0, PROFILE_MEMO_MAX);
  } catch {
    return "";
  }
}
