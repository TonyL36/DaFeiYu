/**
 * 人设：她现在是谁？
 *
 * 全文按段落展示（不可变段打标），修改走「提案流」（设计 §5）：
 * 写意图 → 模型只产结构化 diff → 你对照选择「采纳 / 放弃 / 再改一版」。
 * AI 永远不会自动改；采纳要二次密码；每次采纳/回滚都留版本。
 */
import { useState } from "react";
import { ApiError, api, errorText } from "../api";
import { Badge, Btn, Card, ConfirmButton, Empty, Notice, Stat } from "../components/ui";
import { fmtTime } from "../lib/format";
import { usePoll } from "../lib/hooks";
import type { PersonaOp, PersonaProposeResponse, PersonaResponse } from "../types";

/** 与后端 PERSONA_INTENT_MAX 对齐。 */
const INTENT_MAX = 500;

export function PersonaView() {
  const persona = usePoll(() => api<PersonaResponse>("GET", "/api/persona"), 30_000);
  const [intent, setIntent] = useState("");
  const [proposal, setProposal] = useState<PersonaProposeResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: "ok" | "warn" | "danger"; text: string } | null>(null);

  const data = persona.data;

  async function propose() {
    const text = intent.trim();
    if (!text) {
      setMsg({ tone: "warn", text: "先写清楚你想改什么" });
      return;
    }
    setBusy(true);
    setMsg(null);
    setProposal(null);
    try {
      const result = await api<PersonaProposeResponse>("POST", "/api/persona/propose", { body: { intent: text } });
      setProposal(result);
      setMsg(
        result.ok
          ? { tone: "ok", text: "模型给出了改动清单，请对照下方 diff 决定是否采纳。" }
          : { tone: "warn", text: `这次提案被拒：${result.rejected ?? "不符合约束"}` },
      );
    } catch (err) {
      setMsg({ tone: "danger", text: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  async function apply() {
    if (!proposal?.ok) return;
    setBusy(true);
    setMsg(null);
    try {
      await api("POST", "/api/persona/apply", {
        body: { baseVersion: proposal.baseVersion, ops: proposal.diff },
        sudo: "采纳这份人设改动",
      });
      setProposal(null);
      setIntent("");
      setMsg({ tone: "ok", text: "已应用并留档为新版本。人设文件变了，重启 QQ 进程后新回复才生效。" });
      await persona.refresh();
    } catch (err) {
      if (err instanceof ApiError) {
        setMsg({ tone: "danger", text: err.message });
      } else setMsg({ tone: "danger", text: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  async function rollback(toVersion: number) {
    setBusy(true);
    setMsg(null);
    try {
      await api("POST", "/api/persona/rollback", { body: { toVersion }, sudo: `回滚到 v${toVersion}` });
      setMsg({ tone: "ok", text: `已回滚到 v${toVersion}（新版本号会递增，历史不丢）。` });
      await persona.refresh();
    } catch (err) {
      setMsg({ tone: "danger", text: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack">
      {persona.error && (
        <Notice tone="danger" title="读不到人设">
          {persona.error}
        </Notice>
      )}

      <Card
        title="当前人设"
        sub={data ? `${data.file} · 版本 v${data.version} · 段落 ${data.sections.length} 段` : "读取中…"}
        actions={
          <Btn className="btn-sm" onClick={() => void persona.refresh()} disabled={persona.loading}>
            {persona.loading ? "读取中…" : "刷新"}
          </Btn>
        }
      >
        {!data && <p className="muted">读取中…</p>}
        {data && (
          <>
            <div className="stat-row">
              <Stat label="版本" value={`v${data.version}`} />
              <Stat label="文件是否存在" value={data.exists ? "是" : "否（空人设）"} tone={data.exists ? "ok" : "warn"} />
              <Stat
                label="B 站副本"
                value={data.biliCopy.upToDate ? "与人设一致" : data.biliCopy.exists ? "已漂移" : "不存在"}
                tone={data.biliCopy.upToDate ? "ok" : "warn"}
              />
            </div>
            <p className="muted small">
              真源是 <code>{data.file}</code>；B 站副本 <code>{data.biliCopy.path}</code> 只做漂移对照，不自动同步。
            </p>

            {data.sections.length === 0 ? (
              <Empty>人设文件里还没有 `## ` 段落。</Empty>
            ) : (
              <div className="persona-sections">
                {data.sections.map((section, index) => (
                  <div key={`${section.title}-${index}`} className={`persona-section${section.immutable ? " persona-immutable" : ""}`}>
                    <div className="persona-head">
                      <h3>## {section.title}</h3>
                      {section.immutable ? <Badge tone="danger">不可变</Badge> : <Badge tone="muted">可改</Badge>}
                    </div>
                    <pre className="persona-body">{section.body || "（空段落）"}</pre>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </Card>

      <Card title="改一版（提案流）" sub="写清楚意图，交给模型产结构化改动；AI 不会自己动手，采纳与否由你决定">
        <div className="field">
          <span className="field-label">我想怎么改</span>
          <textarea
            className="textarea"
            rows={3}
            maxLength={INTENT_MAX}
            placeholder="例：让她在聊到工作时少一点傲娇、多一点认真，但别动底线段落"
            value={intent}
            onChange={(event) => setIntent(event.target.value)}
          />
          <span className="field-hint">
            {intent.length}/{INTENT_MAX} · 不可变段落（标题含「硬约束」「边界」）改动会被自动拒绝
          </span>
        </div>

        <div className="toolbar">
          <Btn variant="primary" onClick={() => void propose()} disabled={busy || !intent.trim()}>
            {busy ? "提案中…" : "让 AI 提一版"}
          </Btn>
          {proposal && (
            <>
              <ConfirmButton
                label="采纳"
                confirmLabel="确认采纳并写入"
                variant="primary"
                confirmVariant="primary"
                disabled={busy || !proposal.ok}
                onConfirm={() => void apply()}
              />
              <Btn
                onClick={() => {
                  setProposal(null);
                  setMsg(null);
                }}
                disabled={busy}
              >
                放弃
              </Btn>
              <Btn onClick={() => void propose()} disabled={busy}>
                再改一版
              </Btn>
            </>
          )}
        </div>

        {msg && <p className={`msg t-${msg.tone}`}>{msg.text}</p>}

        {proposal && (
          <div className="stack">
            {!proposal.ok && (
              <Notice tone="warn" title={`提案被拒：${proposal.rejected ?? "不符合约束"}`}>
                <span className="muted small">下面是模型给出的改动清单，仅供查看；它不会被应用。</span>
              </Notice>
            )}
            {proposal.reason && <p className="muted small">模型说明：{proposal.reason}</p>}
            {proposal.diff.length === 0 ? (
              <Empty>模型认为不需要改动（diff 为空）。</Empty>
            ) : (
              <div className="diff-list">
                {proposal.diff.map((op, index) => (
                  <DiffOp key={`${op.op}-${op.section}-${index}`} op={op} />
                ))}
              </div>
            )}
          </div>
        )}
      </Card>

      <Card title="版本历史" sub="每次采纳/回滚都留档，可随时回退；回滚本身也会生成新版本">
        {!data || data.history.versions.length === 0 ? (
          <Empty>还没有历史版本（第一次采纳后就会出现）。</Empty>
        ) : (
          <div className="version-list">
            {data.history.versions
              .slice()
              .reverse()
              .map((version) => (
                <div key={version.version} className="version-row">
                  <div>
                    <b>v{version.version}</b>
                    {version.version === data.history.current && <Badge tone="ok">当前</Badge>}
                    <div className="muted small">
                      {fmtTime(version.at)} · {version.sections} 段 · {version.note}
                    </div>
                  </div>
                  {version.version !== data.history.current && (
                    <ConfirmButton
                      label="回滚到这版"
                      confirmLabel="确认回滚"
                      variant="ghost"
                      confirmVariant="danger"
                      disabled={busy}
                      onConfirm={() => void rollback(version.version)}
                    />
                  )}
                </div>
              ))}
          </div>
        )}
      </Card>
    </div>
  );
}

function DiffOp({ op }: { op: PersonaOp }) {
  if (op.op === "add") {
    return (
      <div className="diff-op">
        <div className="diff-head">
          <Badge tone="ok">新增</Badge>
          <span className="mono small">## {op.section}</span>
        </div>
        <pre className="diff-after">{op.after}</pre>
      </div>
    );
  }
  if (op.op === "remove") {
    return (
      <div className="diff-op">
        <div className="diff-head">
          <Badge tone="danger">删除</Badge>
          <span className="mono small">## {op.section}</span>
        </div>
        <pre className="diff-before">{op.before}</pre>
      </div>
    );
  }
  return (
    <div className="diff-op">
      <div className="diff-head">
        <Badge tone="info">修改</Badge>
        <span className="mono small">## {op.section}</span>
      </div>
      <pre className="diff-before">{op.before}</pre>
      <pre className="diff-after">{op.after}</pre>
    </div>
  );
}
