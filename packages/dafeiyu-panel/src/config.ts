/**
 * 面板运行配置（全部来自环境变量）。
 *
 * 硬约束（设计 §5 C1/C2）：
 *   - 只允许绑定回环地址，通配地址一律拒启；
 *   - 浏览器入口用密码登录（凭据落 data/panel/credentials.json），首次打开时设置；
 *   - DAFEIYU_PANEL_TOKEN 退化为可选的兼容通路（脚本 / headless），空串按未配置处理。
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** 仓库根目录：packages/dafeiyu-panel/src -> ../../../ */
export const REPO_ROOT = resolve(__dirname, "..", "..", "..");

export const DEFAULT_PORT = 8790;

export interface PanelConfig {
  /** 实际监听地址（localhost 会被规范成 127.0.0.1）。 */
  host: string;
  port: number;
  /** 兼容通路的请求头令牌；空串表示只用密码登录。 */
  token: string;
  repoRoot: string;
  dataDir: string;
  settingsFile: string;
  profilesFile: string;
  /** 私聊关系画像（面板「对话」页可调；只作本地记忆/画像，不进入对话）。 */
  relationsFile?: string;
  auditFile: string;
  /** 登录密码凭据文件；省略时由 dataDir 派生（测试里的字面量 config 可省）。 */
  credentialsFile?: string;
  /** 前端静态产物目录（Vite 构建输出）；缺失时只提示先构建，不影响 /api/*。 */
  webDir: string;
}

const LOOPBACK_LITERALS = new Set(["127.0.0.1", "localhost", "::1"]);

/** 只接受回环字面量；其余（含 0.0.0.0 / :: / 网卡 IP / 域名）一律抛错。 */
export function normalizeHost(raw: string | undefined): string {
  const host = String(raw ?? "127.0.0.1").trim();
  if (!host) throw new Error("DAFEIYU_PANEL_HOST 不能为空；只允许 127.0.0.1 / localhost / ::1");
  const lower = host.toLowerCase();
  if (!LOOPBACK_LITERALS.has(lower)) {
    throw new Error(
      `DAFEIYU_PANEL_HOST=${host} 不被允许：面板只允许绑定回环地址（127.0.0.1 / localhost / ::1）`,
    );
  }
  return lower === "::1" ? "::1" : "127.0.0.1";
}

export function parsePort(raw: string | undefined): number {
  const text = String(raw ?? DEFAULT_PORT).trim();
  const port = Number(text);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`DAFEIYU_PANEL_PORT=${text} 不是合法端口（1-65535）`);
  }
  return port;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): PanelConfig {
  const host = normalizeHost(env.DAFEIYU_PANEL_HOST);
  const port = parsePort(env.DAFEIYU_PANEL_PORT);

  const token = String(env.DAFEIYU_PANEL_TOKEN ?? "").trim();

  const repoRoot = env.DAFEIYU_ROOT ? resolve(env.DAFEIYU_ROOT) : REPO_ROOT;
  const dataDir = env.DAFEIYU_PANEL_DATA_DIR
    ? resolve(env.DAFEIYU_PANEL_DATA_DIR)
    : resolve(repoRoot, "data", "panel");

  return {
    host,
    port,
    token,
    repoRoot,
    dataDir,
    settingsFile: resolve(dataDir, "settings.json"),
    profilesFile: resolve(dataDir, "profiles.json"),
    relationsFile: resolve(dataDir, "relations.json"),
    auditFile: resolve(dataDir, "audit.jsonl"),
    credentialsFile: resolve(dataDir, "credentials.json"),
    webDir: env.DAFEIYU_PANEL_WEB_DIR
      ? resolve(env.DAFEIYU_PANEL_WEB_DIR)
      : resolve(repoRoot, "packages", "dafeiyu-panel", "web", "dist"),
  };
}