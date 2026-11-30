/**
 * 对话：我跟谁聊了什么、她记得什么？
 *
 * 左：会话列表（按会话键，来自 `data/memory/qq`）；右：该会话的记忆摘要 + 最近对话原文。
 * 下：语气设置——全局 / 该用户 / 该群 / 该群内单人（写面需二次密码）。
 */
import { useCallback, useEffect, useState } from "react";
import { api, errorText } from "../api";
import { Badge, Btn, Card, ConfirmButton, Empty, Notice, type Tone } from "../components/ui";
import { fmtTime } from "../lib/format";
import { usePoll } from "../lib/hooks";
import type {
  ConversationDetailResponse,
  ConversationScopeView,
  ConversationsResponse,
  GlobalStyleResponse,
  PresetDefaults,
  PresetName,
  SliderKey,
  StylePatch,
  StyleState,
  TargetStyleResponse,
} from "../types";

/** 毫秒时间戳 → 复用 ISO 格式化。 */
function fmtMs(at: number): string {
  if (!Number.isFinite(at) || at <= 0) return "-";
  return fmtTime(new Date(at).toISOString());
}

function labelOf(scope: ConversationScopeView): string {
  if (scope.groupId && scope.userId) return `群 ${scope.groupId} · 用户 ${scope.userId}`;
  if (scope.groupId) return `群 ${scope.groupId}`;
  if (scope.userId) return `私聊 · 用户 ${scope.userId}`;
  return "未知会话";
}

export function ConversationsView() {
  const list = usePoll(() => api<ConversationsResponse>("GET", "/api/conversations"), 20_000);
  const [key, setKey] = useState("");
  const [detail, setDetail] = useState<ConversationDetailResponse | null>(null);
  const [detailError, setDetailError] = useState("");
  const [detailBusy, setDetailBusy] = useState(false);

  const loadDetail = useCallback(async (target: string) => {
    setDetailBusy(true);
    setDetailError("");
    try {
      setDetail(await api<ConversationDetailResponse>("GET", `/api/conversations/${encodeURIComponent(target)}`));
    } catch (err) {
      setDetail(null);
      setDetailError(errorText(err));
    } finally {
      setDetailBusy(false);
    }
  }, []);

  useEffect(() => {
    if (!key) {
      setDetail(null);
      return;
    }
    void loadDetail(key);
  }, [key, loadDetail]);

  // 首次拿到列表时自动选最近一个会话。
  useEffect(() => {
    const first = list.data?.conversations[0]?.key;
    if (first && !key) setKey(first);
  }, [list.data, key]);

  const entries = list.data?.conversations ?? [];

  return (
    <div className="stack">
      {list.error && (
        <Notice tone="danger" title="读不到会话列表">
          {list.error}
        </Notice>
      )}
      {list.data && entries.length === 0 && (
        <Notice tone="info" title="还没有会话记录">
          记忆目录 `{list.data.dir}` 里没有逐字文件。QQ 侧收到消息后会按会话键落盘（逐字保留 7–10 天，摘要永久）。
        </Notice>
      )}

      <Card
        title="会话与记忆"
        sub="按会话键隔离，逐字保留 7–10 天、摘要永久；内容已脱敏，只读"
        actions={
          <Btn className="btn-sm" onClick={() => void list.refresh()} disabled={list.loading}>
            {list.loading ? "读取中…" : "刷新"}
          </Btn>
        }
      >
        <div className="archive">
          <div className="archive-side">
            <div className="archive-side-head">
              <span className="muted small">{list.data ? `${entries.length} 个会话` : "读取中…"}</span>
              {list.data?.truncated && <Badge tone="warn">仅前 200 个</Badge>}
            </div>
            {entries.length === 0 ? (
              <Empty>还没有会话</Empty>
            ) : (
              <div className="file-list">
                {entries.map((entry) => (
                  <button
                    key={entry.key}
                    type="button"
                    className={`file-item${entry.key === key ? " file-item-active" : ""}`}
                    onClick={() => setKey(entry.key)}
                  >
                    <span>{labelOf(entry.scope)}</span>
                    <span className="muted small">
                      {entry.messages} 条 · {entry.summaryChars ? "有摘要" : "无摘要"} · {fmtTime(entry.updatedAt)}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="archive-main">
            {detailError && <p className="error-text">{detailError}</p>}
            {!key && !detailError && <Empty>左边选一个会话，看她的记忆与最近对话</Empty>}
            {detailBusy && !detail && <p className="muted">读取中…</p>}
            {detail && (
              <>
                <div className="editor-head">
                  <span className="mono small">{detail.key}</span>
                  <span className="muted small">
                    {labelOf(detail.scope)} · 共 {detail.messages.length} 条逐字
                  </span>
                </div>

                <div className="field">
                  <span className="field-label">记忆摘要（长期，永久保留）</span>
                  {detail.summary ? (
                    <p className="memory-text">{detail.summary}</p>
                  ) : (
                    <p className="muted small">还没有 L2 长期摘要（逐字积累到阈值后会自动生成）。</p>
                  )}
                  {detail.segments.length > 0 && (
                    <>
                      <span className="field-label">近期摘要（未折叠）</span>
                      <ul className="memory-segments">
                        {detail.segments.map((segment) => (
                          <li key={`${segment.at}-${segment.fromAt}`}>
                            <span className="muted small">{fmtMs(segment.fromAt)} → {fmtMs(segment.toAt)}</span>
                            <p className="memory-text">{segment.text}</p>
                          </li>
                        ))}
                      </ul>
                    </>
                  )}
                </div>

                <div className="field">
                  <span className="field-label">最近对话（逐字原文，最新在最后）</span>
                  <div className="chat-log">
                    {detail.messages.length === 0 ? (
                      <p className="muted small">这个会话的逐字记录已过期或被清空。</p>
                    ) : (
                      detail.messages.map((message, index) => (
                        <div key={`${message.at}-${index}`} className={`chat-line chat-${message.role}`}>
                          <span className="chat-role">{message.role === "user" ? "对方" : "大肥鱼"}</span>
                          <span className="chat-text">{message.content}</span>
                          <span className="chat-at muted small">{fmtMs(message.at)}</span>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      </Card>

      <Card title="语气设置" sub="预设给起点、滑杆做微调、补充文本写特殊要求；只调语气，不改人格底线。保存需二次密码">
        <AttitudeEditor scope={detail?.scope ?? null} />
      </Card>
    </div>
  );
}

/* ---------- 语气编辑（全局 / 按用户 / 按群 / 群内单人） ---------- */

type Mode = "global" | "user" | "group" | "groupUser";

interface Loaded {
  style: StyleState;
  override?: StylePatch | null;
  presets: PresetName[];
  presetDefaults: PresetDefaults;
  noteMax: number;
}

type Scope = { kind: "global" } | { kind: "target"; key: string; path: string; query?: Record<string, string> };

const MODES: { id: Mode; label: string; hint: string }[] = [
  { id: "global", label: "全局", hint: "所有人的默认语气" },
  { id: "user", label: "按用户", hint: "只对某个 QQ 生效" },
  { id: "group", label: "按群", hint: "整个群" },
  { id: "groupUser", label: "群内单人", hint: "某群里的某个人（优先级最高）" },
];

const SLIDERS: { key: SliderKey; label: string; hint: string }[] = [
  { key: "tsundere", label: "傲娇度", hint: "越高越嘴硬" },
  { key: "kindness", label: "温柔度", hint: "越高越体贴" },
  { key: "chattiness", label: "话痨度", hint: "越高话越多" },
  { key: "emoji", label: "表情包", hint: "越高越爱用表情" },
];

const QQ_ID = /^\d{1,20}$/;

function AttitudeEditor({ scope }: { scope: ConversationScopeView | null }) {
  const [mode, setMode] = useState<Mode>("global");
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [draft, setDraft] = useState<StyleState | null>(null);
  const [active, setActive] = useState<Scope | null>(null);
  const [targetId, setTargetId] = useState("");
  const [targetUser, setTargetUser] = useState("");
  const [msg, setMsg] = useState<{ tone: Tone; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const loadGlobal = useCallback(async () => {
    setBusy(true);
    setMsg(null);
    try {
      const data = await api<GlobalStyleResponse>("GET", "/api/style/global");
      setLoaded({ style: data.style, presets: data.presets, presetDefaults: data.presetDefaults, noteMax: data.noteMax });
      setDraft(data.style);
      setActive({ kind: "global" });
    } catch (err) {
      setMsg({ tone: "danger", text: errorText(err) });
    } finally {
      setBusy(false);
    }
  }, []);

  // 选中会话变化时：有具体用户/群就把目标带过去，否则回全局。
  useEffect(() => {
    setMsg(null);
    if (!scope || (!scope.userId && !scope.groupId)) {
      setMode("global");
      void loadGlobal();
      return;
    }
    if (scope.groupId && scope.userId) {
      setMode("groupUser");
      setTargetId(String(scope.groupId));
      setTargetUser(String(scope.userId));
      void loadTarget("group", String(scope.groupId), String(scope.userId));
      return;
    }
    if (scope.groupId) {
      // 群聊会话（每群一份）：直接落到「按群」档位。
      setMode("group");
      setTargetId(String(scope.groupId));
      setTargetUser("");
      void loadTarget("group", String(scope.groupId));
      return;
    }
    setMode("user");
    setTargetId(String(scope.userId));
    setTargetUser("");
    void loadTarget("user", String(scope.userId));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope?.groupId, scope?.userId, scope?.selfId]);

  async function loadTarget(kind: "user" | "group", id: string, user?: string) {
    const path = `/api/style/target/${kind}/${id}`;
    const query = user ? { user } : undefined;
    setBusy(true);
    setMsg(null);
    try {
      const data = await api<TargetStyleResponse>("GET", path, { query });
      setLoaded({
        style: data.style,
        override: data.override,
        presets: data.presets,
        presetDefaults: data.presetDefaults,
        noteMax: data.noteMax,
      });
      setDraft(data.style);
      setActive({ kind: "target", key: data.key, path, query });
    } catch (err) {
      setLoaded(null);
      setDraft(null);
      setActive(null);
      setMsg({ tone: "danger", text: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  function switchMode(next: Mode) {
    setMode(next);
    setMsg(null);
    if (next === "global") {
      void loadGlobal();
      return;
    }
    setLoaded(null);
    setDraft(null);
    setActive(null);
  }

  function readTarget() {
    const id = targetId.trim();
    if (!QQ_ID.test(id)) {
      setMsg({ tone: "warn", text: mode === "user" ? "用户 QQ 号必须是纯数字" : "群号必须是纯数字" });
      return;
    }
    if (mode === "groupUser") {
      const user = targetUser.trim();
      if (!QQ_ID.test(user)) {
        setMsg({ tone: "warn", text: "群内单人还要填对方的 QQ 号（纯数字）" });
        return;
      }
      void loadTarget("group", id, user);
      return;
    }
    void loadTarget(mode === "user" ? "user" : "group", id);
  }

  function pickPreset(preset: PresetName) {
    if (!draft || !loaded) return;
    setDraft({ preset, ...loaded.presetDefaults[preset], note: draft.note });
  }

  function setSlider(slider: SliderKey, value: number) {
    setDraft((prev) => (prev ? { ...prev, [slider]: value } : prev));
  }

  async function save() {
    if (!draft || !active) return;
    const body: StyleState = { ...draft };
    setBusy(true);
    setMsg(null);
    try {
      if (active.kind === "global") {
        const data = await api<{ ok: true; style: StyleState }>("PUT", "/api/style/global", {
          body,
          sudo: "保存全局语气",
        });
        setLoaded((prev) => (prev ? { ...prev, style: data.style } : prev));
        setDraft(data.style);
        setMsg({ tone: "ok", text: "全局语气已保存，下一次回复就生效（热更新）。" });
      } else {
        const data = await api<{ ok: true; key: string; override: StylePatch; style: StyleState }>("PUT", active.path, {
          body,
          query: active.query,
          sudo: "保存该会话的语气覆盖",
        });
        setLoaded((prev) => (prev ? { ...prev, style: data.style, override: data.override } : prev));
        setDraft(data.style);
        setMsg({ tone: "ok", text: `已保存 ${data.key} 的覆盖。` });
      }
    } catch (err) {
      setMsg({ tone: "danger", text: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  async function clearOverride() {
    if (!active || active.kind !== "target") return;
    setBusy(true);
    setMsg(null);
    try {
      const data = await api<{ ok: true; key: string; override: null; style: StyleState }>("PUT", active.path, {
        body: { clear: true },
        query: active.query,
        sudo: "清除该会话的语气覆盖",
      });
      setLoaded((prev) => (prev ? { ...prev, override: null, style: data.style } : prev));
      setDraft(data.style);
      setMsg({ tone: "ok", text: "已清除覆盖，回落到上一级设置。" });
    } catch (err) {
      setMsg({ tone: "danger", text: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  function reload() {
    if (!active) return;
    if (active.kind === "global") {
      void loadGlobal();
      return;
    }
    const id = targetId.trim();
    if (!QQ_ID.test(id)) {
      setMsg({ tone: "warn", text: "号不合法，无法重新读取" });
      return;
    }
    void loadTarget(active.path.includes("/group/") ? "group" : "user", id, active.query?.user);
  }

  const overrideKeys = loaded?.override ? (Object.keys(loaded.override) as (keyof StyleState)[]) : [];

  return (
    <div className="stack">
      <div className="chips">
        {MODES.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`chip${mode === item.id ? " chip-active" : ""}`}
            onClick={() => switchMode(item.id)}
          >
            <span>{item.label}</span>
            <span className="chip-hint">{item.hint}</span>
          </button>
        ))}
      </div>

      {mode !== "global" && (
        <div className="form-row">
          <div className="field field-inline">
            <span className="field-label">{mode === "user" ? "用户 QQ 号" : "群号"}</span>
            <input
              className="input"
              inputMode="numeric"
              placeholder="纯数字"
              value={targetId}
              onChange={(event) => setTargetId(event.target.value)}
            />
          </div>
          {mode === "groupUser" && (
            <div className="field field-inline">
              <span className="field-label">对方 QQ 号</span>
              <input
                className="input"
                inputMode="numeric"
                placeholder="纯数字"
                value={targetUser}
                onChange={(event) => setTargetUser(event.target.value)}
              />
            </div>
          )}
          <Btn variant="primary" onClick={readTarget} disabled={busy}>
            {busy ? "读取中…" : "读取"}
          </Btn>
        </div>
      )}

      {msg && <p className={`msg t-${msg.tone}`}>{msg.text}</p>}

      {!loaded || !draft ? (
        <p className="muted">{mode === "global" ? "读取全局设置中…" : "填好号后点「读取」，先看当前生效值，再决定改什么。"}</p>
      ) : (
        <>
          <div className="editor-head">
            <div className="chips">
              {active?.kind === "global" ? (
                <Badge tone="info">全局设置</Badge>
              ) : (
                <>
                  <Badge tone="info">{active?.key}</Badge>
                  <Badge tone={loaded.override ? "warn" : "muted"}>
                    {loaded.override ? "已有覆盖" : "未覆盖（当前等于上一级）"}
                  </Badge>
                </>
              )}
            </div>
            {overrideKeys.length > 0 && <span className="muted small">覆盖字段：{overrideKeys.join(" / ")}</span>}
          </div>

          <div className="field">
            <span className="field-label">预设</span>
            <div className="chips">
              {loaded.presets.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  className={`chip${draft.preset === preset ? " chip-active" : ""}`}
                  onClick={() => pickPreset(preset)}
                >
                  {preset}
                </button>
              ))}
            </div>
            <span className="field-hint">点预设会把四个滑杆带到它的起点值，之后仍可单独调。</span>
          </div>

          <div className="sliders">
            {SLIDERS.map((slider) => (
              <div className="slider-row" key={slider.key}>
                <div className="slider-label">
                  <span>{slider.label}</span>
                  <span className="muted small">{slider.hint}</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={100}
                  step={1}
                  value={draft[slider.key]}
                  onChange={(event) => setSlider(slider.key, Number(event.target.value))}
                />
                <b className="slider-value">{draft[slider.key]}</b>
              </div>
            ))}
          </div>

          <div className="field">
            <span className="field-label">补充文本（可选）</span>
            <textarea
              className="textarea"
              rows={3}
              maxLength={loaded.noteMax}
              placeholder="例：对这个人更耐心一点，别用「笨蛋」结尾"
              value={draft.note}
              onChange={(event) => setDraft((prev) => (prev ? { ...prev, note: event.target.value } : prev))}
            />
            <span className="field-hint">
              {draft.note.length}/{loaded.noteMax} · 留空则不注入额外要求
            </span>
          </div>

          <div className="toolbar">
            <ConfirmButton
              label="保存"
              confirmLabel="确认保存"
              variant="primary"
              confirmVariant="primary"
              disabled={busy}
              onConfirm={() => void save()}
            />
            <Btn onClick={reload} disabled={busy}>
              重新读取
            </Btn>
            {active?.kind === "target" && (
              <ConfirmButton
                label="清除覆盖"
                confirmLabel="确认清除"
                variant="ghost"
                confirmVariant="danger"
                disabled={busy}
                onConfirm={() => void clearOverride()}
              />
            )}
          </div>
        </>
      )}
    </div>
  );
}
