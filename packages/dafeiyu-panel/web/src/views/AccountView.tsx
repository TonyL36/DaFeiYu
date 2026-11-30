/**
 * 账号：主人账号与边界在哪？
 *
 * 主人 QQ / 群白名单 / 日报推送开关与收件人 / 历史条数 / 逐字保留天数（改前展示 before，保存要二次密码）；
 * QQ 控制口与 NapCat 登录态、QQ 一键重登（面板代理，不接管管理面）、QQ 掉线证据。
 */
import { useCallback, useEffect, useState } from "react";
import { ApiError, api, errorText } from "../api";
import { Badge, Btn, Card, ConfirmButton, Empty, LogLines, Notice, Stat, type Tone } from "../components/ui";
import { fmtDuration, fmtTime } from "../lib/format";
import { usePoll } from "../lib/hooks";
import type {
  AccountConfigView,
  AccountUpstreamData,
  DiagnosticsResponse,
  NapCatLoginData,
  NapCatResult,
  QQStateData,
  Upstream,
} from "../types";

/** 与后端 account.ts 对齐的上限。 */
const HISTORY_MAX = 50;
const RETENTION_MAX = 90;
const PUSH_TARGETS_MAX = 20;

const POLL_MS = 2_000;

interface Msg {
  tone: Tone;
  text: string;
}

interface FormState {
  ownerQQ: string;
  groups: string;
  biliPushEnabled: boolean;
  biliPushTargets: string;
  historyMaxMessages: string;
  retentionDays: string;
}

function formOf(config: AccountConfigView | undefined): FormState {
  return {
    ownerQQ: config?.ownerQQ ? String(config.ownerQQ) : "",
    groups: (config?.groups ?? []).join(", "),
    biliPushEnabled: config?.biliPushEnabled !== false,
    biliPushTargets: (config?.biliPushTargets ?? []).join(", "),
    historyMaxMessages: config?.historyMaxMessages ? String(config.historyMaxMessages) : "12",
    retentionDays: config?.retentionDays ? String(config.retentionDays) : "10",
  };
}

/** 逗号/空格/换行分隔的数字串 → 数字数组；非法则抛中文错误。 */
function parseIds(raw: string, label: string): number[] {
  const items = raw
    .split(/[\s,，]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  const out: number[] = [];
  for (const item of items) {
    if (!/^\d{1,20}$/.test(item)) throw new Error(`${label}必须是纯数字 QQ 号，收到「${item}」`);
    out.push(Number(item));
  }
  return out;
}

function parseCount(raw: string, label: string, min: number, max: number): number {
  if (!/^\d+$/.test(raw.trim())) throw new Error(`${label}必须是整数`);
  const value = Number(raw.trim());
  if (value < min || value > max) throw new Error(`${label}必须在 ${min}–${max} 之间`);
  return value;
}

export function AccountView({ onOpenSettings }: { onOpenSettings: () => void }) {
  const account = usePoll(() => api<Upstream<AccountUpstreamData>>("GET", "/api/account"), 30_000);
  const qq = usePoll(() => api<Upstream<QQStateData>>("GET", "/api/qq/state"), 15_000);

  const upstream = account.data;
  const config = upstream?.data?.config;
  const configured = upstream?.configured !== false;

  const [form, setForm] = useState<FormState>(formOf(undefined));
  const [saveBusy, setSaveBusy] = useState(false);
  const [saveMsg, setSaveMsg] = useState<Msg | null>(null);

  // 拉到 before 后初始化表单（保留用户正在编辑的内容：只在配置真正变化时重置）。
  const configKey = config ? JSON.stringify(config) : "";
  useEffect(() => {
    if (config) setForm(formOf(config));
  }, [configKey]); // eslint-disable-line react-hooks/exhaustive-deps

  async function save() {
    setSaveMsg(null);
    let patch: Record<string, unknown>;
    try {
      patch = {};
      const ownerQQ = parseIds(form.ownerQQ, "主人 QQ 号");
      if (ownerQQ.length !== 1) throw new Error("主人 QQ 号必须且只能填一个");
      const groups = parseIds(form.groups, "群白名单");
      const targets = parseIds(form.biliPushTargets, "日报额外收件人");
      if (targets.length > PUSH_TARGETS_MAX) throw new Error(`日报额外收件人最多 ${PUSH_TARGETS_MAX} 个`);
      const historyMaxMessages = parseCount(form.historyMaxMessages, "历史条数", 1, HISTORY_MAX);
      const retentionDays = parseCount(form.retentionDays, "逐字保留天数", 1, RETENTION_MAX);

      if (ownerQQ[0] !== config?.ownerQQ) patch.ownerQQ = ownerQQ[0];
      if (groups.join(",") !== (config?.groups ?? []).join(",")) patch.groups = groups;
      if (form.biliPushEnabled !== (config?.biliPushEnabled !== false)) patch.biliPushEnabled = form.biliPushEnabled;
      if (targets.join(",") !== (config?.biliPushTargets ?? []).join(",")) patch.biliPushTargets = targets;
      if (historyMaxMessages !== config?.historyMaxMessages) patch.historyMaxMessages = historyMaxMessages;
      if (retentionDays !== config?.retentionDays) patch.retentionDays = retentionDays;
    } catch (err) {
      setSaveMsg({ tone: "warn", text: errorText(err) });
      return;
    }

    if (!Object.keys(patch).length) {
      setSaveMsg({ tone: "info", text: "没有改动。" });
      return;
    }

    setSaveBusy(true);
    try {
      const result = await api<Upstream<AccountUpstreamData>>("POST", "/api/account/qq", {
        body: patch,
        sudo: `改主人账号配置（${Object.keys(patch).join(" / ")}）`,
      });
      if (result.ok) {
        setSaveMsg({ tone: "ok", text: `已保存：${Object.keys(patch).join(" / ")}。QQ 侧已热加载（改保留天数需重启 QQ 进程）。` });
      } else {
        setSaveMsg({ tone: result.configured === false ? "warn" : "danger", text: result.error ?? `保存失败（上游 ${result.upstreamStatus ?? "-"}）` });
      }
      await account.refresh();
    } catch (err) {
      setSaveMsg({ tone: "danger", text: errorText(err) });
    } finally {
      setSaveBusy(false);
    }
  }

  const qqData = qq.data?.data;

  return (
    <div className="stack">
      {upstream && !configured && (
        <Notice tone="warn" title="QQ 控制口未配置">
          {upstream.error ?? "面板没有 DAFEIYU_QQ_CONTROL_TOKEN"}。在启动面板的环境里补上同名变量后重启面板，才能读写账号配置。
        </Notice>
      )}
      {upstream && configured && !upstream.ok && (
        <Notice tone="danger" title="QQ 控制口连不上">
          {upstream.reachable ? `上游返回 ${upstream.upstreamStatus ?? "-"}` : upstream.error ?? "连接失败"}
          。
        </Notice>
      )}

      <div className="grid">
        <Card
          title="QQ 连接"
          sub={qq.at ? `更新于 ${fmtTime(qq.at)}` : "读取中…"}
          actions={
            <Btn className="btn-sm" onClick={() => void qq.refresh()} disabled={qq.loading}>
              刷新
            </Btn>
          }
        >
          {!qqData && <p className="muted">读取中…</p>}
          {qqData && (
            <div className="stat-row">
              <Stat
                label="连接状态"
                value={qqData.online ? "在线" : "离线"}
                tone={qqData.online ? "ok" : "warn"}
              />
              <Stat label="离线时长" value={fmtDuration(qqData.offlineMs)} />
              <Stat label="最后在线" value={fmtTime(qqData.lastOnlineAt)} />
              <Stat label="反向 WS 连接数" value={qqData.connections} />
              <Stat label="人设来源" value={qqData.personaSource} />
            </div>
          )}
        </Card>

        <Card title="面板账号" sub="面板自身的安全项在设置页">
          <Btn onClick={onOpenSettings}>去设置页改密码 / 校验审计链</Btn>
        </Card>
      </div>

      <Card
        title="主人账号配置"
        sub="真源在 QQ 进程的 data/qq/config.json；这里改的是运行时可热加载的部分。保存要二次密码"
        actions={
          <Btn className="btn-sm" onClick={() => void account.refresh()} disabled={account.loading}>
            重新读取
          </Btn>
        }
      >
        <div className="field">
          <span className="field-label">主人 QQ 号（唯一）</span>
          <input
            className="input"
            inputMode="numeric"
            placeholder="例：2281612947"
            value={form.ownerQQ}
            onChange={(event) => setForm({ ...form, ownerQQ: event.target.value })}
          />
        </div>

        <div className="field">
          <span className="field-label">群白名单（可多个，逗号 / 空格分隔）</span>
          <textarea
            className="textarea"
            rows={2}
            placeholder="例：123456, 789012"
            value={form.groups}
            onChange={(event) => setForm({ ...form, groups: event.target.value })}
          />
          <span className="field-hint">留空 = 不响应任何群；只有白名单内的群会被回复。</span>
        </div>

        <div className="field">
          <label className="checkbox-line">
            <input
              type="checkbox"
              checked={form.biliPushEnabled}
              onChange={(event) => setForm({ ...form, biliPushEnabled: event.target.checked })}
            />
            <span>开启 B 站日报推送</span>
          </label>
          <span className="field-hint">关闭后日报只归档、不发给任何人。</span>
        </div>

        <div className="field">
          <span className="field-label">日报额外收件人（可多个，逗号 / 空格分隔）</span>
          <textarea
            className="textarea"
            rows={2}
            placeholder="留空 = 只发给主人 QQ"
            value={form.biliPushTargets}
            onChange={(event) => setForm({ ...form, biliPushTargets: event.target.value })}
          />
          <span className="field-hint">主人 QQ 始终会收到；这里填的是额外再推给谁，留空就只推主人（最多 {PUSH_TARGETS_MAX} 个）。</span>
        </div>

        <div className="form-row">
          <div className="field field-inline">
            <span className="field-label">历史回放条数（1–{HISTORY_MAX}）</span>
            <input
              className="input"
              inputMode="numeric"
              value={form.historyMaxMessages}
              onChange={(event) => setForm({ ...form, historyMaxMessages: event.target.value })}
            />
          </div>
          <div className="field field-inline">
            <span className="field-label">逐字保留天数（1–{RETENTION_MAX}）</span>
            <input
              className="input"
              inputMode="numeric"
              value={form.retentionDays}
              onChange={(event) => setForm({ ...form, retentionDays: event.target.value })}
            />
            <span className="field-hint">改这项需要重启 QQ 进程才生效；摘要是永久保留的。</span>
          </div>
        </div>

        {config && (
          <div className="editor-head">
            <span className="muted small">
              当前（before）：主人 {config.ownerQQ ?? "-"} · 群 {(config.groups ?? []).join(",") || "无"} · 推送{" "}
              {config.biliPushEnabled === false ? "关" : "开"}{" "}
              {(config.biliPushTargets ?? []).length ? `额外 ${(config.biliPushTargets ?? []).join(",")}` : "（仅主人）"} · 历史{" "}
              {config.historyMaxMessages ?? "-"} · 保留 {config.retentionDays ?? "-"} 天
            </span>
          </div>
        )}

        <div className="toolbar">
          <ConfirmButton
            label="保存改动"
            confirmLabel="确认保存（要二次密码）"
            variant="primary"
            confirmVariant="primary"
            disabled={saveBusy || !configured}
            onConfirm={() => void save()}
          />
          <Btn onClick={() => setForm(formOf(config))} disabled={saveBusy}>
            还原为当前值
          </Btn>
        </div>
        {saveMsg && <p className={`msg t-${saveMsg.tone}`}>{saveMsg.text}</p>}
      </Card>

      <QqRelogin />

      <QqDiagnostics />
    </div>
  );
}

/* ---------- QQ 一键重登 ---------- */

function QqRelogin() {
  const [snapshot, setSnapshot] = useState<NapCatResult<NapCatLoginData> | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Msg | null>(null);
  const [polling, setPolling] = useState(false);

  const load = useCallback(async () => {
    setError("");
    try {
      setSnapshot(await api<NapCatResult<NapCatLoginData>>("GET", "/api/qq/login/state"));
    } catch (err) {
      setError(errorText(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const status = snapshot?.data?.status;
  const accounts = snapshot?.data?.accounts ?? [];
  const qrcode = snapshot?.data?.qrcode ?? null;
  const isLogin = status?.isLogin === true;

  async function act(body: Record<string, unknown>, reason: string): Promise<NapCatResult<NapCatLoginData> | null> {
    setBusy(true);
    setMsg(null);
    try {
      const result = await api<NapCatResult<NapCatLoginData>>("POST", "/api/qq/login/start", { body, sudo: reason });
      setSnapshot(result);
      if (!result.ok) {
        setMsg({ tone: result.reachable ? "warn" : "danger", text: result.message ?? result.error ?? `上游返回 ${result.upstreamStatus ?? "-"}` });
      }
      return result;
    } catch (err) {
      setMsg({ tone: "danger", text: errorText(err) });
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function poll() {
    setMsg(null);
    try {
      const result = await api<NapCatResult<NapCatLoginData>>("POST", "/api/qq/login/poll", {
        body: { refresh: true },
        sudo: "刷新 QQ 登录二维码",
      });
      setSnapshot(result);
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) return;
      setPolling(false);
      setMsg({ tone: "danger", text: errorText(err) });
    }
  }

  // 二维码轮询：没登录且有二维码时每 2 秒刷一次（后端 1s 限流，留裕量）。
  useEffect(() => {
    if (!polling || isLogin) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void poll();
    }, POLL_MS);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [polling, isLogin]);

  useEffect(() => {
    if (isLogin) {
      setPolling(false);
      setMsg({ tone: "ok", text: "已上线。" });
    }
  }, [isLogin]);

  return (
    <Card
      title="QQ 一键重登"
      sub="面板只代理 NapCat WebUI，不接管管理面；发起/轮询都要二次密码"
      actions={
        <Btn className="btn-sm" onClick={() => void load()} disabled={busy}>
          刷新状态
        </Btn>
      }
    >
      {error && <p className="error-text">{error}</p>}
      {snapshot && !snapshot.configured && (
        <Notice tone="warn" title="读不到 NapCat WebUI 令牌">
          {snapshot.error ?? "面板没有 NapCat WebUI 的访问令牌"}。补上后重启面板再试。
        </Notice>
      )}
      {snapshot && (
        <div className="stat-row">
          <Stat label="登录态" value={isLogin ? "已登录" : status?.isOffline ? "离线" : "未登录"} tone={isLogin ? "ok" : "warn"} />
          <Stat label="登录阶段" value={status?.loginPhase ?? "-"} />
          <Stat label="快速登录账号" value={accounts.length} />
          {typeof status?.loginError === "string" && status.loginError && (
            <div className="stat stat-wide">
              <span className="stat-label">登录错误</span>
              <b className="t-danger">{status.loginError}</b>
            </div>
          )}
        </div>
      )}

      <div className="toolbar">
        <Btn variant="primary" onClick={() => void act({}, "获取 QQ 登录二维码")} disabled={busy}>
          获取二维码
        </Btn>
        {accounts.length > 0 && (
          <span className="muted small">也可以直接用下面的快速登录（免扫码）：</span>
        )}
      </div>

      {accounts.length > 0 && (
        <div className="chips">
          {accounts.map((account, index) => {
            const uin = typeof account === "object" && account && "uin" in account ? Number((account as { uin: unknown }).uin) : NaN;
            const nick = typeof account === "object" && account && "nick" in account ? String((account as { nick: unknown }).nick) : "";
            return (
              <button
                key={`${uin}-${index}`}
                type="button"
                className="chip"
                disabled={busy || !Number.isInteger(uin)}
                onClick={() => void act({ quick: uin }, `快速登录 QQ ${uin}`)}
              >
                <span>{nick || "快速登录"}</span>
                <span className="chip-hint">{Number.isInteger(uin) ? uin : "无法解析"}</span>
              </button>
            );
          })}
        </div>
      )}

      {qrcode && !isLogin && (
        <div className="qr-wrap">
          <img className="qr" src={qrcode} alt="QQ 登录二维码" width={220} height={220} />
          <div className="qr-side">
            <Badge tone={status?.isOffline ? "warn" : "muted"}>{status?.loginPhase ?? "等待扫码"}</Badge>
            <p className="muted small">用手机 QQ 扫码；二维码由 NapCat 生成。</p>
            <Btn className="btn-sm" onClick={() => setPolling((prev) => !prev)}>
              {polling ? "停止自动刷新" : "自动刷新登录态"}
            </Btn>
          </div>
        </div>
      )}

      {msg && <p className={`msg t-${msg.tone}`}>{msg.text}</p>}
      <p className="muted small">仅在离线时才需要重登；面板不会自动重连（掉线只展示证据）。</p>
    </Card>
  );
}

/* ---------- QQ 掉线证据 ---------- */

function QqDiagnostics() {
  const [diag, setDiag] = useState<DiagnosticsResponse | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setBusy(true);
    setError("");
    try {
      setDiag(await api<DiagnosticsResponse>("GET", "/api/diagnostics/qq"));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }, []);

  return (
    <Card
      title="QQ 掉线证据"
      sub="只呈现探针与日志原文（已脱敏）；不给结论，也不自动处置"
      actions={
        <Btn className="btn-sm" onClick={() => void load()} disabled={busy}>
          {busy ? "拉取中…" : diag ? "重新拉取" : "拉取证据"}
        </Btn>
      }
    >
      {error && <p className="error-text">{error}</p>}
      {!diag && !error && <Empty>点右上角按钮，读取一次 QQ 控制口探针与最新日志尾部。</Empty>}
      {diag && (
        <>
          <div className="stat-row">
            <Stat
              label="探针"
              value={diag.state.ok ? "可达" : diag.state.configured === false ? "未配置" : "不可达"}
              tone={diag.state.ok ? "ok" : "warn"}
            />
            <Stat label="探测时间" value={fmtTime(diag.at)} />
            <Stat label="日志文件" value={diag.log.file ?? "无"} />
            <Stat label="日志更新" value={fmtTime(diag.log.mtime)} />
          </div>
          {diag.state.error && <p className="error-text">{diag.state.error}</p>}
          {diag.log.error && <p className="muted">{diag.log.error}</p>}
          <div className="log-meta">
            {diag.log.truncated ? "仅显示尾部" : "完整"} · <Badge tone="info">已脱敏</Badge>
          </div>
          <LogLines lines={diag.log.lines} empty="日志没有内容" />
          <p className="muted small">{diag.note}</p>
        </>
      )}
    </Card>
  );
}
