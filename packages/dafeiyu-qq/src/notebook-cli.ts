/**
 * 小本本命令行 —— 给「人」用的小入口（宿主/主人/AI 都能跑）。
 * ============================================================================
 * 用法（在 packages/dafeiyu-qq 下）：
 *   npm run notebook -- list                 # 看未了结的事
 *   npm run notebook -- all                  # 连已了结的一起看
 *   npm run notebook -- add "周六陪看KPL决赛" --quote "周六上午陪我看决赛"
 *   npm run notebook -- done f2              # 给 f2 打勾
 *   npm run notebook -- text                 # 看注进上下文的那一段
 *   npm run notebook -- --key <QQ号3>:<主人QQ> list   # 指定会话
 *
 * 不指定 --key 时默认取「机器人号:主人QQ」（读 data/qq/bot-account.txt + config.json 的 ownerQQ）。
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NotebookStore } from "./notebook";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const memoryDir = resolve(repoRoot, "data", "memory", "qq");

function defaultKey(): string {
  let bot = "";
  try {
    bot = readFileSync(resolve(repoRoot, "data", "qq", "bot-account.txt"), "utf-8").trim();
  } catch {
    /* 没有就空着 */
  }
  let ownerId = 0;
  try {
    const cfg = JSON.parse(readFileSync(resolve(repoRoot, "data", "qq", "config.json"), "utf-8")) as {
      ownerQQ?: number;
    };
    ownerId = Number(cfg.ownerQQ) || 0;
  } catch {
    /* 没有就空着 */
  }
  return bot && ownerId ? `${bot}:${ownerId}` : "default";
}

const argv = process.argv.slice(2);
let key = "";
const rest: string[] = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--key" || a === "-k") {
    key = String(argv[++i] ?? "");
  } else {
    rest.push(a);
  }
}
if (!key) key = defaultKey();

// 只读写，不抽（CLI 里不花模型钱）
const book = new NotebookStore({ dir: memoryDir });
const [cmd = "list", ...args] = rest;

switch (cmd) {
  case "list": {
    const open = book.open(key);
    if (!open.length) {
      console.log(`（${key} 没有未了结的事）`);
      break;
    }
    for (const it of open) {
      console.log(`${it.id}  ${it.date}  ${it.text}${it.quote ? `  ｜原话「${it.quote}」` : ""}${it.by ? `  ｜来自「${it.by}」` : ""}`);
    }
    break;
  }
  case "all": {
    const items = book.items(key);
    if (!items.length) {
      console.log(`（${key} 的小本本是空的）`);
      break;
    }
    for (const it of items) {
      const mark = it.status === "done" ? "[x]" : "[ ]";
      console.log(`${mark} ${it.id}  ${it.date}  ${it.text}${it.quote ? `  ｜原话「${it.quote}」` : ""}${it.by ? `  ｜来自「${it.by}」` : ""}`);
    }
    break;
  }
  case "add": {
    const text = args[0] ?? "";
    let quote = "";
    let date = "";
    let by = "";
    const qi = args.indexOf("--quote");
    if (qi >= 0) quote = args[qi + 1] ?? "";
    const di = args.indexOf("--date");
    if (di >= 0) date = args[di + 1] ?? "";
    const bi = args.indexOf("--by");
    if (bi >= 0) by = args[bi + 1] ?? "";
    if (!text) {
      console.error("用法：npm run notebook -- add \"一句话的事\" [--quote \"原话\"] [--by \"谁说的\"] [--date 2026-12-02]");
      process.exit(1);
    }
    const item = book.append(key, { text, quote, by, date: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined });
    if (!item) {
      console.log("（判重：这件事已经在册上了，没重复记）");
      break;
    }
    console.log(`已记下 ${item.id}：${item.text}${item.by ? ` ｜来自「${item.by}」` : ""}`);
    break;
  }
  case "done": {
    const id = args[0] ?? "";
    if (!id) {
      console.error("用法：npm run notebook -- done f2");
      process.exit(1);
    }
    console.log(book.complete(key, id) ? `已打勾：${id}` : `没找到没打勾过的 ${id}`);
    break;
  }
  case "rm": {
    const id = args[0] ?? "";
    if (!id) {
      console.error("用法：npm run notebook -- rm f2");
      process.exit(1);
    }
    console.log(book.remove(key, id) ? `已删：${id}` : `没找到 ${id}`);
    break;
  }
  case "text": {
    const text = book.text(key);
    console.log(text || "（空）");
    break;
  }
  case "path": {
    console.log(resolve(memoryDir, `${encodeURIComponent(key)}.notebook.md`));
    break;
  }
  default:
    console.error("用法：npm run notebook -- list | all | add | done | rm | text | path [--key <会话键>]");
    if (!existsSync(memoryDir)) console.error(`（记忆目录不存在：${memoryDir}）`);
    process.exit(1);
}