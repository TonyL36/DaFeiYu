/**
 * 设置：面板自身安全吗？
 *
 * 只读回答三件事：面板自检（版本 / 运行时长 / 审计链）、审计链校验、NapCat 日志尾部（已脱敏）。
 * 改写一律不在这里做（密码走登录页；敏感配置在各自页面 + 二次密码）。
 */
import { useCallback, useEffect, useState } from "react";
import { ApiError, api, errorText } from "../api";
import { Badge, Btn, Card, Empty, LogLines, Notice, Stat, type Tone } from "../components/ui";
import { fmtBytes, fmtDuration, fmtFileName, fmtTime } from "../lib/format";
import { usePoll } from "../lib/hooks";
import type {
  ArchiveFile,
  AuditVerifyResponse,
  HealthResponse,
  LogsListResponse,
  LogsTailResponse,
} from "../types";

interface Msg {
  tone: Tone;
  text: string;
}

const LOG_LINES = 200;

export function SettingsView() {
  const health = usePoll(() => api<HealthResponse>("GET", "/api/health"), 15_000);
  const [verify, setVerify] = useState<Msg | null>(null);

  const [files, setFiles] = useState<ArchiveFile[]>([]);
  const [selected, setSelected] = useState("");
  const [tail, setTail] = useState<LogsTailResponse | null>(null);
  const [logError, setLogError] = useState("");
  const [logBusy, setLogBusy] = useState(false);

  const loadList = useCallback(async () => {
    setLogBusy(true);
    setLogError("");
    try {
      const data = await api<LogsListResponse>("GET", "/api/logs/list");
      setFiles(data.files);
      setSelected((prev) => (prev && data.files.some((f) => f.name === prev) ? prev : data.files[0]?.name ?? ""));
    } catch (err) {
      setLogError(errorText(err));
    } finally {
      setLogBusy(false);
    }
  }, []);

  const loadTail = useCallback(async (name: string) => {
    setLogBusy(true);
    setLogError("");
    try {
      setTail(await api<LogsTailResponse>("GET", "/api/logs/tail", { query: { file: name, lines: LOG_LINES } }));
    } catch (err) {
      setTail(null);
      setLogError(errorText(err));
    } finally {
      setLogBusy(false);
    }
  }, []);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    if (selected) void loadTail(selected);
  }, [selected, loadTail]);

  async function verifyChain() {
    setVerify(null);
    try {
      const result = await api<AuditVerifyResponse>("GET", "/api/audit/verify");
      setVerify({ tone: "ok", text: `审计链完好：${result.count} 条，head ${result.headHash?.slice(0, 12) ?? "-"}…` });
    } catch (err) {
      if (err instanceof ApiError) {
        const payload = err.payload as AuditVerifyResponse | null;
        if (payload && payload.ok === false) {
          setVerify({ tone: "danger", text: `审计链在 #${payload.seq} 处断开：${payload.reason ?? "原因未知"}` });
          return;
        }
      }
      setVerify({ tone: "danger", text: errorText(err) });
    }
  }

  const audit = health.data?.audit;
  const broken = audit && audit.ok === false;

  return (
    <div className="stack">
      {(health.error ?? (broken ? "审计链异常" : "")) !== "" && (
        <Notice tone="danger" title="面板自身异常">
          {health.error ?? `审计链在 #${audit && audit.ok === false ? audit.brokenAtSeq : "?"} 处断开`}
        </Notice>
      )}

      <div className="grid">
        <Card
          title="面板自检"
          sub={health.data ? `${health.data.host}:${health.data.port} · v${health.data.version}` : "读取中…"}
          actions={
            <Btn className="btn-sm" onClick={() => void health.refresh()} disabled={health.loading}>
              刷新
            </Btn>
          }
        >
          {health.error && <p className="error-text">{health.error}</p>}
          {health.data && (
            <div className="stat-row">
              <Stat label="版本" value={`v${health.data.version}`} />
              <Stat label="监听" value={`${health.data.host}:${health.data.port}`} />
              <Stat label="已运行" value={fmtDuration(health.data.uptimeSec * 1000)} />
              <Stat label="审计条数" value={health.data.audit.count} />
              <Stat
                label="审计链"
                value={health.data.audit.ok ? "完好" : `断于 #${health.data.audit.brokenAtSeq}`}
                tone={health.data.audit.ok ? "ok" : "danger"}
              />
              <div className="stat stat-wide">
                <span className="stat-label">head</span>
                <b className="mono small">
                  {health.data.audit.ok ? health.data.audit.headHash.slice(0, 24) : health.data.audit.reason}
                </b>
              </div>
            </div>
          )}
          <div className="toolbar">
            <Btn className="btn-sm" onClick={() => void verifyChain()}>
              校验审计链
            </Btn>
            {verify && <span className={`msg t-${verify.tone}`}>{verify.text}</span>}
          </div>
        </Card>

        <Card title="改密码" sub="密码只存在本机，不存明文、不过网络">
          <p className="muted">
            面板密码存在本机 <code>data/panel/credentials.json</code>（scrypt 哈希）。
            忘记密码：删掉这个文件后刷新页面，会回到「第一次使用：给面板设个密码」。
          </p>
          <p className="muted small">
            连续输错会被限流；登录成功后下发会话 Cookie，锁定即失效。敏感写操作还要再输一次密码换短时票。
          </p>
        </Card>
      </div>

      <Card
        title="NapCat 日志尾部"
        sub="只读、已脱敏；只呈现原文，不下结论"
        actions={
          <Btn className="btn-sm" onClick={() => void loadList()} disabled={logBusy}>
            刷新
          </Btn>
        }
      >
        <div className="archive">
          <div className="archive-side">
            <div className="archive-side-head">
              <span className="muted small">日志目录</span>
              <Badge tone="info">已脱敏</Badge>
            </div>
            {files.length === 0 ? (
              <Empty>还没有日志文件</Empty>
            ) : (
              <div className="file-list">
                {files.map((file) => (
                  <button
                    key={file.name}
                    type="button"
                    className={`file-item${file.name === selected ? " file-item-active" : ""}`}
                    onClick={() => setSelected(file.name)}
                  >
                    <span>{fmtFileName(file.name)}</span>
                    <span className="muted small">
                      {fmtBytes(file.size)} · {fmtTime(file.mtime)}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="archive-main">
            {logError && <p className="error-text">{logError}</p>}
            {tail && (
              <div className="log-meta">
                {tail.file} · {fmtBytes(tail.size)} · 更新于 {fmtTime(tail.mtime)}
                {tail.truncated ? " · 仅显示尾部" : ""}
                {logBusy ? " · 读取中…" : ""}
              </div>
            )}
            <LogLines lines={tail?.lines ?? []} empty={logBusy ? "读取中…" : "选一个文件看内容"} />
          </div>
        </div>
      </Card>

      <Card title="安全边界" sub="面板按这五道闸拦请求，任一不过就拒">
        <p className="muted small">
          ① 只监听回环（Host 校验）；② 校验 <code>Sec-Fetch-Site</code>；③ Origin 白名单；
          ④ 会话凭据（Cookie 或 <code>X-Panel-Token</code>）；⑤ 敏感写再要一次短时 sudo 票。
        </p>
        <p className="muted small">
          出站只允许回环白名单（DSH / QQ 控制口 / router）；上游不可达就如实展示，不伪报在线；
          <code>pythonPath</code> 等敏感字段永久只读。所有写操作都会落审计链。
        </p>
      </Card>
    </div>
  );
}
