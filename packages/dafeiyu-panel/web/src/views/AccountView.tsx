/**
 * QQ：连接、主人账号与边界在哪？
 *
 * 主人 QQ / 群白名单 / 日报推送开关与收件人 / 历史条数 / 逐字保留天数（改前展示 before，保存要二次密码）；
 * QQ 控制口与 NapCat 登录态、QQ 一键重登（面板代理，不接管管理面）、QQ 掉线证据、漏回消息。
 * 微信连接与配置已收进「微信」页（`WeChatView`）；本文件仍导出那两张卡供它复用，但不再在这里重复渲染。
 */
import { useCallback, useEffect, useState } from "react";
import { ApiError, api, errorText, qqAnswerMissed, qqContacts, qqMissed, qqSend } from "../api";
import { Badge, Btn, Card, ConfirmButton, Empty, LogLines, Notice, Stat, type Tone } from "../components/ui";
import { fmtDuration, fmtTime } from "../lib/format";
import { usePoll } from "../lib/hooks";
import type {
  AccountConfigView,
  AccountUpstreamData,
  DiagnosticsResponse,
  NapCatLoginData,
  NapCatResult,
  QQAnswerMissedResponse,
  QQMissedItemView,
  QQMissedResponse,
  QQSendResponse,
  QQStateData,
  Upstream,
  WeChatConfigUpstreamData,
  WeChatConfigView,
  WeChatGroupReplyMode,
  WeChatGroupReplyStrategy,
  WeChatGroupsData,
  WeChatGroupView,
  WeChatReconnectData,
  WeChatStateData,
} from "../types";

/** 与后端 account.ts 对齐的上限。 */
const HISTORY_MAX = 50;
const RETENTION_MAX = 90;
const PUSH_TARGETS_MAX = 20;

/** 与后端 routes/wechat.ts（及微信侧 config.ts）对齐的上限。 */
const WECHAT_GROUPS_MAX = 50;
const WECHAT_TRIGGERS_MAX = 10;
const WECHAT_HISTORY_MAX = 50;
const WECHAT_WINDOW_MIN = 1_000;
const WECHAT_WINDOW_MAX = 600_000;
const WECHAT_REPLY_MAX = 20;
/** 窗口几何上限，与后端 routes/wechat.ts / 微信侧 config.ts 对齐；位置允许负值（多显示器在左/上方）。 */
const WECHAT_WINDOW_POS_MIN = -10_000;
const WECHAT_WINDOW_POS_MAX = 10_000;
const WECHAT_WINDOW_SIZE_MIN = 200;
const WECHAT_WINDOW_SIZE_MAX = 8_000;
/** 与微信侧 config.ts 的 DEFAULT_WINDOW_* 对齐：配置没写时的初值。 */
const WECHAT_WINDOW_DEFAULT = { x: 80, y: 40, w: 1180, h: 980 };
/** 微信侧的占位主人 wxid：真配置没填时就是它，拿它发消息只会白发一次。 */
const WECHAT_OWNER_PLACEHOLDER = "wxid_owner0001";
/** 群回复方式 / 策略的中文标签（「当前 before」展示用）。 */
const GROUP_REPLY_MODE_LABEL: Record<WeChatGroupReplyMode, string> = {
  quote: "引用",
  at: "@",
  text: "纯文本",
};
const GROUP_REPLY_STRATEGY_LABEL: Record<WeChatGroupReplyStrategy, string> = {
  monitor: "监听打分",
  all: "全回复",
  mention: "点名",
};

/** 与后端 routes/qq-messages.ts 对齐的发消息上限。 */
const QQ_RECIPIENTS_MAX = 20;
const QQ_TEXT_MAX = 2_000;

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
  agentTimeoutMinutes: string;
}

/** 单轮超时的合法区间（分钟），与后端 routes/account.ts 的 60000–3600000 毫秒对齐。 */
const AGENT_TIMEOUT_MIN = 1;
const AGENT_TIMEOUT_MAX = 60;

function formOf(config: AccountConfigView | undefined): FormState {
  return {
    ownerQQ: config?.ownerQQ ? String(config.ownerQQ) : "",
    groups: (config?.groups ?? []).join(", "),
    biliPushEnabled: config?.biliPushEnabled !== false,
    biliPushTargets: (config?.biliPushTargets ?? []).join(", "),
    historyMaxMessages: config?.historyMaxMessages ? String(config.historyMaxMessages) : "12",
    retentionDays: config?.retentionDays ? String(config.retentionDays) : "10",
    agentTimeoutMinutes: config?.agentTimeoutMs
      ? String(Math.round(config.agentTimeoutMs / 60_000))
      : "15",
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

/** 窗口位置：整数，允许负值（多显示器在左/上方时 x、y 可为负）。 */
function parseWindowPos(raw: string, label: string, min: number, max: number): number {
  if (!/^-?\d+$/.test(raw.trim())) throw new Error(`${label}必须是整数`);
  const value = Number(raw.trim());
  if (value < min || value > max) throw new Error(`${label}必须在 ${min}–${max} 之间`);
  return value;
}

/** 逗号 / 中文逗号 / 空格 / 换行分隔的字符串 → 去空去重数组（群 id、触发词都用它）。 */
function parseList(raw: string): string[] {
  return [...new Set(raw.split(/[\s,，]+/).map((item) => item.trim()).filter(Boolean))];
}

export function AccountView() {
  const account = usePoll(() => api<Upstream<AccountUpstreamData>>("GET", "/api/account"), 30_000);
  const qq = usePoll(() => api<Upstream<QQStateData>>("GET", "/api/qq/state"), 15_000);

  const upstream = account.data;
  const config = upstream?.data?.config;
  const configured = upstream?.configured !== false;

  const [form, setForm] = useState<FormState>(formOf(undefined));
  const [saveBusy, setSaveBusy] = useState(false);
  const [saveMsg, setSaveMsg] = useState<Msg | null>(null);
  // 「给主人留言」从 B 站页移回 QQ 页：它走的是 QQ 控制口，属于 QQ。
  const [ownerText, setOwnerText] = useState("");
  const [ownerSending, setOwnerSending] = useState(false);
  const [ownerMsg, setOwnerMsg] = useState<Msg | null>(null);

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
      const agentTimeoutMinutes = parseCount(
        form.agentTimeoutMinutes,
        "单轮超时（分钟）",
        AGENT_TIMEOUT_MIN,
        AGENT_TIMEOUT_MAX,
      );

      if (ownerQQ[0] !== config?.ownerQQ) patch.ownerQQ = ownerQQ[0];
      if (groups.join(",") !== (config?.groups ?? []).join(",")) patch.groups = groups;
      if (form.biliPushEnabled !== (config?.biliPushEnabled !== false)) patch.biliPushEnabled = form.biliPushEnabled;
      if (targets.join(",") !== (config?.biliPushTargets ?? []).join(",")) patch.biliPushTargets = targets;
      if (historyMaxMessages !== config?.historyMaxMessages) patch.historyMaxMessages = historyMaxMessages;
      if (retentionDays !== config?.retentionDays) patch.retentionDays = retentionDays;
      if (agentTimeoutMinutes * 60_000 !== config?.agentTimeoutMs) {
        patch.agentTimeoutMs = agentTimeoutMinutes * 60_000;
      }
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

  async function sendOwner() {
    const content = ownerText.trim();
    if (!content) {
      setOwnerMsg({ tone: "warn", text: "先写点什么再发" });
      return;
    }
    setOwnerSending(true);
    setOwnerMsg(null);
    try {
      const result = await api<Upstream>("POST", "/api/qq/send-owner", {
        body: { text: content },
        sudo: "给主人发一条私聊",
      });
      if (result.ok) {
        setOwnerText("");
        setOwnerMsg({ tone: "ok", text: "已发给主人（收件人由服务端按 ownerId 决定）" });
      } else {
        setOwnerMsg({
          tone: result.configured === false ? "warn" : "danger",
          text: result.error ?? `发送失败（上游 ${result.upstreamStatus ?? "-"}）`,
        });
      }
    } catch (err) {
      setOwnerMsg({ tone: "danger", text: errorText(err) });
    } finally {
      setOwnerSending(false);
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
            placeholder="例：10001"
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
          <div className="field field-inline">
            <span className="field-label">主人单轮上限（{AGENT_TIMEOUT_MIN}–{AGENT_TIMEOUT_MAX} 分钟）</span>
            <input
              className="input"
              inputMode="numeric"
              value={form.agentTimeoutMinutes}
              onChange={(event) => setForm({ ...form, agentTimeoutMinutes: event.target.value })}
            />
            <span className="field-hint">
              超时进程会被结束，并主动私聊告诉你「这轮没跑完、下面的回答没查证」。改完立即生效。
            </span>
          </div>
        </div>

        {config && (
          <div className="editor-head">
            <span className="muted small">
              当前（before）：主人 {config.ownerQQ ?? "-"} · 群 {(config.groups ?? []).join(",") || "无"} · 推送{" "}
              {config.biliPushEnabled === false ? "关" : "开"}{" "}
              {(config.biliPushTargets ?? []).length ? `额外 ${(config.biliPushTargets ?? []).join(",")}` : "（仅主人）"} · 历史{" "}
              {config.historyMaxMessages ?? "-"} · 保留 {config.retentionDays ?? "-"} 天 · 单轮{" "}
              {config.agentTimeoutMs ? Math.round(config.agentTimeoutMs / 60_000) : "-"} 分钟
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

      <Card title="给主人留言" sub="只发文本；收件人由服务端取 ownerId，面板不提供任意收件人">
        <div className="compose">
          <textarea
            className="textarea"
            rows={3}
            maxLength={QQ_TEXT_MAX}
            placeholder="想让它私聊提醒你什么"
            value={ownerText}
            onChange={(event) => setOwnerText(event.target.value)}
          />
          <div className="compose-foot">
            <span className="muted small">{ownerText.length}/{QQ_TEXT_MAX}</span>
            <ConfirmButton
              label="发送"
              confirmLabel="确认发给主人"
              variant="primary"
              confirmVariant="primary"
              disabled={ownerSending || !ownerText.trim()}
              onConfirm={() => void sendOwner()}
            />
          </div>
          {ownerMsg && <p className={`msg t-${ownerMsg.tone}`}>{ownerMsg.text}</p>}
        </div>
      </Card>

      <QqMessageCard />

      <QqMissedCard />

      <QqDiagnostics />
    </div>
  );
}

/* ---------- QQ 发消息 ---------- */

interface RecipientStatus {
  uid: number;
  ok: boolean;
  text: string;
}

/** 逗号 / 中文逗号 / 空格 / 换行分隔的 QQ 号 → 去重数组；非法抛中文错误。 */
function parseManualRecipients(raw: string): number[] {
  const out: number[] = [];
  for (const item of raw
    .split(/[\s,，]+/)
    .map((value) => value.trim())
    .filter(Boolean)) {
    if (!/^\d{1,20}$/.test(item)) throw new Error(`手动输入的收件人必须是纯数字 QQ 号，收到「${item}」`);
    const uid = Number(item);
    if (!out.includes(uid)) out.push(uid);
  }
  return out;
}

/** 从上游返回里尽量读出每个收件人的状态；读不到就返回 null（只显示总数）。 */
function recipientStatuses(data: QQSendResponse | null, to: number[]): RecipientStatus[] | null {
  const results = Array.isArray(data?.results) ? data.results : [];
  if (results.length) {
    return results
      .map((row): RecipientStatus | null => {
        const uid = Number(row.uid ?? row.to);
        if (!Number.isInteger(uid) || uid <= 0) return null;
        const ok = row.ok !== false && row.delivered !== false && row.status !== "failed";
        return { uid, ok, text: ok ? "已发送" : String(row.error ?? row.detail ?? "发送失败") };
      })
      .filter((row): row is RecipientStatus => row !== null);
  }
  const failed = Array.isArray(data?.failed) ? data.failed : [];
  if (failed.length) {
    const reasons = new Map<number, string>();
    for (const row of failed) {
      const uid = Number(row.uid ?? row.to);
      if (Number.isInteger(uid) && uid > 0) reasons.set(uid, String(row.error ?? row.detail ?? "发送失败"));
    }
    return to.map((uid) => {
      const reason = reasons.get(uid);
      return reason === undefined ? { uid, ok: true, text: "已发送" } : { uid, ok: false, text: reason };
    });
  }
  return null;
}

/** 发消息：多选收件人（主人 + 记忆里出现过的私聊号）+ 手动输入，正文 ≤2000 字。 */
function QqMessageCard() {
  const contacts = usePoll(() => qqContacts(), 60_000);
  const envelope = contacts.data;
  const configured = envelope?.configured !== false;
  const ownerQQ = envelope?.ownerQQ ?? null;
  const others = (envelope?.contacts ?? []).filter((item) => item.uid !== ownerQQ);

  const [picked, setPicked] = useState<number[]>([]);
  const [includeOwner, setIncludeOwner] = useState(true);
  const [manual, setManual] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Msg | null>(null);
  const [statuses, setStatuses] = useState<RecipientStatus[] | null>(null);

  function toggle(uid: number) {
    setPicked((prev) => (prev.includes(uid) ? prev.filter((item) => item !== uid) : [...prev, uid]));
  }

  async function send() {
    setMsg(null);
    setStatuses(null);
    let to: number[];
    try {
      to = [...(includeOwner && ownerQQ !== null ? [ownerQQ] : []), ...picked, ...parseManualRecipients(manual)];
      to = [...new Set(to)];
      if (!to.length) throw new Error("至少选一个收件人（或手动输入 QQ 号）");
      if (to.length > QQ_RECIPIENTS_MAX) throw new Error(`一次最多发给 ${QQ_RECIPIENTS_MAX} 个收件人`);
    } catch (err) {
      setMsg({ tone: "warn", text: errorText(err) });
      return;
    }
    const content = text.trim();
    if (!content) {
      setMsg({ tone: "warn", text: "消息内容不能为空" });
      return;
    }
    if (content.length > QQ_TEXT_MAX) {
      setMsg({ tone: "warn", text: `消息超过 ${QQ_TEXT_MAX} 字上限` });
      return;
    }

    setBusy(true);
    try {
      const result = await qqSend(to, content);
      const rows = recipientStatuses(result, to);
      if (result.ok === false) {
        setStatuses(rows);
        setMsg({
          tone: result.configured === false ? "warn" : "danger",
          text: result.error ?? "一条都没发出去：QQ 侧可能没有在线连接，稍后再试。",
        });
        return;
      }
      const explicit = Number(result.sent ?? result.delivered);
      const okCount = Number.isFinite(explicit) ? explicit : rows ? rows.filter((row) => row.ok).length : to.length;
      setStatuses(rows);
      setMsg({ tone: "ok", text: `已发给 ${okCount} 人。` });
      setText("");
    } catch (err) {
      if (err instanceof ApiError && err.status === 403 && /允许名单|白名单|not\s+in|not\s+allowed/i.test(err.message)) {
        setMsg({ tone: "danger", text: "这个号不在允许名单：QQ 控制口只给主人或白名单里的号发私聊，换一个收件人再试。" });
      } else {
        setMsg({ tone: "danger", text: errorText(err) });
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      title="发消息"
      sub="给主人或会话里出现过的 QQ 号发一条私聊；发送要二次密码，审计只记收件人与成败（不记正文）"
      actions={
        <Btn className="btn-sm" onClick={() => void contacts.refresh()} disabled={contacts.loading}>
          {contacts.loading ? "读取中…" : "刷新收件人"}
        </Btn>
      }
    >
      {envelope && !configured && (
        <Notice tone="warn" title="QQ 控制口未配置">
          {envelope.error ?? "面板没有 DAFEIYU_QQ_CONTROL_TOKEN"}。在启动面板的环境里补上同名变量并重启面板，才能发消息。
        </Notice>
      )}
      {contacts.error && <p className="error-text">{contacts.error}</p>}

      <div className="field">
        <span className="field-label">收件人（可多选，默认勾选主人）</span>
        <div className="chips">
          <button
            type="button"
            className={`chip${includeOwner ? " chip-active" : ""}`}
            onClick={() => setIncludeOwner((prev) => !prev)}
            disabled={ownerQQ === null}
          >
            <span>主人</span>
            <span className="chip-hint">{ownerQQ ?? "未取到"}</span>
          </button>
          {others.map((item) => (
            <button
              key={item.uid}
              type="button"
              className={`chip${picked.includes(item.uid) ? " chip-active" : ""}`}
              onClick={() => toggle(item.uid)}
            >
              <span>{item.label || `QQ ${item.uid}`}</span>
              {item.label && <span className="chip-hint">{item.uid}</span>}
            </button>
          ))}
        </div>
        {!contacts.loading && configured && ownerQQ === null && (
          <span className="field-hint">没读到主人 QQ 号（控制口状态不可达）；可先手填，状态恢复后刷新即可自动带上。</span>
        )}
        {envelope && others.length === 0 && (
          <span className="field-hint">记忆目录里还没有其他私聊会话，可直接在下面手动输入 QQ 号。</span>
        )}
      </div>

      <div className="field">
        <span className="field-label">手动输入 QQ 号（可多个，逗号 / 空格分隔）</span>
        <input
          className="input"
          inputMode="numeric"
          placeholder="例：10002, 10003"
          value={manual}
          onChange={(event) => setManual(event.target.value)}
        />
        <span className="field-hint">与上面的勾选合并去重，一次最多 {QQ_RECIPIENTS_MAX} 个收件人。</span>
      </div>

      <div className="field">
        <span className="field-label">消息内容（≤{QQ_TEXT_MAX} 字）</span>
        <textarea
          className="textarea"
          rows={4}
          maxLength={QQ_TEXT_MAX}
          placeholder="例：面板这边一切正常，晚点回来。"
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
        <span className="field-hint">
          {text.length}/{QQ_TEXT_MAX} · 发出去就是一条普通 QQ 私聊。
        </span>
      </div>

      <div className="toolbar">
        <Btn variant="primary" onClick={() => void send()} disabled={busy || !configured}>
          {busy ? "发送中…" : "发送"}
        </Btn>
      </div>
      {msg && <p className={`msg t-${msg.tone}`}>{msg.text}</p>}
      {statuses && statuses.length > 0 && (
        <ul className="memory-segments">
          {statuses.map((row) => (
            <li key={row.uid}>
              <span className={`small ${row.ok ? "t-ok" : "t-danger"}`}>
                {row.uid}：{row.text}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

/* ---------- 漏回消息（QQ 控制口 /internal/missed） ---------- */

/** 上游可能把 items 放顶层，也可能包在 data 里；两种都认，取不到就是空列表。 */
function missedItemsOf(envelope: QQMissedResponse | null): QQMissedItemView[] {
  if (!envelope) return [];
  if (Array.isArray(envelope.items)) return envelope.items;
  const nested = envelope.data?.items;
  return Array.isArray(nested) ? nested : [];
}

/** 漏回消息时间：ISO 字符串或秒 / 毫秒时间戳，坏值显示「-」。 */
function fmtMissedAt(at: unknown): string {
  if (typeof at === "string") {
    const text = at.trim();
    if (!text) return "-";
    if (/^\d+$/.test(text)) return fmtTime(new Date(Number(text)).toISOString());
    return fmtTime(text);
  }
  if (typeof at === "number" && Number.isFinite(at) && at > 0) {
    return fmtTime(new Date(at > 1e12 ? at : at * 1_000).toISOString());
  }
  return "-";
}

/** 漏回消息摘要：上游可能用 text / preview / content 任一字段，长文截断展示。 */
function summarizeMissed(item: QQMissedItemView): string {
  const raw = item.preview ?? item.text ?? item.content;
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return "（内容摘要不可用）";
  return text.length > 120 ? `${text.slice(0, 120)}…` : text;
}

/**
 * 最近 12 小时的漏回消息：只读列表 + 整批补答（一次最多 2 条）。
 * 补答会让机器人真的回复，所以走 sudo（复用全局二次密码弹窗）。
 * 从「对话」页移到 QQ 页：漏回是 QQ 通道自己的事，不该混在跨通道的会话页里。
 */
function QqMissedCard() {
  const poll = usePoll(() => qqMissed(12), 30_000);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: Tone; text: string } | null>(null);

  const envelope = poll.data;
  const items = missedItemsOf(envelope);
  const configured = envelope?.configured !== false;
  const unreachable = envelope ? envelope.reachable === false && envelope.configured !== false : false;

  async function answer() {
    setBusy(true);
    setMsg(null);
    try {
      const result: QQAnswerMissedResponse = await qqAnswerMissed(2);
      if (result.ok === false) {
        setMsg({
          tone: result.configured === false ? "warn" : "danger",
          text: result.error ?? "补答失败",
        });
        return;
      }
      const answered = Number(result.answered ?? result.sent ?? result.count);
      const skipped = Number(result.skipped);
      const skipNote = Number.isFinite(skipped) && skipped > 0 ? `另有 ${skipped} 条这次没补（限流或没发出去）。` : "";
      setMsg({
        tone: "ok",
        text:
          (Number.isFinite(answered) && answered > 0 ? `已自动补答 ${answered} 条。` : "已触发补答（每次最多 2 条）。") + skipNote,
      });
      await poll.refresh();
    } catch (err) {
      setMsg({ tone: "danger", text: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      title="漏回消息"
      sub="最近 12 小时收到、但机器人没回的私聊；补答会自动回复，每次最多 2 条，需要二次密码"
      actions={
        <div className="chips">
          <Btn className="btn-sm" onClick={() => void poll.refresh()} disabled={poll.loading}>
            {poll.loading ? "读取中…" : "刷新"}
          </Btn>
          <Btn
            className="btn-sm"
            variant="primary"
            onClick={() => void answer()}
            disabled={busy || !configured || items.length === 0}
          >
            {busy ? "补答中…" : "补答（最多 2 条）"}
          </Btn>
        </div>
      }
    >
      {envelope && !configured && (
        <Notice tone="warn" title="QQ 控制口未配置">
          {envelope.error ?? "面板没有 DAFEIYU_QQ_CONTROL_TOKEN"}。在启动面板的环境里补上同名变量并重启面板，才能读漏回。
        </Notice>
      )}
      {unreachable && (
        <Notice tone="warn" title="读不到漏回消息">
          {envelope?.error ?? "QQ 控制口不可达"}。修好连接后点「刷新」。
        </Notice>
      )}
      {envelope && !unreachable && configured && envelope.ok === false && (
        <Notice tone="danger" title="控制口暂时给不出漏回列表">
          {envelope.error ?? `上游返回 ${envelope.upstreamStatus ?? "-"}`}
        </Notice>
      )}
      {poll.error && <p className="error-text">{poll.error}</p>}
      {!envelope && !poll.error && <p className="muted">读取中…</p>}
      {envelope && !unreachable && configured && envelope.ok !== false && items.length === 0 && (
        <Empty>最近 12 小时没有漏回</Empty>
      )}
      {items.length > 0 && (
        <ul className="memory-segments">
          {items.map((item, index) => (
            <li key={`${String(item.uid ?? "-")}-${index}`}>
              <span className="muted small">
                QQ {String(item.uid ?? "-")} · {fmtMissedAt(item.at)}
              </span>
              <p className="memory-text">{summarizeMissed(item)}</p>
            </li>
          ))}
        </ul>
      )}
      {items.length > 0 && (
        <p className="muted small">补答会让机器人对上面这些消息按自己的语气回复，每次最多补 2 条。</p>
      )}
      {msg && <p className={`msg t-${msg.tone}`}>{msg.text}</p>}
    </Card>
  );
}

/* ---------- 微信连接与重连（对齐 QQ 一键重登的口径） ---------- */

export function WeChatConnection() {
  const state = usePoll(() => api<Upstream<WeChatStateData>>("GET", "/api/wechat/state"), 12_000);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Msg | null>(null);

  const envelope = state.data;
  const configured = envelope?.configured !== false;
  const data = envelope?.data;

  async function reconnect() {
    setBusy(true);
    setMsg(null);
    try {
      const result = await api<Upstream<WeChatReconnectData>>("POST", "/api/wechat/reconnect", {
        sudo: "重连微信通道（探活 sidecar / 重启监听）",
      });
      if (result.ok) {
        const online = result.data?.online;
        setMsg({
          tone: "ok",
          text: online
            ? "已重新探活并确认在线。"
            : "已重新探活、必要时已重启监听；当前仍显示离线——sidecar 可达时，先看「微信客户端」是不是没在跑，证据在下面。",
        });
      } else {
        setMsg({
          tone: result.configured === false ? "warn" : "danger",
          text: result.error ?? `重连失败（上游 ${result.upstreamStatus ?? "-"}）`,
        });
      }
      await state.refresh();
    } catch (err) {
      setMsg({ tone: "danger", text: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      title="微信连接与重连"
      sub="和 QQ 同口径：掉线只展示证据，重连由你手动点（要二次密码）"
      actions={
        <Btn className="btn-sm" onClick={() => void state.refresh()} disabled={state.loading}>
          刷新
        </Btn>
      }
    >
      {envelope && !configured && (
        <Notice tone="warn" title="微信控制口未配置">
          {envelope.error ?? "面板没有 DAFEIYU_WECHAT_CONTROL_TOKEN"}。在启动面板的环境里补上同名变量后重启面板，才能读状态 /
          重连。
        </Notice>
      )}
      {envelope && configured && !envelope.ok && (
        <Notice tone="danger" title="微信控制口连不上">
          {envelope.reachable ? `上游返回 ${envelope.upstreamStatus ?? "-"}` : envelope.error ?? "连接失败"}
          。
        </Notice>
      )}
      {state.error && <p className="error-text">{state.error}</p>}
      {!envelope && !state.error && <p className="muted">读取中…</p>}
      {data && (
        <div className="stat-row">
          <Stat label="连接状态" value={data.online ? "在线" : "离线"} tone={data.online ? "ok" : "warn"} />
          <Stat
            label="sidecar"
            value={data.sidecarReachable ? "可达" : "探活失败"}
            tone={data.sidecarReachable ? "ok" : "warn"}
          />
          <Stat
            label="微信客户端"
            value={data.clientAlive ? "在跑" : "没在跑"}
            tone={data.clientAlive ? "ok" : "warn"}
          />
          <Stat
            label="监听线程"
            value={data.listenerRunning ? "运行中" : "已停"}
            tone={data.listenerRunning && data.clientAlive ? "ok" : "warn"}
          />
          <Stat
            label="待发消息"
            value={`${data.pendingIngest ?? 0} 条`}
            tone={(data.pendingIngest ?? 0) > 0 ? "warn" : "ok"}
          />
          <Stat
            label="已丢弃"
            value={`${data.droppedIngest ?? 0} 条`}
            tone={(data.droppedIngest ?? 0) > 0 ? "warn" : "ok"}
          />
          <Stat label="离线时长" value={fmtDuration(data.offlineMs)} />
          <Stat label="最后在线" value={fmtTime(data.lastOnlineAt)} />
          <Stat label="最后探针" value={fmtTime(data.lastHealthAt)} />
        </div>
      )}
      {data && data.clientAlive === false && (
        <p className="muted small">
          微信客户端没在跑（sidecar 报：{data.sidecarError || "未找到微信主窗口"}）。通道的「在线」看的是客户端在不在，
          不是 sidecar 活着就算；启动并登录微信后再点「重新连接」。
        </p>
      )}

      <div className="toolbar">
        <ConfirmButton
          label="重新连接"
          confirmLabel="确认重连（要二次密码）"
          variant="primary"
          confirmVariant="primary"
          disabled={busy || !configured}
          onConfirm={() => void reconnect()}
        />
      </div>
      {msg && <p className={`msg t-${msg.tone}`}>{msg.text}</p>}
      <p className="muted small">
        重连会重新探活 sidecar，通道开启且探活成功时再重启监听线程；不会替你重启微信客户端，也不自动重连（掉线只展示证据）。
      </p>
    </Card>
  );
}

/* ---------- 微信通道配置 ---------- */

interface WeChatFormState {
  enabled: boolean;
  ownerWxid: string;
  ownerAlias: string;
  groups: string;
  groupTriggers: string;
  groupReplyWindowMs: string;
  groupReplyMax: string;
  groupReplyMode: WeChatGroupReplyMode;
  groupReplyStrategy: WeChatGroupReplyStrategy;
  historyMaxMessages: string;
  windowX: string;
  windowY: string;
  windowWidth: string;
  windowHeight: string;
}

function formOfWeChat(config: WeChatConfigView | undefined): WeChatFormState {
  return {
    enabled: config?.enabled !== false,
    ownerWxid: config?.ownerWxid ?? "",
    ownerAlias: config?.ownerAlias ?? "",
    groups: (config?.groups ?? []).join(", "),
    groupTriggers: (config?.groupTriggers ?? []).join(", "),
    groupReplyWindowMs: config?.groupReplyWindowMs ? String(config.groupReplyWindowMs) : "60000",
    groupReplyMax: config?.groupReplyMax ? String(config.groupReplyMax) : "2",
    groupReplyMode: config?.groupReplyMode ?? "quote",
    groupReplyStrategy: config?.groupReplyStrategy ?? "monitor",
    historyMaxMessages: config?.historyMaxMessages ? String(config.historyMaxMessages) : "12",
    windowX: String(config?.windowX ?? WECHAT_WINDOW_DEFAULT.x),
    windowY: String(config?.windowY ?? WECHAT_WINDOW_DEFAULT.y),
    windowWidth: String(config?.windowWidth ?? WECHAT_WINDOW_DEFAULT.w),
    windowHeight: String(config?.windowHeight ?? WECHAT_WINDOW_DEFAULT.h),
  };
}

export function WeChatConfigCard() {
  const poll = usePoll(() => api<Upstream<WeChatConfigUpstreamData>>("GET", "/api/wechat/config"), 30_000);

  const envelope = poll.data;
  const config = envelope?.data?.config;
  const configured = envelope?.configured !== false;

  const [form, setForm] = useState<WeChatFormState>(formOfWeChat(undefined));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Msg | null>(null);
  /** 全部群列表（「加载所有群」拉到）；勾选态与手动输入分开维护。 */
  const [groupsList, setGroupsList] = useState<WeChatGroupView[]>([]);
  const [selectedGroupIds, setSelectedGroupIds] = useState<Set<string>>(new Set());
  const [groupsLoading, setGroupsLoading] = useState(false);
  const [groupsError, setGroupsError] = useState<string | null>(null);

  // 拉到 before 后初始化表单（只在配置真正变化时重置，免得冲掉正在编辑的内容）。
  const configKey = config ? JSON.stringify(config) : "";
  useEffect(() => {
    if (config) setForm(formOfWeChat(config));
  }, [configKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // 配置变化后重算勾选态：按 id 或群名命中当前白名单即勾选（仅在已加载群列表时）。
  useEffect(() => {
    if (!config || !groupsList.length) return;
    const cfg = config.groups ?? [];
    setSelectedGroupIds(
      new Set(groupsList.filter((g) => cfg.includes(g.id) || cfg.includes(g.name)).map((g) => g.id)),
    );
  }, [configKey, groupsList]); // eslint-disable-line react-hooks/exhaustive-deps

  /** 拉全部群列表（只读，不弹二次密码），并据此初始化勾选态。 */
  async function loadGroups() {
    setGroupsLoading(true);
    setGroupsError(null);
    try {
      const result = await api<Upstream<WeChatGroupsData>>("GET", "/api/wechat/groups");
      if (result.ok && result.data?.groups) {
        const list = result.data.groups;
        setGroupsList(list);
        const cfg = config?.groups ?? [];
        setSelectedGroupIds(
          new Set(list.filter((g) => cfg.includes(g.id) || cfg.includes(g.name)).map((g) => g.id)),
        );
      } else {
        setGroupsError(result.error ?? `读取失败（上游 ${result.upstreamStatus ?? "-"}）`);
      }
    } catch (err) {
      setGroupsError(errorText(err));
    } finally {
      setGroupsLoading(false);
    }
  }

  function toggleGroup(id: string) {
    setSelectedGroupIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  /** 还原表单与勾选态到当前配置（「还原为当前值」按钮）。 */
  function resetForm() {
    setForm(formOfWeChat(config));
    if (config && groupsList.length) {
      const cfg = config.groups ?? [];
      setSelectedGroupIds(
        new Set(groupsList.filter((g) => cfg.includes(g.id) || cfg.includes(g.name)).map((g) => g.id)),
      );
    }
  }

  async function save() {
    setMsg(null);
    let patch: Record<string, unknown>;
    try {
      if (!config) throw new Error("还没读到微信侧当前配置，先点「重新读取」再改");
      patch = {};
      const ownerWxid = form.ownerWxid.trim();
      if (!ownerWxid) throw new Error("主人 wxid 不能为空");
      if (ownerWxid === WECHAT_OWNER_PLACEHOLDER) throw new Error("主人 wxid 还是占位值，先填真实 wxid 再保存");
      const ownerAlias = form.ownerAlias.trim();
      if (!ownerAlias) throw new Error("主人别名不能为空（微信侧空值会被忽略，等于没改）");
      const manual = parseList(form.groups);
      const groups = [...new Set([...selectedGroupIds, ...manual])];
      if (groups.length > WECHAT_GROUPS_MAX) throw new Error(`群白名单最多 ${WECHAT_GROUPS_MAX} 个`);
      const triggers = parseList(form.groupTriggers);
      if (!triggers.length) throw new Error("群触发前缀不能为空（微信侧会回落到内置默认值）");
      if (triggers.length > WECHAT_TRIGGERS_MAX) throw new Error(`群触发前缀最多 ${WECHAT_TRIGGERS_MAX} 个`);
      const windowMs = parseCount(form.groupReplyWindowMs, "群限流窗口（毫秒）", WECHAT_WINDOW_MIN, WECHAT_WINDOW_MAX);
      const replyMax = parseCount(form.groupReplyMax, "群限流窗口内回复上限", 1, WECHAT_REPLY_MAX);
      const historyMaxMessages = parseCount(form.historyMaxMessages, "历史回放条数", 1, WECHAT_HISTORY_MAX);
      const windowX = parseWindowPos(form.windowX, "窗口 X", WECHAT_WINDOW_POS_MIN, WECHAT_WINDOW_POS_MAX);
      const windowY = parseWindowPos(form.windowY, "窗口 Y", WECHAT_WINDOW_POS_MIN, WECHAT_WINDOW_POS_MAX);
      const windowWidth = parseCount(form.windowWidth, "窗口宽度", WECHAT_WINDOW_SIZE_MIN, WECHAT_WINDOW_SIZE_MAX);
      const windowHeight = parseCount(form.windowHeight, "窗口高度", WECHAT_WINDOW_SIZE_MIN, WECHAT_WINDOW_SIZE_MAX);

      if (form.enabled !== (config.enabled !== false)) patch.enabled = form.enabled;
      if (ownerWxid !== (config.ownerWxid ?? "")) patch.ownerWxid = ownerWxid;
      if (ownerAlias !== (config.ownerAlias ?? "")) patch.ownerAlias = ownerAlias;
      if (groups.join(",") !== (config.groups ?? []).join(",")) patch.groups = groups;
      if (triggers.join(",") !== (config.groupTriggers ?? []).join(",")) patch.groupTriggers = triggers;
      if (windowMs !== config.groupReplyWindowMs) patch.groupReplyWindowMs = windowMs;
      if (replyMax !== config.groupReplyMax) patch.groupReplyMax = replyMax;
      if (form.groupReplyMode !== (config.groupReplyMode ?? "quote")) patch.groupReplyMode = form.groupReplyMode;
      if (form.groupReplyStrategy !== (config.groupReplyStrategy ?? "monitor")) {
        patch.groupReplyStrategy = form.groupReplyStrategy;
      }
      if (historyMaxMessages !== config.historyMaxMessages) patch.historyMaxMessages = historyMaxMessages;
      if (windowX !== (config.windowX ?? WECHAT_WINDOW_DEFAULT.x)) patch.windowX = windowX;
      if (windowY !== (config.windowY ?? WECHAT_WINDOW_DEFAULT.y)) patch.windowY = windowY;
      if (windowWidth !== (config.windowWidth ?? WECHAT_WINDOW_DEFAULT.w)) patch.windowWidth = windowWidth;
      if (windowHeight !== (config.windowHeight ?? WECHAT_WINDOW_DEFAULT.h)) patch.windowHeight = windowHeight;
    } catch (err) {
      setMsg({ tone: "warn", text: errorText(err) });
      return;
    }

    if (!Object.keys(patch).length) {
      setMsg({ tone: "info", text: "没有改动。" });
      return;
    }

    setBusy(true);
    try {
      const result = await api<Upstream<WeChatConfigUpstreamData>>("POST", "/api/wechat/config", {
        body: patch,
        sudo: `改微信通道配置（${Object.keys(patch).join(" / ")}）`,
      });
      if (result.ok) {
        setMsg({ tone: "ok", text: `已保存：${Object.keys(patch).join(" / ")}。微信侧已重载配置（改端口类需重启进程）。` });
      } else {
        setMsg({
          tone: result.configured === false ? "warn" : "danger",
          text: result.error ?? `保存失败（上游 ${result.upstreamStatus ?? "-"}）`,
        });
      }
      await poll.refresh();
    } catch (err) {
      setMsg({ tone: "danger", text: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  /** 按当前配置几何把微信窗口挪回去并置前（不改配置，窗口被手动挪走时一键归位）。 */
  async function applyWindowNow() {
    setMsg(null);
    setBusy(true);
    try {
      const result = await api<Upstream<{ rect?: number[] }>>("POST", "/api/wechat/window", {
        sudo: "重新定位微信窗口到配置位置",
      });
      if (result.ok) {
        const rect = result.data?.rect;
        setMsg({
          tone: "ok",
          text: rect ? `已按配置定位微信窗口：(${rect[0]}, ${rect[1]}) ${rect[2]}x${rect[3]}。` : "已按配置定位微信窗口。",
        });
      } else {
        setMsg({
          tone: result.configured === false ? "warn" : "danger",
          text: result.error ?? `定位失败（上游 ${result.upstreamStatus ?? "-"}）`,
        });
      }
    } catch (err) {
      setMsg({ tone: "danger", text: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      title="微信通道配置"
      sub="真源是微信进程的 data/wechat/config.json；这里改的部分会被微信侧立即重载，端口类只在启动时读。保存要二次密码"
      actions={
        <Btn className="btn-sm" onClick={() => void poll.refresh()} disabled={poll.loading}>
          重新读取
        </Btn>
      }
    >
      {envelope && !configured && (
        <Notice tone="warn" title="微信控制口未配置">
          {envelope.error ?? "面板没有 DAFEIYU_WECHAT_CONTROL_TOKEN"}。在启动面板的环境里补上同名变量后重启面板，才能读写微信通道配置。
        </Notice>
      )}
      {envelope && configured && !envelope.ok && (
        <Notice tone="danger" title="微信控制口连不上">
          {envelope.reachable ? `上游返回 ${envelope.upstreamStatus ?? "-"}` : envelope.error ?? "连接失败"}
          。
        </Notice>
      )}
      {poll.error && <p className="error-text">{poll.error}</p>}
      {!envelope && !poll.error && <p className="muted">读取中…</p>}

      <div className="field">
        <label className="checkbox-line">
          <input
            type="checkbox"
            checked={form.enabled}
            onChange={(event) => setForm({ ...form, enabled: event.target.checked })}
          />
          <span>开启微信通道</span>
        </label>
        <span className="field-hint">关闭后不起监听线程、不响应任何消息（进程仍在跑，控制口仍可读状态）。</span>
      </div>

      <div className="form-row">
        <div className="field field-inline">
          <span className="field-label">主人 wxid（唯一，可用完整工具集）</span>
          <input
            className="input"
            placeholder="例：wxid_xxxxxxxx"
            value={form.ownerWxid}
            onChange={(event) => setForm({ ...form, ownerWxid: event.target.value })}
          />
          <span className="field-hint">只允许这位用工具与命令；其他人只有受限回复。</span>
        </div>
        <div className="field field-inline">
          <span className="field-label">主人别名（仅日志与文档用）</span>
          <input
            className="input"
            value={form.ownerAlias}
            onChange={(event) => setForm({ ...form, ownerAlias: event.target.value })}
          />
        </div>
      </div>

      <div className="field">
        <span className="field-label">群白名单（勾选群，或手动填群名 / 群 id）</span>
        <div className="toolbar">
          <Btn className="btn-sm" onClick={() => void loadGroups()} disabled={groupsLoading || !configured}>
            {groupsLoading ? "读取中…" : "加载所有群"}
          </Btn>
        </div>
        {groupsError && <p className="error-text small">{groupsError}</p>}
        {groupsList.length > 0 && (
          <div className="chips">
            {groupsList.map((g) => {
              const checked = selectedGroupIds.has(g.id);
              return (
                <label key={g.id} className="checkbox-line">
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleGroup(g.id)}
                  />
                  <span>{g.name}</span>
                  <span className="chip-hint">{g.id}</span>
                </label>
              );
            })}
          </div>
        )}
        <input
          className="input"
          placeholder="手动补填群名或群 id，逗号 / 空格分隔（与勾选合并）"
          value={form.groups}
          onChange={(event) => setForm({ ...form, groups: event.target.value })}
        />
        <span className="field-hint">
          勾选的群按 id 写入；手动输入支持群名或群 id，保存时合并去重。留空 = 不响应任何群（最多 {WECHAT_GROUPS_MAX} 个）。
        </span>
      </div>

      <div className="form-row">
        <div className="field field-inline">
          <span className="field-label">群回复方式</span>
          <select
            className="input"
            value={form.groupReplyMode}
            onChange={(event) => setForm({ ...form, groupReplyMode: event.target.value as WeChatGroupReplyMode })}
          >
            <option value="quote">引用</option>
            <option value="at">@</option>
            <option value="text">纯文本</option>
          </select>
        </div>
        <div className="field field-inline">
          <span className="field-label">群回复策略</span>
          <select
            className="input"
            value={form.groupReplyStrategy}
            onChange={(event) => setForm({ ...form, groupReplyStrategy: event.target.value as WeChatGroupReplyStrategy })}
          >
            <option value="monitor">监听打分</option>
            <option value="all">全回复</option>
            <option value="mention">点名</option>
          </select>
        </div>
      </div>

      <div className="field">
        <span className="field-label">群触发前缀（最多 {WECHAT_TRIGGERS_MAX} 个）</span>
        <textarea
          className="textarea"
          rows={2}
          placeholder="例：大肥鱼, 肥鱼"
          value={form.groupTriggers}
          onChange={(event) => setForm({ ...form, groupTriggers: event.target.value })}
        />
        <span className="field-hint">白名单群内，只有以这些前缀开头的消息才会回；不能留空（留空会回落到内置默认值）。</span>
      </div>

      <div className="form-row">
        <div className="field field-inline">
          <span className="field-label">群限流窗口（毫秒，{WECHAT_WINDOW_MIN}–{WECHAT_WINDOW_MAX}）</span>
          <input
            className="input"
            inputMode="numeric"
            value={form.groupReplyWindowMs}
            onChange={(event) => setForm({ ...form, groupReplyWindowMs: event.target.value })}
          />
        </div>
        <div className="field field-inline">
          <span className="field-label">窗口内最多回复（1–{WECHAT_REPLY_MAX}）</span>
          <input
            className="input"
            inputMode="numeric"
            value={form.groupReplyMax}
            onChange={(event) => setForm({ ...form, groupReplyMax: event.target.value })}
          />
        </div>
        <div className="field field-inline">
          <span className="field-label">历史回放条数（1–{WECHAT_HISTORY_MAX}）</span>
          <input
            className="input"
            inputMode="numeric"
            value={form.historyMaxMessages}
            onChange={(event) => setForm({ ...form, historyMaxMessages: event.target.value })}
          />
        </div>
      </div>

      <div className="field">
        <span className="field-label">微信窗口位置与尺寸（屏幕像素；位置可负，多显示器在左/上方时用）</span>
        <div className="form-row">
          <div className="field field-inline">
            <span className="field-label">X（{WECHAT_WINDOW_POS_MIN}–{WECHAT_WINDOW_POS_MAX}）</span>
            <input
              className="input"
              inputMode="numeric"
              value={form.windowX}
              onChange={(event) => setForm({ ...form, windowX: event.target.value })}
            />
          </div>
          <div className="field field-inline">
            <span className="field-label">Y（{WECHAT_WINDOW_POS_MIN}–{WECHAT_WINDOW_POS_MAX}）</span>
            <input
              className="input"
              inputMode="numeric"
              value={form.windowY}
              onChange={(event) => setForm({ ...form, windowY: event.target.value })}
            />
          </div>
          <div className="field field-inline">
            <span className="field-label">宽（{WECHAT_WINDOW_SIZE_MIN}–{WECHAT_WINDOW_SIZE_MAX}）</span>
            <input
              className="input"
              inputMode="numeric"
              value={form.windowWidth}
              onChange={(event) => setForm({ ...form, windowWidth: event.target.value })}
            />
          </div>
          <div className="field field-inline">
            <span className="field-label">高（{WECHAT_WINDOW_SIZE_MIN}–{WECHAT_WINDOW_SIZE_MAX}）</span>
            <input
              className="input"
              inputMode="numeric"
              value={form.windowHeight}
              onChange={(event) => setForm({ ...form, windowHeight: event.target.value })}
            />
          </div>
        </div>
        <span className="field-hint">
          保存时若这几项有改动，微信侧会立刻把窗口挪到新位置；窗口被手动拖走后可点「按配置重新定位」一键归位。
          发送时窗口会短暂置前，发完自动收尾（取消置顶 + 还原被遮挡的窗口）。
        </span>
      </div>

      {config && (
        <div className="editor-head">
          <span className="muted small">
            当前（before）：{config.enabled === false ? "关" : "开"} · 主人 {config.ownerWxid ?? "-"}（
            {config.ownerAlias ?? "-"}） · 群 {(config.groups ?? []).join(",") || "无"} · 回复{" "}
            {GROUP_REPLY_MODE_LABEL[config.groupReplyMode ?? "quote"]}/
            {GROUP_REPLY_STRATEGY_LABEL[config.groupReplyStrategy ?? "monitor"]} · 触发{" "}
            {(config.groupTriggers ?? []).join("/") || "-"} · 限流 {config.groupReplyWindowMs ?? "-"}ms /{" "}
            {config.groupReplyMax ?? "-"} 条 · 历史 {config.historyMaxMessages ?? "-"} · 窗口{" "}
            ({config.windowX ?? WECHAT_WINDOW_DEFAULT.x},{config.windowY ?? WECHAT_WINDOW_DEFAULT.y}){" "}
            {config.windowWidth ?? WECHAT_WINDOW_DEFAULT.w}x{config.windowHeight ?? WECHAT_WINDOW_DEFAULT.h} · 端口{" "}
            {config.sidecarPort ?? "-"}/{config.controlPort ?? "-"}
          </span>
        </div>
      )}

      <div className="toolbar">
        <ConfirmButton
          label="保存改动"
          confirmLabel="确认保存（要二次密码）"
          variant="primary"
          confirmVariant="primary"
          disabled={busy || !configured}
          onConfirm={() => void save()}
        />
        <Btn onClick={resetForm} disabled={busy}>
          还原为当前值
        </Btn>
        <Btn onClick={() => void applyWindowNow()} disabled={busy || !configured}>
          按配置重新定位窗口
        </Btn>
      </div>
      {msg && <p className={`msg t-${msg.tone}`}>{msg.text}</p>}
    </Card>
  );
}

/* ---------- QQ 一键重登 ---------- */

export function QqRelogin() {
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
  const loginUnavailable = snapshot !== null && (!snapshot.configured || !snapshot.reachable);

  async function act(body: Record<string, unknown>, reason: string): Promise<NapCatResult<NapCatLoginData> | null> {
    setBusy(true);
    setMsg(null);
    try {
      const result = await api<NapCatResult<NapCatLoginData>>("POST", "/api/qq/login/start", { body, sudo: reason });
      setSnapshot(result);
      if (result.ok) {
        setPolling(true);
      } else {
        setMsg({ tone: result.reachable ? "warn" : "danger", text: result.error ?? result.message ?? `上游返回 ${result.upstreamStatus ?? "-"}` });
      }
      return result;
    } catch (err) {
      setMsg({ tone: "danger", text: errorText(err) });
      return null;
    } finally {
      setBusy(false);
    }
  }

  // 只读轮询不能触发 RefreshQRcode，否则用户扫码确认时二维码可能被替换。
  useEffect(() => {
    if (!polling || isLogin || loginUnavailable) return;
    let active = true;
    let timer: number;
    async function poll() {
      if (active && !document.hidden) await load();
      if (active) timer = window.setTimeout(() => void poll(), POLL_MS);
    }
    timer = window.setTimeout(() => void poll(), POLL_MS);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [polling, isLogin, loginUnavailable, load]);

  useEffect(() => {
    if (isLogin) {
      setPolling(false);
      setMsg({ tone: "ok", text: "已上线。" });
    }
  }, [isLogin]);

  return (
    <Card
      title="QQ 一键重登"
      sub="面板通过本机 NapCat WebUI 登录 QQ；发起登录需要二次密码"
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
      {snapshot?.configured && !snapshot.ok && !msg && (
        <Notice tone={snapshot.reachable ? "warn" : "danger"} title={snapshot.reachable ? "NapCat WebUI 返回错误" : "NapCat WebUI 连不上"}>
          {snapshot.error ?? snapshot.message ?? `上游返回 ${snapshot.upstreamStatus ?? "-"}`}。
          {!snapshot.reachable && "请先从大肥鱼启动入口拉起 NapCat；若仍失败，检查 logs/napcat.out.log。"}
        </Notice>
      )}
      {snapshot && (
        <div className="stat-row">
          <Stat label="登录态" value={!status ? "未知" : isLogin ? "已登录" : status.isOffline ? "离线" : "未登录"} tone={isLogin ? "ok" : "warn"} />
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
        <Btn variant="primary" onClick={() => void act({}, "获取 QQ 登录二维码")} disabled={busy || loginUnavailable || isLogin}>
          {qrcode ? "更换二维码" : "获取二维码"}
        </Btn>
        {!isLogin && !loginUnavailable && (polling || qrcode) && (
          <Btn className="btn-sm" onClick={() => setPolling((prev) => !prev)}>
            {polling ? "停止自动查询" : "自动查询登录状态"}
          </Btn>
        )}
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
            <p className="muted small">用手机 QQ 扫码并确认；过期后再手动更换二维码。</p>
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
