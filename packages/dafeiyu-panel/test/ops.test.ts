import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PanelConfig } from "../src/config.js";
import { HttpError } from "../src/errors.js";
import {
  PORT_POLL_INTERVAL_MS,
  WECHAT_WATCHDOG_TASK,
  opsRoutes,
  parseRepetitionMinutes,
  type ExecResult,
  type OpsDepsOverrides,
} from "../src/routes/ops.js";
import type { Handler } from "../src/routes/upstream.js";
import { createPanel } from "../src/server.js";
import { AuditLog, type AuditRecord } from "../src/store/audit.js";

const PANEL_TOKEN = "ops-panel-token";
const PANEL_PORT = 8790;

let dir: string;
let audit: AuditLog;
let config: PanelConfig;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dfy-ops-"));
  audit = new AuditLog(join(dir, "audit.jsonl"));
  config = {
    host: "127.0.0.1",
    port: PANEL_PORT,
    token: PANEL_TOKEN,
    repoRoot: dir,
    dataDir: dir,
    settingsFile: join(dir, "settings.json"),
    profilesFile: join(dir, "profiles.json"),
    auditFile: join(dir, "audit.jsonl"),
    webDir: join(dir, "web"),
  };
});

afterEach(async () => {
  delete process.env.DAFEIYU_QQ_CONTROL_TOKEN;
  await rm(dir, { recursive: true, force: true });
});

/* ---------- HTTP 测试脚手架 ---------- */

interface RawResponse {
  status: number;
  body: string;
}

interface Served {
  port: number;
  close: () => Promise<void>;
}

function serve(handler: Handler): Promise<Served> {
  const server = http.createServer((req, res) => {
    handler(req, res).catch((error: unknown) => {
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof Error ? error.message : String(error);
      if (res.headersSent) {
        res.end();
        return;
      }
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: message }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: (server.address() as AddressInfo).port,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

function request(
  port: number,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        headers: {
          Host: `127.0.0.1:${port}`,
          "Content-Type": "application/json",
          ...headers,
          ...(payload ? { "Content-Length": Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

async function records(): Promise<AuditRecord[]> {
  const raw = await readFile(join(dir, "audit.jsonl"), "utf8").catch(() => "");
  return raw
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as AuditRecord);
}

const okExec = (): ExecResult => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false });

interface StatusBody {
  ok: boolean;
  at: string;
  ports: { name: string; port: number; listening: boolean }[];
  processes: { qq: number | null; napcatBoot: number | null };
  qq: {
    adapterOnline: boolean;
    napcatWebui: boolean;
    version: string | null;
    integrity: string;
    hotUpdateReady: string;
    configured: boolean;
  };
  warnings: string[];
}

/** 全好的假系统：8082 之外都监听、QQ 进程 4 个、版本/完整性/令牌都读得到。 */
function healthyOverrides(note?: string[]): OpsDepsOverrides {
  return {
    probePort: async (port) => port !== 8082,
    processCount: async (image) => (image === "QQ.exe" ? 4 : 1),
    qqVersion: async () => "9.9.35.52892",
    directoryIntegrity: async () => "Medium",
    readHotUpdateReady: async () => "",
    controlToken: async () => "control-token",
    adapterHealth: async (token) => {
      note?.push(`health:${token}`);
      return true;
    },
  };
}

/* ---------- GET /api/ops/status ---------- */

describe("通道自检：GET /api/ops/status", () => {
  it("聚合 8 个端口、进程数、QQ 版本与完整性；全好时 warnings 为空", async () => {
    const calls: string[] = [];
    const routes = opsRoutes(config, audit, healthyOverrides(calls));
    const { port, close } = await serve(routes.status);
    try {
      const res = await request(port, "GET", "/api/ops/status");
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body) as StatusBody;

      expect(body.ok).toBe(true);
      expect(typeof body.at).toBe("string");
      expect(body.ports.map((item) => item.name)).toEqual([
        "router",
        "qq-adapter",
        "qq-control",
        "napcat-webui",
        "panel",
        "dsh",
        "wechat-sidecar",
        "wechat-adapter",
      ]);
      expect(body.ports).toHaveLength(8);
      const byName = new Map(body.ports.map((item) => [item.name, item]));
      expect(byName.get("router")).toEqual({ name: "router", port: 8787, listening: true });
      expect(byName.get("qq-adapter")).toEqual({ name: "qq-adapter", port: 8080, listening: true });
      expect(byName.get("qq-control")).toEqual({ name: "qq-control", port: 8081, listening: true });
      expect(byName.get("napcat-webui")).toEqual({ name: "napcat-webui", port: 6099, listening: true });
      expect(byName.get("panel")).toEqual({ name: "panel", port: PANEL_PORT, listening: true });
      expect(byName.get("dsh")).toEqual({ name: "dsh", port: 3080, listening: true });
      expect(byName.get("wechat-sidecar")).toEqual({ name: "wechat-sidecar", port: 8082, listening: false });
      expect(byName.get("wechat-adapter")).toEqual({ name: "wechat-adapter", port: 8083, listening: true });

      expect(body.processes).toEqual({ qq: 4, napcatBoot: 1 });
      expect(body.qq).toEqual({
        adapterOnline: true,
        napcatWebui: true,
        version: "9.9.35.52892",
        integrity: "Medium",
        hotUpdateReady: "",
        configured: true,
      });
      expect(body.warnings).toEqual([]);
      expect(calls).toEqual(["health:control-token"]);
    } finally {
      await close();
    }
  });

  it("按规则给出人话 warnings：NapCat 没起、适配器在线但 QQ 没连上、完整性 Low、热更新待应用", async () => {
    const routes = opsRoutes(config, audit, {
      probePort: async (port) => port === 8081 || port === PANEL_PORT,
      processCount: async () => null,
      qqVersion: async () => null,
      directoryIntegrity: async () => "Low",
      readHotUpdateReady: async () => "9.9.38-55173",
      controlToken: async () => "control-token",
      adapterHealth: async () => false,
    });
    const { port, close } = await serve(routes.status);
    try {
      const res = await request(port, "GET", "/api/ops/status");
      const body = JSON.parse(res.body) as StatusBody;

      expect(body.ok).toBe(true);
      expect(body.qq.adapterOnline).toBe(false);
      expect(body.qq.napcatWebui).toBe(false);
      expect(body.qq.version).toBeNull();
      expect(body.qq.integrity).toBe("Low");
      expect(body.qq.hotUpdateReady).toBe("9.9.38-55173");

      expect(body.warnings).toContain("NapCat 未运行，可一键重启");
      expect(body.warnings).toContain("适配器在线但 NapCat 未连上");
      expect(body.warnings).toContain("目录完整性被降级，点修复（需管理员）");
      expect(body.warnings.some((text) => text.includes("9.9.38-55173") && text.includes("待应用的热更新"))).toBe(true);
      // 8081 在听，所以不该再提示「适配器未就绪」。
      expect(body.warnings.some((text) => text.includes("QQ 适配器未就绪"))).toBe(false);
      // 未知版本 / 进程数按如实值回，不伪造。
      expect(body.processes).toEqual({ qq: null, napcatBoot: null });
    } finally {
      await close();
    }
  });

  it("控制口令牌完全缺失时 configured:false，且不访问健康接口", async () => {
    let healthCalls = 0;
    const routes = opsRoutes(config, audit, {
      probePort: async () => true,
      processCount: async () => 1,
      qqVersion: async () => "9.9.35.52892",
      directoryIntegrity: async () => "Medium",
      readHotUpdateReady: async () => "",
      controlToken: async () => null,
      adapterHealth: async () => {
        healthCalls += 1;
        return true;
      },
    });
    const { port, close } = await serve(routes.status);
    try {
      const body = JSON.parse((await request(port, "GET", "/api/ops/status")).body) as StatusBody;
      expect(body.qq.configured).toBe(false);
      expect(body.qq.adapterOnline).toBe(false);
      expect(body.warnings).toContain("面板未配置 QQ 控制口令牌，无法判断适配器在线");
      expect(body.warnings.some((text) => text.includes("适配器在线但 NapCat 未连上"))).toBe(false);
    } finally {
      await close();
    }
    expect(healthCalls).toBe(0);
  });
});

/* ---------- POST /api/ops/restart-qq-adapter ---------- */

describe("一键重启 QQ 适配器", () => {
  it("先杀旧进程再起 npm start，8081 起来后回健康与日志尾行，并落审计", async () => {
    const execCalls: { file: string; args: string[] }[] = [];
    const spawnCalls: { file: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }[] = [];
    let clock = 0;
    let probes = 0;

    const routes = opsRoutes(config, audit, {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      probePort: async () => {
        probes += 1;
        return probes >= 3;
      },
      controlToken: async () => "control-token",
      adapterHealth: async () => true,
      readAdapterLogTail: async (lines) => {
        expect(lines).toBe(5);
        return ["[dafeiyu-qq] 已启动"];
      },
      execFileText: async (file, args) => {
        execCalls.push({ file, args });
        return okExec();
      },
      spawnDetached: (file, args, options) => {
        spawnCalls.push({ file, args, cwd: options.cwd, env: options.env });
      },
    });

    const { port, close } = await serve(routes.restartQqAdapter);
    try {
      const res = await request(port, "POST", "/api/ops/restart-qq-adapter");
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body) as {
        ok: boolean;
        waitedMs: number;
        health: { online: boolean } | null;
        logTail: string[];
        error?: string;
      };
      expect(body.ok).toBe(true);
      expect(body.error).toBeUndefined();
      expect(body.waitedMs).toBe(1_000);
      expect(body.health).toEqual({ online: true });
      expect(body.logTail).toEqual(["[dafeiyu-qq] 已启动"]);
    } finally {
      await close();
    }

    // 杀进程：固定 powershell 命令，同时匹配 dafeiyu-qq 与 src/cli.ts。
    expect(execCalls).toHaveLength(1);
    expect(execCalls[0].file).toBe("powershell.exe");
    const killScript = execCalls[0].args.join(" ");
    expect(killScript).toContain("Get-CimInstance Win32_Process");
    expect(killScript).toContain("dafeiyu-qq");
    expect(killScript).toContain("src/cli.ts");

    // 起进程：cmd /c npm start，cwd 与两个环境变量都对，日志重定向到临时仓库的 logs/。
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0].file).toBe("cmd.exe");
    expect(spawnCalls[0].args).toEqual([
      "/c",
      `npm start 1> "${join(dir, "logs", "qq.out.log")}" 2> "${join(dir, "logs", "qq.err.log")}"`,
    ]);
    expect(spawnCalls[0].cwd).toBe(join(dir, "packages", "dafeiyu-qq"));
    expect(spawnCalls[0].env.DSH_HOME).toBe(join(dir, ".dsh"));
    expect(spawnCalls[0].env.DAFEIYU_QQ_CONTROL_TOKEN).toBe("control-token");

    const list = await records();
    expect(list).toHaveLength(1);
    expect(list[0].action).toBe("ops.restart-qq-adapter");
    expect(list[0].result).toContain("ok");
    expect(list[0].result).toContain("waitedMs=1000");
  });

  it("60 秒内 8081 没起来：ok:false + 日志提示，同样落审计", async () => {
    let clock = 0;
    const routes = opsRoutes(config, audit, {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      probePort: async () => false,
      controlToken: async () => "control-token",
      adapterHealth: async () => false,
      readAdapterLogTail: async () => [],
      execFileText: async () => okExec(),
      spawnDetached: () => undefined,
    });

    const { port, close } = await serve(routes.restartQqAdapter);
    try {
      const res = await request(port, "POST", "/api/ops/restart-qq-adapter");
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body) as {
        ok: boolean;
        waitedMs: number;
        health: { online: boolean } | null;
        logTail: string[];
        error?: string;
      };
      expect(body.ok).toBe(false);
      expect(body.waitedMs).toBe(60_000);
      expect(body.health).toEqual({ online: false });
      expect(body.logTail).toEqual([]);
      expect(body.error).toContain("60 秒");
      expect(body.error).toContain("qq.out.log");
    } finally {
      await close();
    }

    // 假 sleep 每轮推进 500ms，60 秒正好 120 轮。
    expect(clock).toBe(60_000);
    const list = await records();
    expect(list).toHaveLength(1);
    expect(list[0].action).toBe("ops.restart-qq-adapter");
    expect(list[0].result).toContain("timeout");
  });
});

/* ---------- POST /api/ops/fix-hotupdate ---------- */

describe("清除待应用热更新", () => {
  it("原子读改写：readyVersion / readyType 清空、unzipRetryCount 归零，其它字段保留", async () => {
    const hotFile = join(dir, "versions", "config.json");
    await mkdir(join(dir, "versions"), { recursive: true });
    await writeFile(
      hotFile,
      JSON.stringify(
        {
          baseVersion: "9.9.35-52892",
          curVersion: "9.9.35-52892",
          readyVersion: "9.9.38-55173",
          readyType: "full",
          unzipRetryCount: 2,
          buildId: "52892",
        },
        null,
        2,
      ),
      "utf8",
    );

    const routes = opsRoutes(config, audit, { paths: { hotUpdateFile: hotFile } });
    const { port, close } = await serve(routes.fixHotupdate);
    try {
      const res = await request(port, "POST", "/api/ops/fix-hotupdate");
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body) as {
        ok: boolean;
        before: { readyVersion: string; readyType: string; unzipRetryCount: number };
        after: { readyVersion: string; readyType: string; unzipRetryCount: number };
        error?: string;
      };
      expect(body.ok).toBe(true);
      expect(body.error).toBeUndefined();
      expect(body.before).toEqual({ readyVersion: "9.9.38-55173", readyType: "full", unzipRetryCount: 2 });
      expect(body.after).toEqual({ readyVersion: "", readyType: "", unzipRetryCount: 0 });
    } finally {
      await close();
    }

    const written = JSON.parse(await readFile(hotFile, "utf8")) as Record<string, unknown>;
    expect(written.readyVersion).toBe("");
    expect(written.readyType).toBe("");
    expect(written.unzipRetryCount).toBe(0);
    expect(written.baseVersion).toBe("9.9.35-52892");
    expect(written.buildId).toBe("52892");
    // 临时文件不残留。
    await expect(readFile(`${hotFile}.panel-tmp`, "utf8")).rejects.toThrow();

    const list = await records();
    expect(list).toHaveLength(1);
    expect(list[0].action).toBe("ops.fix-hotupdate");
    expect(list[0].before).toEqual({ readyVersion: "9.9.38-55173", readyType: "full", unzipRetryCount: 2 });
    expect(list[0].after).toEqual({ readyVersion: "", readyType: "", unzipRetryCount: 0 });
  });

  it("配置文件不存在：ok:false + 人话错误，不改任何文件", async () => {
    const routes = opsRoutes(config, audit, {
      paths: { hotUpdateFile: join(dir, "versions", "missing.json") },
    });
    const { port, close } = await serve(routes.fixHotupdate);
    try {
      const res = await request(port, "POST", "/api/ops/fix-hotupdate");
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body) as { ok: boolean; error?: string };
      expect(body.ok).toBe(false);
      expect(body.error).toContain("热更新配置文件不存在");
    } finally {
      await close();
    }
    expect((await records())[0].result).toBe("unreadable");
  });
});

/* ---------- POST /api/ops/fix-integrity ---------- */

describe("修复目录完整性", () => {
  it("依次执行两条固定 icacls；无管理员权限时 ok:false 并提示用管理员重试", async () => {
    const execCalls: { file: string; args: string[] }[] = [];
    const routes = opsRoutes(config, audit, {
      execFileText: async (file, args) => {
        execCalls.push({ file, args });
        return { exitCode: 5, stdout: "", stderr: "拒绝访问。", timedOut: false };
      },
    });

    const { port, close } = await serve(routes.fixIntegrity);
    try {
      const res = await request(port, "POST", "/api/ops/fix-integrity");
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body) as {
        ok: boolean;
        results: { name: string; target: string; exitCode: number; output: string }[];
        error?: string;
      };
      expect(body.ok).toBe(false);
      expect(body.error).toContain("管理员权限");
      expect(body.results).toHaveLength(2);
      expect(body.results.map((row) => row.name)).toEqual(["根目录", "napcat-shell"]);
      expect(body.results.map((row) => row.exitCode)).toEqual([5, 5]);
      expect(body.results[0].output).toContain("拒绝访问");
    } finally {
      await close();
    }

    // 命令固定：根目录不带 /T，napcat-shell 带 /T；不接受任何外部输入。
    expect(execCalls.map((call) => call.file)).toEqual(["icacls", "icacls"]);
    expect(execCalls[0].args).toEqual([dir, "/setintegritylevel", "(OI)(CI)M"]);
    expect(execCalls[1].args).toEqual([join(dir, "napcat-shell"), "/setintegritylevel", "(OI)(CI)M", "/T"]);

    const list = await records();
    expect(list).toHaveLength(1);
    expect(list[0].action).toBe("ops.fix-integrity");
    expect(list[0].result).toContain("failed");
  });

  it("两条都成功时 ok:true", async () => {
    const routes = opsRoutes(config, audit, {
      execFileText: async () => ({ exitCode: 0, stdout: "Successfully processed 1 files;", stderr: "", timedOut: false }),
    });
    const { port, close } = await serve(routes.fixIntegrity);
    try {
      const body = JSON.parse((await request(port, "POST", "/api/ops/fix-integrity")).body) as {
        ok: boolean;
        results: { exitCode: number }[];
      };
      expect(body.ok).toBe(true);
      expect(body.results.map((row) => row.exitCode)).toEqual([0, 0]);
    } finally {
      await close();
    }
    expect((await records())[0].result).toBe("ok");
  });
});

/* ---------- POST /api/ops/restart-napcat ---------- */

describe("一键重启 NapCat", () => {
  it("读不到 bot 账号 → 400，不 taskkill、不起进程", async () => {
    let spawned = 0;
    let killed = 0;
    const routes = opsRoutes(config, audit, {
      execFileText: async () => {
        killed += 1;
        return okExec();
      },
      spawnDetached: () => {
        spawned += 1;
      },
    });
    const { port, close } = await serve(routes.restartNapcat);
    try {
      const res = await request(port, "POST", "/api/ops/restart-napcat");
      expect(res.status).toBe(400);
      expect(JSON.parse(res.body).error).toContain("bot-account.txt");
    } finally {
      await close();
    }
    expect(killed).toBe(0);
    expect(spawned).toBe(0);
    expect(await records()).toHaveLength(0);
  });

  it("先 taskkill 再后台起 launcher，6099 起来后回 webui/QQ 进程数", async () => {
    const dataQq = join(dir, "data", "qq");
    await mkdir(dataQq, { recursive: true });
    await writeFile(join(dataQq, "bot-account.txt"), "1000000000\n", "utf8");

    const execCalls: { file: string; args: string[] }[] = [];
    const spawnCalls: { file: string; args: string[]; cwd: string }[] = [];
    const routes = opsRoutes(config, audit, {
      now: () => 0,
      sleep: async () => undefined,
      probePort: async () => true,
      processCount: async (image) => (image === "QQ.exe" ? 3 : 1),
      execFileText: async (file, args) => {
        execCalls.push({ file, args });
        return okExec();
      },
      spawnDetached: (file, args, options) => {
        spawnCalls.push({ file, args, cwd: options.cwd });
      },
    });

    const { port, close } = await serve(routes.restartNapcat);
    try {
      const res = await request(port, "POST", "/api/ops/restart-napcat");
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body) as {
        ok: boolean;
        waitedMs: number;
        qqProcs: number | null;
        webui: boolean;
        note: string;
        error?: string;
      };
      expect(body.ok).toBe(true);
      expect(body.webui).toBe(true);
      expect(body.waitedMs).toBe(0);
      expect(body.qqProcs).toBe(3);
      expect(body.note).toContain("扫码");
      expect(body.error).toBeUndefined();
    } finally {
      await close();
    }

    expect(execCalls).toEqual([
      { file: "taskkill", args: ["/F", "/IM", "QQ.exe", "/IM", "NapCatWinBootMain.exe"] },
    ]);
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0].file).toBe("cmd.exe");
    expect(spawnCalls[0].args).toEqual(["/c", "echo.| launcher-user.bat -q 1000000000"]);
    expect(spawnCalls[0].cwd).toBe(join(dir, "napcat-shell"));

    const list = await records();
    expect(list).toHaveLength(1);
    expect(list[0].action).toBe("ops.restart-napcat");
    expect(list[0].result).toContain("ok");
  });
});

/* ---------- 面板五道闸：POST 全要 sudo 票 ---------- */

describe("通道运维路由接入面板：读只读、写要 sudo", () => {
  it("GET /api/ops/status 免 sudo 但需登录；四个 POST 没票一律 403", async () => {
    const panel = createPanel({
      config,
      audit,
      opsDeps: {
        ...healthyOverrides(),
        execFileText: async () => okExec(),
        spawnDetached: () => undefined,
      },
    });
    await new Promise<void>((resolve) => panel.server.listen(0, "127.0.0.1", resolve));
    const port = (panel.server.address() as AddressInfo).port;
    const auth = { "X-Panel-Token": PANEL_TOKEN };
    try {
      // 没有面板凭据 → 401
      expect((await request(port, "GET", "/api/ops/status")).status).toBe(401);

      // 只读自检不过 sudo 闸
      const status = await request(port, "GET", "/api/ops/status", undefined, auth);
      expect(status.status).toBe(200);
      expect((JSON.parse(status.body) as StatusBody).ok).toBe(true);

      // 四个写动作都挂第五道闸：没有 sudo 票 → 403，且根本不执行动作。
      for (const path of [
        "/api/ops/restart-qq-adapter",
        "/api/ops/restart-napcat",
        "/api/ops/fix-hotupdate",
        "/api/ops/fix-integrity",
        "/api/ops/wechat-watchdog",
      ]) {
        const res = await request(port, "POST", path, undefined, auth);
        expect(res.status).toBe(403);
        expect(JSON.parse(res.body).error).toContain("二次密码");
      }
    } finally {
      await new Promise<void>((resolve) => panel.server.close(() => resolve()));
    }
  });
});

/* ---------- 微信看护开关（可选计划任务） ---------- */

describe("微信看护开关：/api/ops/wechat-watchdog", () => {
  const scriptDir = () => join(dir, "deploy", "windows");
  const scriptPath = () => join(scriptDir(), "wechat-watchdog.ps1");

  async function ensureScript(): Promise<void> {
    await mkdir(scriptDir(), { recursive: true });
    await writeFile(scriptPath(), "# test stub\n", "utf8");
  }

  function routeWith(exec?: OpsDepsOverrides["execFileText"]) {
    return opsRoutes(config, audit, {
      execFileText: exec ?? (async () => ({ exitCode: 0, stdout: '{"installed":false}', stderr: "", timedOut: false })),
    });
  }

  it("GET：没装时 installed=false、paused=false、task 名固定", async () => {
    const { port, close } = await serve(routeWith().wechatWatchdog);
    try {
      const res = await request(port, "GET", "/api/ops/wechat-watchdog");
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body) as { installed: boolean; paused: boolean; task: string };
      expect(body.installed).toBe(false);
      expect(body.paused).toBe(false);
      expect(body.task).toBe(WECHAT_WATCHDOG_TASK);
    } finally {
      await close();
    }
  });

  it("GET：已装时解析 state / intervalMinutes / nextRun", async () => {
    const stdout = JSON.stringify({
      installed: true,
      state: "Ready",
      lastRun: "2026-12-10 16:00:00",
      lastResult: 0,
      nextRun: "2026-12-10 16:05:00",
      interval: "PT5M",
    });
    const routes = routeWith(async () => ({ exitCode: 0, stdout, stderr: "", timedOut: false }));
    const { port, close } = await serve(routes.wechatWatchdog);
    try {
      const body = JSON.parse((await request(port, "GET", "/api/ops/wechat-watchdog")).body) as {
        installed: boolean;
        intervalMinutes: number | null;
        nextRun: string;
      };
      expect(body.installed).toBe(true);
      expect(body.intervalMinutes).toBe(5);
      expect(body.nextRun).toBe("2026-12-10 16:05:00");
    } finally {
      await close();
    }
  });

  it("GET：暂停标记存在时 paused=true", async () => {
    await mkdir(join(dir, "data", "wechat"), { recursive: true });
    await writeFile(join(dir, "data", "wechat", "watchdog-paused"), "", "utf8");
    const { port, close } = await serve(routeWith().wechatWatchdog);
    try {
      const body = JSON.parse((await request(port, "GET", "/api/ops/wechat-watchdog")).body) as { paused: boolean };
      expect(body.paused).toBe(true);
    } finally {
      await close();
    }
  });

  it("POST 打开：传 -Install 与 -IntervalMinutes，并落审计", async () => {
    await ensureScript();
    const calls: string[][] = [];
    const routes = routeWith(async (_file, args) => {
      calls.push(args);
      return {
        exitCode: 0,
        stdout: JSON.stringify({ installed: true, state: "Ready", interval: "PT7M" }),
        stderr: "",
        timedOut: false,
      };
    });
    const { port, close } = await serve(routes.setWechatWatchdog);
    try {
      const res = await request(port, "POST", "/api/ops/wechat-watchdog", { enabled: true, intervalMinutes: 7 });
      expect(res.status).toBe(200);
      expect(calls[0]).toContain("-Install");
      expect(calls[0]).toEqual(expect.arrayContaining(["-IntervalMinutes", "7"]));
      const list = await records();
      expect(list.some((row) => row.action === "ops.wechat-watchdog" && row.result === "enabled")).toBe(true);
    } finally {
      await close();
    }
  });

  it("POST 关闭：传 -Uninstall", async () => {
    await ensureScript();
    const calls: string[][] = [];
    const routes = routeWith(async (_file, args) => {
      calls.push(args);
      return { exitCode: 0, stdout: '{"installed":false}', stderr: "", timedOut: false };
    });
    const { port, close } = await serve(routes.setWechatWatchdog);
    try {
      const res = await request(port, "POST", "/api/ops/wechat-watchdog", { enabled: false });
      expect(res.status).toBe(200);
      expect(calls[0]).toContain("-Uninstall");
      const list = await records();
      expect(list.some((row) => row.action === "ops.wechat-watchdog" && row.result === "disabled")).toBe(true);
    } finally {
      await close();
    }
  });

  it("POST：间隔越界 / 非布尔都 400", async () => {
    await ensureScript();
    const routes = routeWith(async () => okExec());
    for (const body of [{ enabled: true, intervalMinutes: 0 }, { enabled: true, intervalMinutes: 1441 }, { enabled: "yes" }]) {
      const { port, close } = await serve(routes.setWechatWatchdog);
      try {
        const res = await request(port, "POST", "/api/ops/wechat-watchdog", body);
        expect(res.status).toBe(400);
      } finally {
        await close();
      }
    }
  });

  it("POST：脚本不存在 → 500", async () => {
    const routes = routeWith(async () => okExec());
    const { port, close } = await serve(routes.setWechatWatchdog);
    try {
      const res = await request(port, "POST", "/api/ops/wechat-watchdog", { enabled: true });
      expect(res.status).toBe(500);
      expect(JSON.parse(res.body).error).toContain("找不到看护脚本");
    } finally {
      await close();
    }
  });

  it("parseRepetitionMinutes：PT5M / PT1H / P1D / 非法", () => {
    expect(parseRepetitionMinutes("PT5M")).toBe(5);
    expect(parseRepetitionMinutes("PT1H")).toBe(60);
    expect(parseRepetitionMinutes("P1D")).toBe(1440);
    expect(parseRepetitionMinutes("PT30M")).toBe(30);
    expect(parseRepetitionMinutes("")).toBeNull();
    expect(parseRepetitionMinutes("nope")).toBeNull();
    expect(parseRepetitionMinutes(undefined)).toBeNull();
  });
});