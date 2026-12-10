/**
 * 面板 HTTP 服务（设计 §5）。
 *
 * - 只绑回环地址（由 config 保证），不返回任何 CORS 头；
 * - 每个请求先过路径检查，再过鉴权闸；`/api/auth/*` 只免第四道（登录入口本身需要匿名可达）；
 * - P0：GET /api/health、GET /api/audit/verify
 * - 密码登录：GET /api/auth/state、POST /api/auth/{setup,login,logout}
 * - P1：GET /api/{bili/status, qq/state, archive/list, archive/tail, logs/list, logs/tail}（全部只读）
 * - P2：POST /api/bili/login/{start, poll}（扫码重登，限流+审计）、GET /api/diagnostics/qq（掉线证据）
 * - P3：GET/PUT /api/style/{global, target/...}（风格写面）、POST /api/bili/{config, run}、
 *       POST /api/qq/send-owner（受控动作面，字段白名单+审计）
 * - P4：POST /api/auth/sudo（二次密码票）、POST /api/account/qq（主人账号，需 sudo）、
 *       GET /api/account（读回 QQ 侧当前账号配置，只读，供改动前展示 before）
 * - P5：GET /api/qq/login/state（只读）、POST /api/qq/login/{start, poll}（QQ 一键重登，需 sudo）
 * - R4：GET /api/persona、POST /api/persona/{propose,apply,rollback}、GET /api/persona/history
 *       （apply / rollback 需 sudo；propose 只产 diff，不落盘）
 * - R6：GET /api/conversations、GET /api/conversations/:key（会话与记忆，只读，`?channel=qq|wechat`）
 * - M：GET /api/qq/contacts（只读）、POST /api/qq/send（需 sudo）、GET /api/qq/missed（只读）、
 *      POST /api/qq/answer-missed（需 sudo）——发消息与漏回消息，代理 QQ 控制口
 * - W：GET /api/wechat/{state, config, groups}（微信通道只读）、POST /api/wechat/config（运行时配置，需 sudo）、
 *      POST /api/wechat/send-owner（受控动作面，字段白名单+审计）、
 *      POST /api/wechat/window（按配置几何重新定位窗口，需 sudo+审计）
 * - OPS：GET /api/ops/status（通道自检，只读）、POST /api/ops/{restart-qq-adapter,
 *      restart-napcat,fix-hotupdate,fix-integrity,wechat-watchdog}（一键运维，固定命令 + sudo + 审计）；
 *      GET /api/ops/wechat-watchdog 查「微信看护」任务开没开（只读）
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { PanelConfig } from "./config.js";
import { HttpError } from "./errors.js";
import { sendJson } from "./http.js";
import { checkOriginOnly, checkRequest } from "./middleware/auth.js";
import { assertSafePathname } from "./middleware/limits.js";
import { SessionStore, sessionIdFromCookie } from "./middleware/session.js";
import { readOnlyPaths } from "./paths.js";
import { serveStatic } from "./static.js";
import { actionRoutes } from "./routes/actions.js";
import { accountRoutes } from "./routes/account.js";
import { archiveListRoute, archiveTailRoute } from "./routes/archive.js";
import { authRoutes } from "./routes/auth.js";
import { biliWatchedRoute, biliNotebookRoute, handleBiliReport, handleBiliStatus } from "./routes/bili.js";
import { biliLoginRoutes } from "./routes/bili-login.js";
import { biliConfigRoute } from "./routes/bili-write.js";
import { biliFilterRoutes } from "./routes/bili-filter.js";
import { CONVERSATION_PATTERN, conversationRoutes } from "./routes/conversations.js";
import { relationRoutes, relationsFileOf } from "./routes/relations.js";
import { qqDiagnosticsRoute } from "./routes/diagnostics.js";
import { logsListRoute, logsTailRoute } from "./routes/logs.js";
import { opsRoutes, type OpsDepsOverrides } from "./routes/ops.js";
import { personaRoutes } from "./routes/persona.js";
import { handleQQState } from "./routes/qq.js";
import { qqMessageRoutes } from "./routes/qq-messages.js";
import { qqLoginRoutes } from "./routes/qq-login.js";
import { routerRoutes } from "./routes/router.js";
import { STYLE_TARGET_PATTERN, styleRoutes } from "./routes/style.js";
import { sudoRoutes, TOKEN_OWNER } from "./routes/sudo.js";
import type { Handler } from "./routes/upstream.js";
import { handleWeChatState, wechatRoutes } from "./routes/wechat.js";
import { gewuRoutes } from "./routes/gewu.js";
import { exportRoutes } from "./routes/export.js";
import { AuditLog } from "./store/audit.js";
import { SUDO_HEADER, SudoStore } from "./store/sudo.js";

export const PANEL_VERSION = "0.1.0";

export interface PanelOptions {
  config: PanelConfig;
  audit: AuditLog;
  startedAt?: number;
  /** 运维动作的系统依赖（仅测试注入；生产走 src/routes/ops.ts 的默认实现）。 */
  opsDeps?: OpsDepsOverrides;
}

/**
 * 取原始 pathname（不经过 URL 规范化，否则 `..` 会被折叠掉，穿越检查失效）。
 */
function pathnameOf(req: IncomingMessage): string {
  const raw = req.url ?? "/";
  const query = raw.indexOf("?");
  return query === -1 ? raw : raw.slice(0, query);
}

export function createPanel(options: PanelOptions): {
  server: Server;
  routes: Record<string, Handler>;
  startedAt: number;
  sessions: SessionStore;
} {
  const { config, audit } = options;
  const startedAt = options.startedAt ?? Date.now();
  const paths = readOnlyPaths(config);
  const biliLogin = biliLoginRoutes(audit);
  const biliFilter = biliFilterRoutes(config, audit);
  const style = styleRoutes(config, audit);
  const actions = actionRoutes(audit);
  const account = accountRoutes(audit);
  const qqLogin = qqLoginRoutes(config, audit);
  const router = routerRoutes(config, audit);
  const persona = personaRoutes(config, audit);
  const conversations = conversationRoutes(paths, relationsFileOf(config));
  const relations = relationRoutes(config, audit);
  const qqMessages = qqMessageRoutes(paths, audit);
  const wechat = wechatRoutes(audit);
  const gewu = gewuRoutes(config.repoRoot, audit);
  const exports = exportRoutes(paths, relationsFileOf(config));
  const ops = opsRoutes(config, audit, options.opsDeps);
  /** 会话只在本进程内存：重启面板即需重新输密码。 */
  const sessions = new SessionStore();
  /** sudo 票同样只在内存：重启即失效。 */
  const sudo = new SudoStore();
  const auth = authRoutes(config, audit, sessions);
  const sudos = sudoRoutes(config, audit, sessions, sudo);

  const routes: Record<string, Handler> = {
    "GET /api/auth/state": auth.state,
    "POST /api/auth/setup": auth.setup,
    "POST /api/auth/login": auth.login,
    "POST /api/auth/logout": async (req, res) => {
      // 退出登录顺带吊销本会话的 sudo 票，避免「登出后授权还在」。
      sudo.revoke(sessionIdFromCookie(req.headers.cookie) ?? TOKEN_OWNER);
      await auth.logout(req, res);
    },
    "POST /api/auth/sudo": sudos.issue,
    "GET /api/health": async (_req, res) => {
      const chain = await audit.verifyChain();
      sendJson(res, 200, {
        ok: true,
        at: new Date().toISOString(),
        version: PANEL_VERSION,
        uptimeSec: Math.round((Date.now() - startedAt) / 1000),
        host: config.host,
        port: config.port,
        audit: chain.ok
          ? { ok: true, count: chain.count, headHash: chain.headHash }
          : { ok: false, count: chain.count, brokenAtSeq: chain.seq, reason: chain.reason },
      });
    },
    "GET /api/audit/verify": async (_req, res) => {
      const chain = await audit.verifyChain();
      sendJson(res, chain.ok ? 200 : 500, chain);
    },
    "GET /api/bili/status": handleBiliStatus,
    "GET /api/bili/report": handleBiliReport,
    "GET /api/bili/watched": biliWatchedRoute(config),
    "GET /api/bili/notebook": biliNotebookRoute(config),
    "POST /api/bili/login/start": biliLogin.start,
    "POST /api/bili/login/poll": biliLogin.poll,
    "POST /api/bili/config": biliConfigRoute(audit),
    "GET /api/bili/filter": biliFilter.read,
    "POST /api/bili/filter": biliFilter.write,
    "POST /api/bili/run": actions.biliRun,
    "GET /api/qq/state": handleQQState,
    "GET /api/qq/contacts": qqMessages.contacts,
    "POST /api/qq/send": qqMessages.send,
    "GET /api/qq/missed": qqMessages.missed,
    "POST /api/qq/answer-missed": qqMessages.answerMissed,
    "POST /api/qq/send-owner": actions.sendOwner,
    "GET /api/qq/login/state": qqLogin.state,
    "POST /api/qq/login/start": qqLogin.start,
    "POST /api/qq/login/poll": qqLogin.poll,
    "POST /api/account/qq": account.updateQq,
    "GET /api/account": account.read,
    "GET /api/wechat/state": handleWeChatState,
    "GET /api/wechat/config": wechat.readConfig,
    "GET /api/wechat/groups": wechat.readGroups,
    "POST /api/wechat/config": wechat.writeConfig,
    "POST /api/wechat/send-owner": wechat.sendOwner,
    "POST /api/wechat/window": wechat.applyWindow,
    "POST /api/wechat/reconnect": wechat.reconnect,
    "GET /api/gewu/state": gewu.state,
    "GET /api/gewu/archive": gewu.archive,
    "GET /api/gewu/config": gewu.readConfig,
    "POST /api/gewu/config": gewu.writeConfig,
    "POST /api/gewu/check": gewu.check,
    "GET /api/router/state": router.state,
    "POST /api/router/selection": router.writeSelection,
    "POST /api/router/test": router.test,
    "POST /api/router/import": router.import3080,
    "GET /api/persona": persona.get,
    "POST /api/persona/propose": persona.propose,
    "POST /api/persona/apply": persona.apply,
    "POST /api/persona/rollback": persona.rollback,
    "GET /api/persona/history": persona.history,
    "GET /api/conversations": conversations.list,
    "GET /api/export/conversation": exports.conversation,
    "GET /api/export/all": exports.all,
    "GET /api/relations": relations.get,
    "POST /api/relations/save": relations.save,
    "POST /api/relations/link": relations.link,
    "POST /api/relations/attach": relations.attach,
    "POST /api/relations/unlink": relations.unlink,
    "POST /api/relations/propose": relations.propose,
    "POST /api/relations/apply": relations.apply,
    "POST /api/relations/rollback": relations.rollback,
    "GET /api/diagnostics/qq": qqDiagnosticsRoute(paths),
    "GET /api/ops/status": ops.status,
    "POST /api/ops/restart-qq-adapter": ops.restartQqAdapter,
    "POST /api/ops/restart-napcat": ops.restartNapcat,
    "POST /api/ops/fix-hotupdate": ops.fixHotupdate,
    "POST /api/ops/fix-integrity": ops.fixIntegrity,
    "GET /api/ops/wechat-watchdog": ops.wechatWatchdog,
    "POST /api/ops/wechat-watchdog": ops.setWechatWatchdog,
    "GET /api/archive/list": archiveListRoute(paths),
    "GET /api/archive/tail": archiveTailRoute(paths),
    "GET /api/logs/list": logsListRoute(paths),
    "GET /api/logs/tail": logsTailRoute(paths),
    "GET /api/style/global": style.getGlobal,
    "PUT /api/style/global": style.putGlobal,
  };

  /** 动态段路由：`/api/style/target/:kind/:id` 与 `/api/conversations/:key` 不走常量查表。 */
  function resolveHandler(method: string, pathname: string): Handler | undefined {
    const fixed = routes[`${method} ${pathname}`];
    if (fixed) return fixed;
    if (method === "GET" && CONVERSATION_PATTERN.test(pathname)) return conversations.detail;
    if (!STYLE_TARGET_PATTERN.test(pathname)) return undefined;
    if (method === "GET") return style.getTarget;
    if (method === "PUT") return style.putTarget;
    return undefined;
  }

  /**
   * 设计 §4 的 `sudo` 列：这些写路由在会话凭据之外还要一张有效的 sudo 票（§2 S7）。
   * 票由 `POST /api/auth/sudo` 用面板密码换取，5 分钟有效、单次使用。
   */
  const SUDO_ROUTES = new Set<string>([
    "POST /api/bili/config",
    "POST /api/bili/filter",
    "POST /api/bili/run",
    "POST /api/qq/send-owner",
    "POST /api/qq/send",
    "POST /api/qq/answer-missed",
    "POST /api/qq/login/start",
    "POST /api/qq/login/poll",
    "POST /api/account/qq",
    "POST /api/wechat/config",
    "POST /api/wechat/send-owner",
    "POST /api/wechat/window",
    "POST /api/wechat/reconnect",
    "POST /api/gewu/config",
    "POST /api/gewu/check",
    "POST /api/router/selection",
    "POST /api/router/test",
    "POST /api/router/import",
    "POST /api/persona/apply",
    "POST /api/persona/rollback",
    "PUT /api/style/global",
    "POST /api/relations/save",
    "POST /api/relations/link",
    "POST /api/relations/attach",
    "POST /api/relations/unlink",
    "POST /api/relations/apply",
    "POST /api/relations/rollback",
    "POST /api/ops/restart-qq-adapter",
    "POST /api/ops/restart-napcat",
    "POST /api/ops/fix-hotupdate",
    "POST /api/ops/fix-integrity",
    "POST /api/ops/wechat-watchdog",
  ]);

  function requiresSudo(method: string, pathname: string): boolean {
    if (SUDO_ROUTES.has(`${method} ${pathname}`)) return true;
    return method === "PUT" && STYLE_TARGET_PATTERN.test(pathname);
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      const err = error instanceof HttpError ? error : null;
      const status = err?.status ?? 500;
      const message = err ? err.message : "面板内部错误";
      if (!err) console.error("[panel] 未处理异常：", error);
      if (!res.headersSent) sendJson(res, status, { ok: false, error: message, code: err?.code });
      else res.end();
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let pathname: string;
    try {
      pathname = pathnameOf(req);
      assertSafePathname(pathname);
    } catch (error) {
      const e = error as HttpError;
      await recordReject("path", req.url ?? "", e.message);
      throw error;
    }

    // 数据面：四道闸（含身份凭据）一个都不能少；只有 /api/auth/*（登录入口）免第四道。
    if (pathname.startsWith("/api/")) {
      const isAuthPath = pathname.startsWith("/api/auth/");
      const sessionId = sessionIdFromCookie(req.headers.cookie);
      const sessionValid = sessions.verify(sessionId);
      const auth = isAuthPath
        ? checkOriginOnly(req.headers, { port: config.port })
        : checkRequest(req.headers, { token: config.token, port: config.port, sessionValid });
      if (!auth.ok) {
        await recordReject("auth", `${req.method} ${pathname}`, auth.reason);
        throw new HttpError(auth.status, auth.reason);
      }

      const key = `${req.method ?? "GET"} ${pathname}`;
      const handler = resolveHandler(req.method ?? "GET", pathname);
      if (!handler) throw new HttpError(404, `没有这个接口：${key}`);

      // 第五道闸：敏感写要 sudo 票（票绑定会话/令牌，单次使用）。
      if (requiresSudo(req.method ?? "GET", pathname)) {
        const owner = sessionValid && sessionId ? sessionId : TOKEN_OWNER;
        const ticket = String(req.headers[SUDO_HEADER] ?? "").trim();
        if (!sudo.consume(ticket, owner)) {
          await recordReject("sudo", key, "缺少、过期或不属于本会话的 sudo 票");
          throw new HttpError(403, "这一步需要二次密码确认：请先用面板密码换取 sudo 票（POST /api/auth/sudo）");
        }
      }

      await handler(req, res);
      return;
    }

    // 静态资源：浏览器首屏无法带自定义头，只校验 Host / Origin（仍拒跨站）。
    const origin = checkOriginOnly(req.headers, { port: config.port });
    if (!origin.ok) {
      await recordReject("origin", `${req.method} ${pathname}`, origin.reason);
      throw new HttpError(origin.status, origin.reason);
    }
    await serveStatic(req, res, { webDir: config.webDir, pathname });
  }

  /** 拒绝事件也进审计（失败不阻塞响应）。 */
  async function recordReject(kind: string, target: string, reason: string): Promise<void> {
    try {
      await audit.append({ actor: "panel", action: `request.rejected:${kind}`, target, result: reason });
    } catch (error) {
      console.error("[panel] 审计写入失败：", error);
    }
  }

  return { server, routes, startedAt, sessions };
}