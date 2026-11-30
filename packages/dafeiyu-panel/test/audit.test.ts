import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditLog, GENESIS } from "../src/store/audit.js";

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dfy-audit-"));
  file = join(dir, "audit.jsonl");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("链式哈希审计", () => {
  it("空文件链校验通过", async () => {
    const audit = new AuditLog(file);
    await expect(audit.verifyChain()).resolves.toEqual({ ok: true, count: 0, headHash: GENESIS });
  });

  it("追加记录形成 GENESIS → 逐条链接", async () => {
    const audit = new AuditLog(file);
    const first = await audit.append({ actor: "owner", action: "style.update", target: "global", result: "ok" });
    const second = await audit.append({ actor: "owner", action: "style.update", target: "user:1", result: "ok" });

    expect(first.seq).toBe(1);
    expect(first.prev).toBe(GENESIS);
    expect(second.seq).toBe(2);
    expect(second.prev).toBe(first.hash);

    const verify = await audit.verifyChain();
    expect(verify.ok).toBe(true);
    if (verify.ok) {
      expect(verify.count).toBe(2);
      expect(verify.headHash).toBe(second.hash);
    }
  });

  it("手工改任一行 → verify 报出断裂位置", async () => {
    const audit = new AuditLog(file);
    await audit.append({ actor: "owner", action: "a", target: "t1", result: "ok" });
    await audit.append({ actor: "owner", action: "b", target: "t2", result: "ok" });
    await audit.append({ actor: "owner", action: "c", target: "t3", result: "ok" });

    const raw = await readFile(file, "utf8");
    const lines = raw.trimEnd().split("\n");
    const tampered = JSON.parse(lines[1]) as Record<string, unknown>;
    tampered.target = "t2-被改过";
    lines[1] = JSON.stringify(tampered);
    await writeFile(file, lines.join("\n") + "\n", "utf8");

    const verify = await audit.verifyChain();
    expect(verify.ok).toBe(false);
    if (!verify.ok) {
      expect(verify.seq).toBe(2);
      expect(verify.reason).toMatch(/hash/);
    }
  });

  it("删掉中间一行 → verify 报 seq 错位", async () => {
    const audit = new AuditLog(file);
    await audit.append({ actor: "owner", action: "a", target: "t1", result: "ok" });
    await audit.append({ actor: "owner", action: "b", target: "t2", result: "ok" });
    await audit.append({ actor: "owner", action: "c", target: "t3", result: "ok" });

    const lines = (await readFile(file, "utf8")).trimEnd().split("\n");
    await writeFile(file, [lines[0], lines[2]].join("\n") + "\n", "utf8");

    const verify = await audit.verifyChain();
    expect(verify.ok).toBe(false);
    if (!verify.ok) expect(verify.seq).toBe(2);
  });

  it("崩溃残留半行 → 报告断裂但保留原数据", async () => {
    const audit = new AuditLog(file);
    await audit.append({ actor: "owner", action: "a", target: "t1", result: "ok" });
    await writeFile(file, (await readFile(file, "utf8")) + '{"seq":2,"at":"', "utf8");

    const verify = await audit.verifyChain();
    expect(verify.ok).toBe(false);
    if (!verify.ok) {
      expect(verify.seq).toBe(2);
      expect(verify.reason).toMatch(/JSON/);
    }

    // 不重置：已有数据仍在
    const raw = await readFile(file, "utf8");
    expect(raw).toContain('"target":"t1"');
  });

  it("并发追加不会打乱 seq", async () => {
    const audit = new AuditLog(file);
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        audit.append({ actor: "owner", action: "burst", target: `t${i}`, result: "ok" }),
      ),
    );
    const verify = await audit.verifyChain();
    expect(verify).toMatchObject({ ok: true, count: 10 });
  });
});