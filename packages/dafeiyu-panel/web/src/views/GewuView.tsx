/**
 * 格物班「读书践行心得」页：归档 + 先生点评 + 机制开关。
 *
 * 只读展示 `data/wechat/gewu/` 里的心得与点评；改写（开启/关闭引用回复、自动点评）
 * 要二次密码。新发心得由微信适配器自动抓取归档并点评，这里轮询展示最新结果。
 */
import { useEffect, useMemo, useState } from "react";
import { api, errorText, gewuArchive, gewuCheck, gewuState, gewuWriteConfig, type GewuCheckResult, type GewuConfig } from "../api";
import { Btn, Card, Empty, Notice, Stat } from "../components/ui";
import { usePoll } from "../lib/hooks";

function initialsOf(name: string): string {
  return name ? name.slice(0, 1) : "?";
}

/** 点评时间（commentedAt）→ 时间戳；兼容「2026-12-03 16:33:04」和 ISO 两种写法。无点评时间返回 0。 */
function commentTime(e: { commentedAt?: string | null }): number {
  const c = e.commentedAt;
  if (c) {
    const t = new Date(String(c).replace(" ", "T")).getTime();
    if (Number.isFinite(t)) return t;
  }
  return 0;
}

export function GewuView() {
  const state = usePoll(() => gewuState(), 10_000);
  const archive = usePoll(() => gewuArchive(), 10_000);
  const [config, setConfig] = useState<GewuConfig | null>(null);
  const [filter, setFilter] = useState<string>("all");
  const [saveMsg, setSaveMsg] = useState<{ tone: "ok" | "danger"; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [checking, setChecking] = useState(false);
  const [checkResult, setCheckResult] = useState<GewuCheckResult | null>(null);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const r = await api<{ ok: boolean; config: GewuConfig }>("GET", "/api/gewu/config");
        if (alive) setConfig(r.config);
      } catch {
        /* 配置读不到就不展示开关 */
      }
    })();
    return () => {
      alive = false;
    };
  }, [saveMsg]);

  const entries = useMemo(
    () =>
      [...(archive.data?.entries ?? [])].sort(
        (a, b) => commentTime(b) - commentTime(a),
      ),
    [archive.data],
  );
  const names = useMemo(() => [...new Set(entries.map((e) => e.name))], [entries]);
  const shown = useMemo(
    () => (filter === "all" ? entries : entries.filter((e) => e.name === filter)),
    [entries, filter],
  );

  async function toggle(field: "replyEnabled" | "commentEnabled", value: boolean) {
    if (!config) return;
    setSaving(true);
    setSaveMsg(null);
    try {
      const r = await gewuWriteConfig({ [field]: value });
      setConfig(r.config);
      setSaveMsg({ tone: "ok", text: "已保存，微信适配器即时生效。" });
      void state.refresh();
    } catch (err) {
      setSaveMsg({ tone: "danger", text: errorText(err) });
    } finally {
      setSaving(false);
    }
  }

  async function runCheck() {
    setChecking(true);
    setCheckResult(null);
    try {
      const r = await gewuCheck();
      setCheckResult(r);
      void state.refresh();
      void archive.refresh();
    } catch (err) {
      setCheckResult({ ok: false, error: errorText(err) });
    } finally {
      setChecking(false);
    }
  }

  const s = state.data;

  return (
    <div className="stack">
      <Card
        title="格物班 · 读书践行心得"
        sub="微信通道自动抓取群里新发的心得 → 按姓名归档 → 以「儒家智者」点评 →（开关开启时才）引用回复到群里"
        actions={
          <Btn className="btn-sm" onClick={() => void state.refresh()} disabled={state.loading}>
            刷新
          </Btn>
        }
      >
        {state.error && <p className="error-text">{state.error}</p>}
        {s && (
          <div className="stat-row">
            <Stat label="群" value={s.group} />
            <Stat label="人数" value={s.names.length} />
            <Stat label="心得条数" value={s.total} />
            <Stat label="已点评" value={s.commented} tone={s.commented >= s.total ? "ok" : "warn"} />
          </div>
        )}
      </Card>

      <Card title="机制开关" sub="默认只归档与点评、不往群里回复；「引用回复」开启后，每条新心得都会引用原消息并回点评">
        {config ? (
          <div className="field-stack">
            <div className="field">
              <div className="field-head">
                <span className="field-label">自动点评</span>
                <span className="muted small">抓到新心得后自动生成先生点评并归档</span>
              </div>
              <div className="toolbar">
                <Btn
                  variant={config.commentEnabled ? "primary" : "ghost"}
                  disabled={saving}
                  onClick={() => void toggle("commentEnabled", !config.commentEnabled)}
                >
                  {config.commentEnabled ? "已开启" : "已关闭"}
                </Btn>
              </div>
            </div>
            <div className="field">
              <div className="field-head">
                <span className="field-label">引用回复到群</span>
                <span className="muted small">点评写好后，引用原心得消息发到「{s?.group ?? "格物班"}」</span>
              </div>
              <div className="toolbar">
                <Btn
                  variant={config.replyEnabled ? "primary" : "ghost"}
                  disabled={saving}
                  onClick={() => void toggle("replyEnabled", !config.replyEnabled)}
                >
                  {config.replyEnabled ? "已开启" : "已关闭（暂不回复）"}
                </Btn>
              </div>
            </div>
            {saveMsg && <span className={`msg t-${saveMsg.tone}`}>{saveMsg.text}</span>}
            {!config.replyEnabled && (
              <p className="muted small">引用回复目前是关闭的：机制照常归档、点评，只是不往群里发消息。</p>
            )}
          </div>
        ) : (
          <p className="muted small">读不到机制配置（data/wechat/gewu/config.json 缺失或损坏）。</p>
        )}
      </Card>

      <Card
        title="查漏"
        sub="回扫格物班群最近消息，把漏掉（没归档 / 没点评）的心得补上"
        actions={
          <Btn variant="primary" onClick={() => void runCheck()} disabled={checking}>
            {checking ? "查漏中…" : "查漏"}
          </Btn>
        }
      >
        {checking && <p className="muted small">正在回扫群消息并补录，可能需要几十秒…</p>}
        {checkResult && (
          <div className="stack">
            {checkResult.error ? (
              <p className="error-text">{checkResult.error}</p>
            ) : (
              <p className="small">
                回扫 {checkResult.scanned ?? 0} 条消息，补录 {checkResult.archived ?? 0} 条心得。
                {checkResult.lastCheckAt
                  ? ` 下次起点：${new Date(checkResult.lastCheckAt * 1000).toLocaleString()}`
                  : ""}
              </p>
            )}
            {checkResult.details && checkResult.details.length > 0 && (
              <ul className="small">
                {checkResult.details.map((d, i) => (
                  <li key={i}>{d}</li>
                ))}
              </ul>
            )}
          </div>
        )}
        {!checkResult && !checking && (
          <p className="muted small">
            点「查漏」只回扫「上次截止之后」的新消息，把漏掉的心得补归档、补点评（已归档的自动跳过）。首次点会先把当前时间记为起点。
          </p>
        )}
      </Card>

      <Card
        title="心得与点评"
        sub={`共 ${entries.length} 条心得，按姓名查看`}
        actions={
          <select className="input" value={filter} onChange={(event) => setFilter(event.target.value)}>
            <option value="all">全部（{entries.length} 条）</option>
            {names.map((name) => (
              <option key={name} value={name}>
                {name}（{entries.filter((e) => e.name === name).length} 条）
              </option>
            ))}
          </select>
        }
      >
        {archive.error && <p className="error-text">{archive.error}</p>}
        {!entries.length && <Empty>还没有抓取到任何心得。</Empty>}
        {entries.length > 0 && (
          <div className="stack">
            {shown.map((e) => (
              <Card key={e.id} title={`${e.name} · ${e.day ?? "某天"}${e.date ? `（${e.date}）` : ""}`}>
                <div className="gewu-row">
                  <div className="gewu-avatar">{initialsOf(e.name)}</div>
                  <div className="gewu-body">
                    <p className="gewu-xinde">{e.xinde}</p>
                    {e.comment ? (
                      <div className="gewu-comment">
                        <span className="badge badge-info">先生点评</span>
                        <p>{e.comment}</p>
                      </div>
                    ) : (
                      <p className="muted small">点评尚未生成。</p>
                    )}
                  </div>
                </div>
              </Card>
            ))}
          </div>
        )}
      </Card>

      {!s?.config?.replyEnabled && s && (
        <Notice tone="info" title="引用回复当前关闭">
          新发心得只会被抓取、归档、点评；不会在群里引用回复。到「机制开关」里手动开启后才会回复。
        </Notice>
      )}
    </div>
  );
}
