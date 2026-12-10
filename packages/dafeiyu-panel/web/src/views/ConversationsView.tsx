/**
 * 对话：我跟谁聊了什么、她记得什么？
 *
 * 左：会话列表（按通道分开，数据来自 `data/memory/{qq,wechat}`）；右：该会话的记忆摘要 + 最近对话原文。
 * 私聊会话旁边可调「关系」（只做本地记忆/画像，**不进入对话、不写聊天记录**）。
 * 下：语气设置——全局 / 该用户 / 该群 / 该群内单人（写面需二次密码）；QQ 与微信都支持，
 * 微信不支持「群内单人」覆盖（按人 / 按群即可）。
 */
import { useCallback, useEffect, useState } from "react";
import { api, errorText } from "../api";
import { Badge, Btn, Card, ConfirmButton, Empty, Notice, type Tone } from "../components/ui";
import { fmtTime } from "../lib/format";
import { usePoll } from "../lib/hooks";
import type {
  ConversationChannelView,
  ConversationDetailResponse,
  ConversationScopeView,
  ConversationsResponse,
  GlobalStyleResponse,
  PresetDefaults,
  PresetName,
  RelationKindView,
  RelationPersonView,
  RelationProposalResponse,
  RelationsResponse,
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

/** 私聊关系档位（只给面板读；聊天通道不读这份数据）。 */
const RELATION_LABELS: Record<RelationKindView, string> = {
  family: "家人",
  relative: "亲戚",
  friend: "朋友",
  classmate: "同学",
  junior: "学弟/学妹",
  colleague: "同事",
  mentor: "老师/长辈",
  client: "客户/业务",
  online: "网友",
  ambiguous: "说不清/待定",
  acquaintance: "半熟人",
  business: "办事对象",
};

const RELATION_OPTIONS: RelationKindView[] = [
  "family",
  "relative",
  "friend",
  "classmate",
  "junior",
  "colleague",
  "mentor",
  "client",
  "online",
  "ambiguous",
  "acquaintance",
  "business",
];

/** 会话展示名：微信按昵称映射优先，取不到再退回会话键里的 id。 */
function labelOf(scope: ConversationScopeView, displayName?: string | null): string {
  const prefix = scope.channel === "wechat" ? "微信" : "";
  if (scope.groupId && scope.userId) {
    return `${prefix}群 ${displayName || scope.groupId} · 用户 ${scope.userId}`;
  }
  if (scope.groupId) return `${prefix}群 ${displayName || scope.groupId}`;
  if (scope.userId) return `${prefix}私聊 · ${displayName || scope.userId}`;
  return "未知会话";
}

const CHANNELS: { id: ConversationChannelView; label: string }[] = [
  { id: "qq", label: "QQ" },
  { id: "wechat", label: "微信" },
];

export function ConversationsView({ initialChannel = "qq" }: { initialChannel?: ConversationChannelView }) {
  const [channel, setChannel] = useState<ConversationChannelView>(initialChannel);
  // QQ / 微信各自拉一份列表：既按通道彻底分开，也让切换按钮带上各自会话数。
  const qqList = usePoll(() => api<ConversationsResponse>("GET", "/api/conversations?channel=qq"), 20_000);
  const wechatList = usePoll(() => api<ConversationsResponse>("GET", "/api/conversations?channel=wechat"), 20_000);
  const list = channel === "qq" ? qqList : wechatList;
  const [key, setKey] = useState("");
  const [detail, setDetail] = useState<ConversationDetailResponse | null>(null);
  const [detailError, setDetailError] = useState("");
  const [detailBusy, setDetailBusy] = useState(false);
  const [exportFmt, setExportFmt] = useState<"json" | "md">("json");

  /** 导出走同源 GET（带会话 Cookie）；失败不跳页，弹一句就够。 */
  const downloadExport = useCallback(async (url: string): Promise<void> => {
    try {
      const resp = await fetch(url, { credentials: "same-origin" });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const blob = await resp.blob();
      const disposition = resp.headers.get("content-disposition") ?? "";
      const matched = /filename="([^"]+)"/i.exec(disposition);
      const name = matched?.[1] ?? "dafeiyu-export.json";
      const href = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = href;
      link.download = name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(href), 10_000);
    } catch (err) {
      window.alert(`导出失败：${errorText(err)}`);
    }
  }, []);
  const relationsPoll = usePoll(() => api<RelationsResponse>("GET", "/api/relations"), 20_000);

  const loadDetail = useCallback(
    async (target: string) => {
      setDetailBusy(true);
      setDetailError("");
      try {
        setDetail(
          await api<ConversationDetailResponse>(
            "GET",
            `/api/conversations/${encodeURIComponent(target)}?channel=${channel}`,
          ),
        );
      } catch (err) {
        setDetail(null);
        setDetailError(errorText(err));
      } finally {
        setDetailBusy(false);
      }
    },
    [channel],
  );

  useEffect(() => {
    if (!key) {
      setDetail(null);
      return;
    }
    void loadDetail(key);
  }, [key, loadDetail]);

  // 切通道：清掉选中与详情，并立即重拉（列表轮询闭包已带新 channel）。
  useEffect(() => {
    setKey("");
    setDetail(null);
    setDetailError("");
    void (channel === "qq" ? qqList : wechatList).refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channel]);

  // 首次拿到列表时自动选最近一个会话。
  useEffect(() => {
    const first = list.data?.conversations[0]?.key;
    if (first && !key) setKey(first);
  }, [list.data, key]);

  const entries = list.data?.conversations ?? [];
  const isWeChat = channel === "wechat";
  const isPrivate = Boolean(detail?.scope.userId) && !detail?.scope.groupId;

  /** 关系只写面板本地画像；接口本身不会把关系发给聊天通道。 */
  /** 当前会话对应的人（可能跨 QQ / 微信）；没有画像时为 null。 */
  const person = detail
    ? (relationsPoll.data?.people.find(
        (item) => item.id === (detail.personId ?? relationsPoll.data?.keyToPerson[detail.key]?.personId),
      ) ?? null)
    : null;
  const allPeople = relationsPoll.data?.people ?? [];
  const notebookOpen = detail?.notebook.filter((item) => item.status !== "done") ?? [];
  const notebookDone = detail?.notebook.filter((item) => item.status === "done") ?? [];

  /** 画像改完：列表、详情、关系都重拉。 */
  function refreshRelations() {
    void relationsPoll.refresh();
    void (channel === "qq" ? qqList : wechatList).refresh();
    if (detail) void loadDetail(detail.key);
  }

  /** 会话数：列表没拉到时不显示（不伪造 0）。 */
  function channelCount(id: ConversationChannelView): number | null {
    const data = id === "qq" ? qqList.data : wechatList.data;
    return data ? data.conversations.length : null;
  }

  return (
    <div className="stack">
      {list.error && (
        <Notice tone="danger" title="读不到会话列表">
          {list.error}
        </Notice>
      )}
      {list.data && entries.length === 0 && (
        <Notice tone="info" title="还没有会话记录">
          记忆目录 `{list.data.dir}` 里没有逐字文件。{isWeChat ? "微信" : "QQ"}
          侧收到消息后会按会话键落盘（逐字保留 7–10 天，摘要永久）。
        </Notice>
      )}

      <Card
        title="会话与记忆"
        sub="按会话键隔离，逐字保留 7–10 天、摘要永久；内容已脱敏，只读"
        actions={
          <div className="chips">
            {CHANNELS.map((item) => {
              const count = channelCount(item.id);
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`chip${channel === item.id ? " chip-active" : ""}`}
                  onClick={() => setChannel(item.id)}
                >
                  {item.label}
                  {count !== null && <span className="chip-hint">{count}</span>}
                </button>
              );
            })}
            <select
              className="input"
              value={exportFmt}
              onChange={(event) => setExportFmt(event.target.value === "md" ? "md" : "json")}
              aria-label="导出格式"
              title="导出格式"
            >
              <option value="json">JSON</option>
              <option value="md">Markdown</option>
            </select>
            <Btn
              className="btn-sm"
              onClick={() => void downloadExport(`/api/export/all?channel=${channel}&format=${exportFmt}`)}
              disabled={!entries.length}
            >
              导出全部
            </Btn>
            <Btn className="btn-sm" onClick={() => void list.refresh()} disabled={list.loading}>
              {list.loading ? "读取中…" : "刷新"}
            </Btn>
          </div>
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
                    <span className="file-item-label">
                      {labelOf(entry.scope, entry.displayName)}
                      {entry.relation && (
                        <Badge tone="info">{entry.relationTitle || RELATION_LABELS[entry.relation]}</Badge>
                      )}
                      {entry.notebook > 0 && <Badge tone="warn">小本本 {entry.notebook}</Badge>}
                    </span>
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
                    {labelOf(detail.scope, detail.displayName)} · 共 {detail.messages.length} 条逐字
                  </span>
                  <Btn
                    className="btn-sm"
                    onClick={() =>
                      void downloadExport(
                        `/api/export/conversation?channel=${channel}&key=${encodeURIComponent(detail.key)}&format=${exportFmt}`,
                      )
                    }
                  >
                    导出此会话
                  </Btn>
                </div>

                {isPrivate ? (
                  <RelationEditor
                    person={person}
                    people={allPeople}
                    detail={detail}
                    onChanged={refreshRelations}
                  />
                ) : (
                  <p className="muted small">群聊没有「关系」档位；关系只给私聊会话。</p>
                )}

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

                {detail.notebook.length > 0 && (
                  <div className="field">
                    <span className="field-label">小本本 · 事（只有「未了结」会进入对话上下文；已了结仅回看）</span>
                    {notebookOpen.length > 0 ? (
                      <ul className="memory-segments">
                        {notebookOpen.map((item) => (
                          <li key={`${item.id}-${item.date}`}>
                            <span className="muted small">
                              {item.date || "-"} · {item.by || "我"} · <Badge tone="warn">未了结</Badge>
                            </span>
                            <p className="memory-text">{item.text}</p>
                            {item.quote && <p className="muted small">原话：{item.quote}</p>}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="muted small">没有未了结的事。</p>
                    )}
                    {notebookDone.length > 0 && (
                      <details className="notebook-done">
                        <summary className="muted small">
                          已了结 {notebookDone.length} 条（不进入提示词，点开回看）
                        </summary>
                        <ul className="memory-segments">
                          {notebookDone.map((item) => (
                            <li key={`${item.id}-${item.date}`}>
                              <span className="muted small">
                                {item.date || "-"} · {item.by || "我"} · <Badge tone="ok">已了结</Badge>
                              </span>
                              <p className="memory-text">{item.text}</p>
                              {item.quote && <p className="muted small">原话：{item.quote}</p>}
                            </li>
                          ))}
                        </ul>
                      </details>
                    )}
                  </div>
                )}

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

      <Card
        title="语气设置"
        sub={`预设给起点、滑杆做微调、补充文本写特殊要求；只调语气，不改人格底线。保存需二次密码${isWeChat ? "；微信不支持「群内单人」覆盖" : ""}`}
      >
        <AttitudeEditor scope={detail?.scope ?? null} channel={channel} />
      </Card>
    </div>
  );
}

/* ---------- 关系画像（按「人」，可跨 QQ / 微信） ---------- */

const RELATION_SOURCE_LABEL: Record<string, string> = {
  user: "手改",
  "ai-apply": "采纳 AI",
  rollback: "回滚",
  migrate: "迁移",
  link: "合并",
  unlink: "拆分",
};

/**
 * 一个人可能同时有 QQ 和微信两个会话：画像挂在「人」上，不挂在会话上。
 * 用户先写自己的描述（可能有歧义），AI 润色成提案，用户对比后采纳；每次改动留版本可回退。
 * 画像是面板本地数据，**不会进入对话**。
 */
function RelationEditor({
  person,
  people,
  detail,
  onChanged,
}: {
  person: RelationPersonView | null;
  people: RelationPersonView[];
  detail: ConversationDetailResponse;
  onChanged: () => void;
}) {
  const [relation, setRelation] = useState<RelationKindView>(person?.relation ?? "acquaintance");
  const [title, setTitle] = useState(person?.title ?? "");
  const [note, setNote] = useState(person?.note ?? "");
  const [tags, setTags] = useState((person?.tags ?? []).join("，"));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: Tone; text: string } | null>(null);
  const [proposal, setProposal] = useState<RelationProposalResponse | null>(null);
  const [merging, setMerging] = useState("");
  const [attaching, setAttaching] = useState("");
  const personKey = `${person?.id ?? "new"}:${person?.currentVersion ?? 0}`;
  const label = labelOf(detail.scope, detail.displayName);
  const others = people.filter((item) => item.id !== person?.id);

  useEffect(() => {
    setRelation(person?.relation ?? "acquaintance");
    setTitle(person?.title ?? "");
    setNote(person?.note ?? "");
    setTags((person?.tags ?? []).join("，"));
    setProposal(null);
    setMsg(null);
    setMerging("");
    setAttaching("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [personKey]);

  async function save() {
    setBusy(true);
    setMsg(null);
    try {
      const body: Record<string, unknown> = {
        relation,
        title,
        note,
        tags: tags
          .split(/[,，、\s]+/)
          .map((item) => item.trim())
          .filter(Boolean),
        channel: detail.key,
      };
      if (person) {
        body.personId = person.id;
        body.baseVersion = person.currentVersion;
      }
      await api<{ ok: true }>("POST", "/api/relations/save", {
        body,
        sudo: `保存关系画像（${RELATION_LABELS[relation]}）`,
      });
      setMsg({ tone: "ok", text: "已保存。画像只在面板里使用，不会进入对话。" });
      onChanged();
    } catch (err) {
      setMsg({ tone: "danger", text: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  async function propose() {
    if (!person) {
      setMsg({ tone: "warn", text: "先保存一次画像，AI 才有内容可润色。" });
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      setProposal(
        await api<RelationProposalResponse>("POST", "/api/relations/propose", {
          body: { personId: person.id, labels: [label] },
        }),
      );
    } catch (err) {
      setMsg({ tone: "danger", text: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  async function applyProposal() {
    if (!person || !proposal) return;
    setBusy(true);
    setMsg(null);
    try {
      await api<{ ok: true }>("POST", "/api/relations/apply", {
        body: {
          personId: person.id,
          baseVersion: proposal.baseVersion,
          title: proposal.proposal.title || person.title,
          summary: proposal.proposal.summary,
        },
        sudo: "采纳 AI 润色后的关系画像",
      });
      setProposal(null);
      setMsg({ tone: "ok", text: "已采纳 AI 版；原来的版本留在历史里，可回退。" });
      onChanged();
    } catch (err) {
      setMsg({ tone: "danger", text: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  async function rollback(version: number) {
    if (!person) return;
    setBusy(true);
    setMsg(null);
    try {
      await api<{ ok: true }>("POST", "/api/relations/rollback", {
        body: { personId: person.id, version },
        sudo: `回滚关系画像到 v${version}`,
      });
      setMsg({ tone: "ok", text: `已回滚到 v${version}（回滚也记为一个新版本）。` });
      onChanged();
    } catch (err) {
      setMsg({ tone: "danger", text: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  async function merge() {
    if (!person || !merging) return;
    setBusy(true);
    setMsg(null);
    try {
      await api<{ ok: true }>("POST", "/api/relations/link", {
        body: { fromPersonId: person.id, toPersonId: merging },
        sudo: "把当前画像合并到另一个人（同一个人跨通道）",
      });
      setMerging("");
      setMsg({ tone: "ok", text: "已合并：这个人的所有会话挂在同一个画像上。" });
      onChanged();
    } catch (err) {
      setMsg({ tone: "danger", text: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  async function attach() {
    if (!attaching) return;
    setBusy(true);
    setMsg(null);
    try {
      await api<{ ok: true }>("POST", "/api/relations/attach", {
        body: { personId: attaching, channel: detail.key },
        sudo: "把当前会话挂到已有的关系画像上",
      });
      setAttaching("");
      setMsg({ tone: "ok", text: "已挂到那个人的画像上：现在两个通道共享同一份画像。" });
      onChanged();
    } catch (err) {
      setMsg({ tone: "danger", text: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  async function unlink() {
    if (!person) return;
    setBusy(true);
    setMsg(null);
    try {
      await api<{ ok: true }>("POST", "/api/relations/unlink", {
        body: { personId: person.id, channel: detail.key },
        sudo: "把当前会话从关系画像里拆出去",
      });
      setMsg({ tone: "ok", text: "已拆出当前会话，生成一份新画像。" });
      onChanged();
    } catch (err) {
      setMsg({ tone: "danger", text: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="field relation-field">
      <span className="field-label">关系画像（本地记忆 / 画像，不会进入对话、不写聊天记录）</span>
      <div className="relation-row">
        <select
          className="input select"
          value={relation}
          disabled={busy}
          onChange={(event) => setRelation(event.target.value as RelationKindView)}
        >
          {RELATION_OPTIONS.map((kind) => (
            <option key={kind} value={kind}>
              {RELATION_LABELS[kind]}
            </option>
          ))}
        </select>
        <input
          className="input relation-title"
          value={title}
          maxLength={40}
          disabled={busy}
          placeholder="称呼，例：母亲 / 老同学"
          onChange={(event) => setTitle(event.target.value)}
        />
        <span className="muted small">只给面板用；聊天通道不读它</span>
      </div>

      <input
        className="input"
        value={tags}
        maxLength={120}
        disabled={busy}
        placeholder="补充标签（可选，逗号分隔）：例 学妹, 喜欢, 社团"
        onChange={(event) => setTags(event.target.value)}
      />

      <textarea
        className="textarea"
        rows={3}
        value={note}
        maxLength={2000}
        disabled={busy}
        placeholder="用你自己的话描述这个人（可以有歧义）——AI 会润色成画像，并列出需要你确认的问题。"
        onChange={(event) => setNote(event.target.value)}
      />

      <p className="muted small">
        关系档位只给这个会话一个默认语气（面板里手动调的语气优先）；画像摘要会作为「背景资料」进入记忆，
        但档位和标签不会作为对话内容出现。
      </p>

      {person?.summary && (
        <div className="relation-summary">
          <span className="field-label">AI 版画像（已采纳）</span>
          <p className="memory-text">{person.summary}</p>
        </div>
      )}

      <div className="toolbar">
        <Btn variant="primary" onClick={() => void save()} disabled={busy}>
          {person ? "保存修改" : "保存画像"}
        </Btn>
        <Btn onClick={() => void propose()} disabled={busy || !person}>
          AI 润色
        </Btn>
        {person && person.channels.length > 1 && (
          <ConfirmButton
            label="拆出当前会话"
            confirmLabel="确认拆出"
            disabled={busy}
            onConfirm={() => void unlink()}
          />
        )}
      </div>

      {msg && <p className={`msg t-${msg.tone}`}>{msg.text}</p>}

      {!person && others.length > 0 && (
        <div className="field">
          <span className="field-label">这个人已经在别的通道有了画像？（例：QQ 和微信各一个号）</span>
          <div className="relation-row">
            <select
              className="input select"
              value={attaching}
              disabled={busy}
              onChange={(event) => setAttaching(event.target.value)}
            >
              <option value="">选择已有画像…</option>
              {others.map((item) => (
                <option key={item.id} value={item.id}>
                  {(item.title || RELATION_LABELS[item.relation]) + `（${item.channels.length} 个会话）`}
                </option>
              ))}
            </select>
            <ConfirmButton
              label="挂到这份画像"
              confirmLabel="确认挂过去"
              disabled={busy || !attaching}
              onConfirm={() => void attach()}
            />
          </div>
        </div>
      )}

      {proposal && (
        <div className="relation-compare">
          <span className="field-label">AI 提案（对比后再决定，不采纳就不落盘）</span>
          <div className="relation-compare-grid">
            <div>
              <span className="muted small">现在</span>
              <p className="memory-text">{person?.summary || note || "（空）"}</p>
            </div>
            <div>
              <span className="muted small">AI 版</span>
              <p className="memory-text">{proposal.proposal.summary}</p>
            </div>
          </div>
          {proposal.proposal.title && (
            <p className="muted small">建议称呼：{proposal.proposal.title}（采纳时替换当前称呼）</p>
          )}
          {proposal.proposal.questions.length > 0 && (
            <ul className="memory-segments">
              {proposal.proposal.questions.map((question, index) => (
                <li key={index}>
                  <span className="muted small">需要确认</span>
                  <p className="memory-text">{question}</p>
                </li>
              ))}
            </ul>
          )}
          <div className="toolbar">
            <Btn variant="primary" onClick={() => void applyProposal()} disabled={busy}>
              采纳 AI 版
            </Btn>
            <Btn onClick={() => setProposal(null)} disabled={busy}>
              放弃提案
            </Btn>
          </div>
        </div>
      )}

      {person && (
        <div className="field">
          <span className="field-label">同一个人跨通道（QQ / 微信可挂在同一个画像上）</span>
          <p className="muted small">当前挂的会话：{person.channels.join("、")}</p>
          {others.length > 0 && (
            <div className="relation-row">
              <select
                className="input select"
                value={merging}
                disabled={busy}
                onChange={(event) => setMerging(event.target.value)}
              >
                <option value="">选择要合并到的人…</option>
                {others.map((item) => (
                  <option key={item.id} value={item.id}>
                    {(item.title || RELATION_LABELS[item.relation]) + `（${item.channels.length} 个会话）`}
                  </option>
                ))}
              </select>
              <ConfirmButton
                label="合并"
                confirmLabel="确认合并"
                disabled={busy || !merging}
                onConfirm={() => void merge()}
              />
            </div>
          )}
        </div>
      )}

      {person && person.history.length > 0 && (
        <div className="field">
          <span className="field-label">历史版本（可回退）</span>
          <ul className="memory-segments">
            {[...person.history]
              .reverse()
              .slice(0, 5)
              .map((snapshot) => (
                <li key={`${snapshot.version}-${snapshot.at}`}>
                  <span className="muted small">
                    v{snapshot.version} · {RELATION_SOURCE_LABEL[snapshot.source] ?? snapshot.source} ·{" "}
                    {snapshot.at ? fmtTime(snapshot.at) : "-"}
                    {snapshot.summary ? ` · ${snapshot.summary.slice(0, 40)}` : ""}
                  </span>
                  {snapshot.version !== person.currentVersion && (
                    <Btn className="btn-sm" onClick={() => void rollback(snapshot.version)} disabled={busy}>
                      回滚到这版
                    </Btn>
                  )}
                </li>
              ))}
          </ul>
        </div>
      )}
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
  { id: "user", label: "按用户", hint: "只对某个人生效" },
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
/** 微信 wxid / 群 id（`xxx@chatroom`）：与服务端 `STYLE_TARGET_PATTERN` 保持一致。 */
const WECHAT_ID = /^[A-Za-z0-9_@.\-]{1,64}$/;

function AttitudeEditor({
  scope,
  channel,
}: {
  scope: ConversationScopeView | null;
  channel: ConversationChannelView;
}) {
  const isWeChat = channel === "wechat";
  const idPattern = isWeChat ? WECHAT_ID : QQ_ID;
  const modes = isWeChat ? MODES.filter((item) => item.id !== "groupUser") : MODES;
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
    // 微信目标靠 `?channel=wechat` 与 QQ 的纯数字键区分；群内单人只有 QQ 用。
    const query: Record<string, string> | undefined = isWeChat ? { channel: "wechat" } : user ? { user } : undefined;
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
    if (!idPattern.test(id)) {
      setMsg({
        tone: "warn",
        text: isWeChat
          ? mode === "user"
            ? "对方 wxid 格式不对（字母/数字/_@.-）"
            : "群 id 格式不对（形如 xxx@chatroom）"
          : mode === "user"
            ? "用户 QQ 号必须是纯数字"
            : "群号必须是纯数字",
      });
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
    if (!idPattern.test(id)) {
      setMsg({ tone: "warn", text: "号不合法，无法重新读取" });
      return;
    }
    void loadTarget(active.path.includes("/group/") ? "group" : "user", id, active.query?.user);
  }

  const overrideKeys = loaded?.override ? (Object.keys(loaded.override) as (keyof StyleState)[]) : [];

  return (
    <div className="stack">
      <div className="chips">
        {modes.map((item) => (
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
            <span className="field-label">
              {mode === "user" ? (isWeChat ? "对方 wxid" : "用户 QQ 号") : isWeChat ? "群 id" : "群号"}
            </span>
            <input
              className="input"
              inputMode={isWeChat ? "text" : "numeric"}
              placeholder={isWeChat ? (mode === "user" ? "wxid_xxxxxx" : "xxxxx@chatroom") : "纯数字"}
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
