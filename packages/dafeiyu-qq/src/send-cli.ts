/**
 * QQ 主动发消息 / 漏回补发 CLI（给主人在 DSH 里说「回一下」时直接调）。
 *
 *   npm run send -- --to <QQ号> --text "……"
 *   npm run send -- --to <QQ号>,<QQ号2> --text "……" --note "手动补发"
 *   npm run send -- --to <QQ号> --text "……" --question "（漏掉的问题原文）" --at "2026-12-02T14:51:00+08:00"
 *   npm run send -- --missed            # 只读：列疑似漏回
 *   npm run send -- --answer-missed 2   # 限量补答最多 2 条
 *
 * 只走本机控制口（127.0.0.1:8081，需 X-Control-Token），不直连 NapCat——
 * 「能不能发给这个人」只有一个判定点。
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

interface Args {
  to: number[];
  text: string;
  question?: string;
  at?: string;
  key?: string;
  note?: string;
  missed: boolean;
  answerMissed?: number;
  json: boolean;
}

function parseArgs(argv: string[]): Args {
  const out: Args = { to: [], text: "", missed: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${arg} 缺少参数`);
      return v;
    };
    switch (arg) {
      case "--to":
        out.to = next().split(/[,，\s]+/).map(Number).filter((n) => Number.isInteger(n) && n > 0);
        break;
      case "--text":
        out.text = next();
        break;
      case "--text-file":
        out.text = readFileSync(next(), "utf-8");
        break;
      case "--stdin":
        out.text = readFileSync(0, "utf-8");
        break;
      case "--question":
        out.question = next();
        break;
      case "--at":
        out.at = next();
        break;
      case "--key":
        out.key = next();
        break;
      case "--note":
        out.note = next();
        break;
      case "--missed":
        out.missed = true;
        break;
      case "--answer-missed":
        out.answerMissed = Number(next());
        break;
      case "--json":
        out.json = true;
        break;
      case "-h":
      case "--help":
        console.log(
          [
            "用法：npm run send -- --to <QQ号[,QQ号]> --text <正文> [--question <漏掉的问题>] [--at <ISO时间>] [--note <备注>]",
            "      npm run send -- --missed [--json]",
            "      npm run send -- --answer-missed <1-5>",
            "可选：--key <幂等键>  --text-file <文件>  --stdin",
          ].join("\n"),
        );
        process.exit(0);
        break;
      default:
        throw new Error(`不认识的参数：${arg}`);
    }
  }
  return out;
}

function controlToken(): string {
  const fromEnv = String(process.env.DAFEIYU_QQ_CONTROL_TOKEN ?? "").trim();
  if (fromEnv) return fromEnv;
  const file = resolve(repoRoot, "data", "qq", "control-token.txt");
  if (!existsSync(file)) throw new Error(`找不到控制口令：${file}（设置 DAFEIYU_QQ_CONTROL_TOKEN 或确认进程已启动）`);
  return readFileSync(file, "utf-8").trim();
}

async function call(path: string, init?: RequestInit): Promise<{ status: number; body: any }> {
  const port = Number(process.env.DAFEIYU_QQ_CONTROL_PORT ?? 8081);
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "X-Control-Token": controlToken(),
      ...(init?.headers ?? {}),
    },
  });
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (args.missed) {
    const { status, body } = await call("/internal/missed?hours=12");
    if (args.json) {
      console.log(JSON.stringify(body, null, 2));
    } else if (status !== 200 || !body?.items?.length) {
      console.log(status === 200 ? "最近 12 小时没有疑似漏回。" : `查询失败：${body?.error ?? status}`);
    } else {
      console.log(`最近 12 小时疑似漏回 ${body.items.length} 条：`);
      for (const item of body.items) {
        console.log(`- ${new Date(item.at).toLocaleString()}  ${item.uid}：${item.text.slice(0, 60)}`);
      }
    }
    process.exit(status === 200 ? 0 : 1);
  }

  if (args.answerMissed !== undefined) {
    const { status, body } = await call("/internal/answer-missed", {
      method: "POST",
      body: JSON.stringify({ limit: args.answerMissed }),
    });
    if (args.json) console.log(JSON.stringify(body, null, 2));
    else if (status === 200) console.log(`补答 ${body.answered} 条${body.skipped ? `，跳过 ${body.skipped} 条` : ""}。`);
    else console.log(`补答失败：${body?.error ?? status}`);
    process.exit(status === 200 ? 0 : 1);
  }

  if (args.to.length === 0) throw new Error("缺少 --to（收件人 QQ 号）");
  if (!args.text.trim()) throw new Error("缺少正文（--text / --text-file / --stdin）");

  const payload: Record<string, unknown> = { to: args.to, text: args.text };
  if (args.key) payload.idempotencyKey = args.key;
  if (args.note) payload.note = args.note;
  if (args.question) payload.recordQuestion = { text: args.question, ...(args.at ? { at: args.at } : {}) };

  const { status, body } = await call("/internal/send", { method: "POST", body: JSON.stringify(payload) });
  if (args.json) {
    console.log(JSON.stringify(body, null, 2));
  } else if (status === 200 && body?.ok) {
    const ok = (body.results ?? []).filter((r: any) => r.status === "accepted").map((r: any) => r.to);
    console.log(`已交给连接发送：${ok.join(" / ")}${body.deduped ? "（幂等命中，未重复发送）" : ""}`);
  } else {
    console.log(`发送失败：${body?.error ?? status}`);
  }
  process.exit(status === 200 && body?.ok ? 0 : 1);
}

main().catch((err: Error) => {
  console.error(`[send] ${err.message}`);
  process.exit(1);
});
