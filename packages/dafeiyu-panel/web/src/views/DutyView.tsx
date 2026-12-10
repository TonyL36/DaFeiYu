/**
 * 值守：日报为什么没出？
 *
 * B 站登录/扫码重登已移到「登录」页；本页是 B 站值守、日报、主动看视频、归档与关键词。
 * 所有写操作（跑一轮 / 改关键词）都要二次密码。
 */
import { useEffect, useState } from "react";
import { ApiError, api, errorText } from "../api";
import { ArchiveTail } from "../components/ArchiveTail";
import { Badge, Btn, Card, ConfirmButton, Empty, LogLines, Notice, Stat, type Tone } from "../components/ui";
import { fmtDuration, fmtTime } from "../lib/format";
import { usePoll } from "../lib/hooks";
import type {
  BiliNotebookResponse,
  BiliReportData,
  BiliStatusData,
  BiliWatchedData,
  BiliWatchedRow,
  LoginPollData,
  LoginStartData,
  LoginState,
  QQStateData,
  Upstream,
} from "../types";

interface Msg {
  tone: Tone;
  text: string;
}

interface BiliFilterConfig {
  filterEnabled: boolean;
  minPlay: number;
  minComments: number;
  dropMode: "both" | "either";
  minDurationSec: number;
  maxDurationMin: number;
  deepMinSec: number;
  deepMinPlay: number;
}

const DEFAULT_BILI_FILTER: BiliFilterConfig = {
  filterEnabled: true,
  minPlay: 1000,
  minComments: 10,
  dropMode: "either",
  minDurationSec: 30,
  maxDurationMin: 60,
  deepMinSec: 180,
  deepMinPlay: 1000,
};

const POLL_MS = 2_500;

const STATE_TEXT: Record<LoginState, string> = {
  waiting: "等待扫码",
  scanned: "已扫码，等手机确认",
  ok: "登录成功",
  expired: "二维码已过期",
  unknown: "状态未知",
};

/** B 站扫码登录/重登卡：单独放在「登录」页（QQ / 微信 / B 站登录集中一处）。 */
export function BiliLoginCard() {
  const [qr, setQr] = useState("");
  const [loginKey, setLoginKey] = useState("");
  const [loginState, setLoginState] = useState<LoginState | "">("");
  const [loginMsg, setLoginMsg] = useState<Msg | null>(null);
  const [starting, setStarting] = useState(false);

  async function startLogin() {
    setStarting(true);
    setLoginMsg(null);
    setLoginState("");
    try {
      const result = await api<Upstream<LoginStartData>>("POST", "/api/bili/login/start");
      const payload = result.data;
      if (result.ok && payload?.qr && payload.key) {
        setQr(payload.qr);
        setLoginKey(payload.key);
        setLoginState("waiting");
      } else {
        setQr("");
        setLoginMsg({
          tone: result.reachable ? "warn" : "danger",
          text: payload?.message ?? result.error ?? `发起失败（上游 ${result.upstreamStatus ?? "-"}）`,
        });
      }
    } catch (err) {
      setLoginMsg({ tone: "danger", text: errorText(err) });
    } finally {
      setStarting(false);
    }
  }

  // 轮询扫码结果；终态（ok / expired）自动停。
  useEffect(() => {
    if (!loginKey) return;
    let stopped = false;
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const result = await api<Upstream<LoginPollData>>("POST", "/api/bili/login/poll", { body: { key: loginKey } });
          if (stopped) return;
          const payload = result.data;
          if (payload?.state) setLoginState(payload.state);
          if (payload?.message) setLoginMsg({ tone: "info", text: payload.message });
          if (payload?.state === "ok") {
            stopped = true;
            window.clearInterval(timer);
            setLoginKey("");
            setQr("");
            setLoginMsg({ tone: "ok", text: "登录成功，凭证已由插件写盘。" });
          } else if (payload?.state === "expired") {
            stopped = true;
            window.clearInterval(timer);
            setLoginKey("");
            setQr("");
            setLoginMsg({ tone: "warn", text: "二维码过期了，重新发起一次就行。" });
          }
        } catch (err) {
          if (err instanceof ApiError && err.status === 429) return;
          if (stopped) return;
          stopped = true;
          window.clearInterval(timer);
          setLoginKey("");
          setLoginMsg({ tone: "danger", text: errorText(err) });
        }
      })();
    }, POLL_MS);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [loginKey]);

  return (
    <Card
      title="B 站扫码重登"
      sub="面板只代理请求，不读取、不回显凭证"
      actions={
        <Btn className="btn-sm" onClick={() => void startLogin()} disabled={starting || Boolean(loginKey && qr)}>
          {starting ? "发起中…" : qr ? "重新发起" : "发起扫码"}
        </Btn>
      }
    >
      {!qr && !loginMsg && <p className="muted">点「发起扫码」，用 B 站手机端扫下面的二维码。</p>}
      {qr && (
        <div className="qr-wrap">
          <img className="qr" src={qr} alt="B 站登录二维码" width={220} height={220} />
          <div className="qr-side">
            <Badge tone={loginState === "scanned" ? "info" : "muted"}>
              {loginState ? STATE_TEXT[loginState] : "准备中"}
            </Badge>
            <p className="muted small">二维码有效期有限；过期后重新发起即可。</p>
          </div>
        </div>
      )}
      {loginMsg && <p className={`msg t-${loginMsg.tone}`}>{loginMsg.text}</p>}
    </Card>
  );
}

export function DutyView({ onOpenLogin }: { onOpenLogin: () => void }) {
  const bili = usePoll(() => api<Upstream<BiliStatusData>>("GET", "/api/bili/status"), 15_000);
  const notebook = usePoll(() => api<BiliNotebookResponse>("GET", "/api/bili/notebook"), 30_000);
  const filter = usePoll(() => api<Upstream<{ config: BiliFilterConfig }>>("GET", "/api/bili/filter"), 15_000);
  const qq = usePoll(() => api<Upstream<QQStateData>>("GET", "/api/qq/state"), 15_000);
  const report = usePoll(() => api<Upstream<BiliReportData>>("GET", "/api/bili/report"), 60_000);
  const watched = usePoll(() => api<Upstream<BiliWatchedData>>("GET", "/api/bili/watched", { query: { limit: 60 } }), 60_000);
  const upstream = bili.data;
  const data = upstream?.data;
  const qqData = qq.data?.data;
  const reportData = report.data?.data;
  const watchedData = watched.data?.data;
  const rows: BiliWatchedRow[] = watchedData?.rows ?? [];
  const notebookText = notebook.data?.text ?? "";
  const notebookOpen = notebookText.split(/\r?\n/).filter((line) => /^- \[ \]/.test(line.trim()));
  const notebookDone = notebookText.split(/\r?\n/).filter((line) => /^- \[[xX]\]/.test(line.trim()));

  // 关键词编辑器：以插件当前配置为初值，用户改动后（dirty）不再被轮询覆盖。
  const serverKeywords = data?.config?.keywords ?? [];
  const keywordsText = serverKeywords.join("\n");
  const [kwText, setKwText] = useState("");
  const [kwDirty, setKwDirty] = useState(false);
  const [kwBusy, setKwBusy] = useState(false);
  const [kwMsg, setKwMsg] = useState<Msg | null>(null);

  useEffect(() => {
    if (kwDirty) return;
    setKwText(keywordsText);
  }, [keywordsText, kwDirty]);

  // 低价值筛选：配置在宿主侧确定性执行，面板只改 config.json，下一轮搜索立即生效。
  const serverFilter = filter.data?.data?.config ?? DEFAULT_BILI_FILTER;
  const [filterForm, setFilterForm] = useState<BiliFilterConfig>(DEFAULT_BILI_FILTER);
  const [filterDirty, setFilterDirty] = useState(false);
  const [filterBusy, setFilterBusy] = useState(false);
  const [filterMsg, setFilterMsg] = useState<Msg | null>(null);

  useEffect(() => {
    if (filterDirty) return;
    setFilterForm(serverFilter);
  }, [serverFilter, filterDirty]);

  function patchFilter<K extends keyof BiliFilterConfig>(key: K, value: BiliFilterConfig[K]) {
    setFilterForm((prev) => ({ ...prev, [key]: value }));
    setFilterDirty(true);
  }

  async function saveFilter() {
    setFilterBusy(true);
    setFilterMsg(null);
    try {
      const result = await api<Upstream>("POST", "/api/bili/filter", {
        body: filterForm,
        sudo: "修改 B 站低价值视频筛选",
      });
      if (result.ok) {
        setFilterDirty(false);
        setFilterMsg({ tone: "ok", text: "已保存；下一轮搜索结果就按新门槛过滤。" });
        await filter.refresh();
      } else {
        setFilterMsg({ tone: result.reachable ? "warn" : "danger", text: result.error ?? `上游返回 ${result.upstreamStatus ?? "-"}` });
      }
    } catch (err) {
      setFilterMsg({ tone: "danger", text: errorText(err) });
    } finally {
      setFilterBusy(false);
    }
  }

  const [runBusy, setRunBusy] = useState(false);
  const [runMsg, setRunMsg] = useState<Msg | null>(null);

  async function runNow() {
    setRunBusy(true);
    setRunMsg(null);
    try {
      const result = await api<Upstream>("POST", "/api/bili/run", { sudo: "让它现在跑一轮日报" });
      if (result.ok) setRunMsg({ tone: "ok", text: "已触发一轮；结束后状态卡会自己刷新。" });
      else setRunMsg({ tone: result.reachable ? "warn" : "danger", text: result.error ?? `上游返回 ${result.upstreamStatus ?? "-"}` });
      await bili.refresh();
    } catch (err) {
      setRunMsg({ tone: "danger", text: errorText(err) });
    } finally {
      setRunBusy(false);
    }
  }

  async function saveKeywords() {
    const list = kwText
      .split(/\r?\n/)
      .map((item) => item.trim())
      .filter(Boolean);
    if (list.length > 50) {
      setKwMsg({ tone: "warn", text: "关键词最多 50 个" });
      return;
    }
    setKwBusy(true);
    setKwMsg(null);
    try {
      const result = await api<Upstream>("POST", "/api/bili/config", {
        body: { keywords: list },
        sudo: "修改 B 站关注关键词",
      });
      if (result.ok) {
        setKwDirty(false);
        setKwMsg({ tone: "ok", text: list.length ? `已保存 ${list.length} 个关键词` : "已清空，插件将用内置关键词" });
        await bili.refresh();
      } else {
        setKwMsg({ tone: result.reachable ? "warn" : "danger", text: result.error ?? `上游返回 ${result.upstreamStatus ?? "-"}` });
      }
    } catch (err) {
      setKwMsg({ tone: "danger", text: errorText(err) });
    } finally {
      setKwBusy(false);
    }
  }

  return (
    <div className="stack">
      {qqData && !qqData.online && (
        <Notice tone="warn" title="QQ 当前离线，日报可能发不出去">
          已离线 {fmtDuration(qqData.offlineMs)}（最后在线 {fmtTime(qqData.lastOnlineAt)}）。
          <Btn className="btn-sm" onClick={onOpenLogin}>
            去登录页一键重登
          </Btn>
        </Notice>
      )}
      {upstream && !upstream.ok && (
        <Notice tone="warn" title="读不到 B 站插件状态">
          {upstream.reachable ? `上游返回 ${upstream.upstreamStatus ?? "-"}` : upstream.error ?? "连接失败"}
          。插件没起来时，扫码与「主动看视频」也会失败。
        </Notice>
      )}

      <div className="grid">
        <Card
          title="B 站状态"
          sub={bili.at ? `更新于 ${fmtTime(bili.at)}` : "读取中…"}
          actions={
            <Btn className="btn-sm" onClick={() => void bili.refresh()} disabled={bili.loading}>
              刷新
            </Btn>
          }
        >
          {upstream?.ok && data ? (
            <div className="stat-row">
              <Stat
                label="登录"
                value={data.loggedIn === undefined ? "-" : data.loggedIn ? "已登录" : "未登录"}
                tone={data.loggedIn === undefined ? "muted" : data.loggedIn ? "ok" : "warn"}
              />
              <Stat label="今天跑过" value={data.ranToday === undefined ? "-" : data.ranToday ? "是" : "否"} />
              <Stat label="今天选中" value={data.pickedToday ?? "-"} />
              <Stat label="上次运行" value={fmtTime(data.lastRunAt)} />
              <Stat label="语音识别" value={data.asrReady ? "就绪" : data.asrInstalling ? "安装中" : "未就绪"} />
              <Stat label="模型" value={data.asrModelReady ? "已就绪" : data.asrInstalling ? "安装中" : "未就绪"} />
              <Stat label="插件版本" value={data.version ?? "-"} />
              {data.lastWhy && (
                <div className="stat stat-wide">
                  <span className="stat-label">上次原因</span>
                  <b>{String(data.lastWhy)}</b>
                </div>
              )}
              {Array.isArray(data.missingDeps) && data.missingDeps.length > 0 && (
                <div className="stat stat-wide">
                  <span className="stat-label">缺依赖</span>
                  <b className="t-warn">{data.missingDeps.join(" / ")}</b>
                </div>
              )}
            </div>
          ) : (
            <p className="muted">{upstream ? "上游没给出状态" : "读取中…"}</p>
          )}

          <div className="toolbar">
            <ConfirmButton
              label="主动看视频"
              confirmLabel="确认让它现在跑一轮"
              variant="primary"
              confirmVariant="primary"
              disabled={runBusy}
              onConfirm={() => void runNow()}
            />
            <span className="muted small">同一时刻只跑一轮；60 秒内重复点会被拒（409 / 429 会原样提示）</span>
          </div>
          {runMsg && <p className={`msg t-${runMsg.tone}`}>{runMsg.text}</p>}
        </Card>
      </div>

      <Card
        title="B站小本本"
        sub={`只属于 B站，与 QQ/微信 隔离；文件 ${notebook.data?.path ?? ".dsh/bili-duty/notebook.md"}`}
        actions={
          <Btn className="btn-sm" onClick={() => void notebook.refresh()} disabled={notebook.loading}>
            {notebook.loading ? "读取中…" : "刷新"}
          </Btn>
        }
      >
        {notebook.error && <p className="error-text">{notebook.error}</p>}
        {notebook.data?.error && <p className="error-text">{notebook.data.error}</p>}
        {!notebook.data && !notebook.error && <p className="muted">读取中…</p>}
        {notebook.data && !notebook.data.exists && (
          <Empty>还没有 B站小本本。B站跑过一轮后，它会把值得跨轮记住的事写进 notebook.md。</Empty>
        )}
        {notebook.data?.exists && notebookOpen.length === 0 && notebookDone.length === 0 && (
          <p className="muted">小本本是空的。它只记录 B站 侧值得跨轮记住的事，不会碰 QQ/微信。</p>
        )}
        {notebookOpen.length > 0 && (
          <div className="field">
            <span className="field-label">未了结（只有这些会被 B站 值班/私信读到）</span>
            <ul className="memory-segments">
              {notebookOpen.map((line, index) => (
                <li key={`open-${index}`}>
                  <p className="memory-text">{line.replace(/^- \[ \]\s*/, "")}</p>
                </li>
              ))}
            </ul>
          </div>
        )}
        {notebookDone.length > 0 && (
          <details className="notebook-done">
            <summary className="muted small">已了结 {notebookDone.length} 条（仅回看）</summary>
            <ul className="memory-segments">
              {notebookDone.map((line, index) => (
                <li key={`done-${index}`}>
                  <p className="memory-text">{line.replace(/^- \[[xX]\]\s*/, "")}</p>
                </li>
              ))}
            </ul>
          </details>
        )}
      </Card>

      <Card
        title="关注关键词"
        sub="一行一个，插件按这些词搜视频；清空则用插件内置的那几组"
        actions={
          <ConfirmButton
            label="保存"
            confirmLabel="确认保存"
            variant="primary"
            confirmVariant="primary"
            disabled={kwBusy || !kwDirty}
            onConfirm={() => void saveKeywords()}
          />
        }
      >
        <div className="compose">
          <textarea
            className="textarea"
            rows={6}
            spellCheck={false}
            placeholder={"AI\n算法\n国际新闻"}
            value={kwText}
            onChange={(event) => {
              setKwText(event.target.value);
              setKwDirty(true);
            }}
          />
          <div className="compose-foot">
            <span className="muted small">
              {serverKeywords.length} 个生效中{kwDirty ? " · 有未保存修改" : ""}
            </span>
            <span className="muted small">保存需二次密码</span>
          </div>
          {kwMsg && <p className={`msg t-${kwMsg.tone}`}>{kwMsg.text}</p>}
        </div>
      </Card>

      <Card
        title="低价值视频筛选"
        sub="宿主在搜索结果里直接过滤，换关键词也能继续生效；保存需二次密码"
        actions={
          <ConfirmButton
            label="保存"
            confirmLabel="确认保存"
            variant="primary"
            confirmVariant="primary"
            disabled={filterBusy || !filterDirty || !filter.data?.ok}
            onConfirm={() => void saveFilter()}
          />
        }
      >
        {!filter.data?.ok && (
          <Notice tone="warn" title="读不到筛选配置">
            {filter.data?.error ?? "面板读不到配置，保存也已禁用。"}
          </Notice>
        )}
        <div className="field">
          <label className="checkbox-line">
            <input
              type="checkbox"
              checked={filterForm.filterEnabled}
              onChange={(event) => patchFilter("filterEnabled", event.target.checked)}
            />
            <span>开启低价值筛选</span>
          </label>
          <span className="field-hint">关闭后搜索结果原样交给值班模型，不再丢任何候选。</span>
        </div>
        <div className="field">
          <span className="field-label">丢人条件</span>
          <select
            className="input"
            value={filterForm.dropMode}
            onChange={(event) => patchFilter("dropMode", event.target.value as BiliFilterConfig["dropMode"])}
          >
            <option value="both">播放和评论都不足才丢（保守）</option>
            <option value="either">播放或评论任一不足就丢（激进）</option>
          </select>
          <span className="field-hint">“没人看或没人评”用激进；怕误杀小圈子好片就用保守。</span>
        </div>
        <div className="field">
          <span className="field-label">最低播放量 / 最低评论数</span>
          <div className="toolbar">
            <input
              className="input"
              type="number"
              min={0}
              max={100000}
              value={filterForm.minPlay}
              onChange={(event) => patchFilter("minPlay", Number(event.target.value))}
            />
            <input
              className="input"
              type="number"
              min={0}
              max={100000}
              value={filterForm.minComments}
              onChange={(event) => patchFilter("minComments", Number(event.target.value))}
            />
          </div>
          <span className="field-hint">评论数填 0 = 不按评论过滤；深度稿达到下面阈值时播放门槛自动放宽。</span>
        </div>
        <div className="field">
          <span className="field-label">最短时长（秒）/ 最长时长（分钟）</span>
          <div className="toolbar">
            <input
              className="input"
              type="number"
              min={0}
              max={3600}
              value={filterForm.minDurationSec}
              onChange={(event) => patchFilter("minDurationSec", Number(event.target.value))}
            />
            <input
              className="input"
              type="number"
              min={1}
              max={600}
              value={filterForm.maxDurationMin}
              onChange={(event) => patchFilter("maxDurationMin", Number(event.target.value))}
            />
          </div>
        </div>
        <div className="field">
          <span className="field-label">深度稿放宽：时长 ≥ 秒 且播放 ≥</span>
          <div className="toolbar">
            <input
              className="input"
              type="number"
              min={0}
              max={3600}
              value={filterForm.deepMinSec}
              onChange={(event) => patchFilter("deepMinSec", Number(event.target.value))}
            />
            <input
              className="input"
              type="number"
              min={0}
              max={100000}
              value={filterForm.deepMinPlay}
              onChange={(event) => patchFilter("deepMinPlay", Number(event.target.value))}
            />
          </div>
          <span className="field-hint">满足这条就不算低播放，避免把长视频里的冷门好片一刀切。</span>
        </div>
        <p className="muted small">
          当前生效：播放 &lt; {filterForm.minPlay} · 评论 &lt; {filterForm.minComments} · {filterForm.dropMode === "both" ? "两项都不足才丢" : "任一不足就丢"}
          {filterDirty ? " · 有未保存修改" : ""}
        </p>
        {filterMsg && <p className={`msg t-${filterMsg.tone}`}>{filterMsg.text}</p>}
      </Card>

      <Card
        title="B 站日报"
        sub={reportData?.day ? `${reportData.day}${reportData.file ? ` · ${reportData.file}` : ""}` : "读自插件，只读"}
        actions={
          <Btn className="btn-sm" onClick={() => void report.refresh()} disabled={report.loading}>
            刷新
          </Btn>
        }
      >
        {report.error && <p className="error-text">{report.error}</p>}
        {report.data && !report.data.ok && (
          <Notice tone={report.data.reachable ? "warn" : "danger"} title="读不到日报正文">
            {report.data.reachable ? `插件返回 ${report.data.upstreamStatus ?? "-"}` : report.data.error ?? "连接失败"}
          </Notice>
        )}
        {report.data?.ok && reportData?.exists === false && (
          <Empty>今天还没有日报（今天还没跑，或设置里关了日报）。</Empty>
        )}
        {report.data?.ok && reportData?.exists !== false && (
          <LogLines lines={(reportData?.text ?? "").split(/\r?\n/)} empty="日报是空的" />
        )}
      </Card>

      <Card
        title="它刷过的视频"
        sub={`读自插件归档 ${watchedData?.month ?? ""} · 含跳过的 · 共 ${watchedData?.total ?? "-"} 条`}
        actions={
          <Btn className="btn-sm" onClick={() => void watched.refresh()} disabled={watched.loading}>
            刷新
          </Btn>
        }
      >
        {watched.error && <p className="error-text">{watched.error}</p>}
        {watched.data && !watched.data.ok && (
          <Notice tone={watched.data.reachable ? "warn" : "danger"} title="读不到「它刷过的视频」">
            {watched.data.error ?? "归档读不出来"}
          </Notice>
        )}
        {watched.data?.ok && rows.length === 0 && (
          <Empty>这个月的归档里还没有记录——它跑过一轮后，看过与跳过的都会写进归档。</Empty>
        )}
        {rows.length > 0 && (
          <div className="file-list">
            {rows.map((row) => (
              <div key={`${row.bvid ?? "?"}@${row.day ?? ""}`} className="file-item">
                <span>
                  <Badge tone={row.picked ? "ok" : "muted"}>{row.picked ? "选中" : "跳过"}</Badge>{" "}
                  {row.title || row.bvid || "（无标题）"}
                </span>
                <span className="muted small">
                  {row.day ?? "-"} · {row.up || "未知 UP"}
                  {row.tier ? ` · ${row.tier}` : ""}
                  {row.why ? ` · ${row.why}` : ""}
                </span>
              </div>
            ))}
          </div>
        )}
      </Card>

      <Card title="推送归档" sub="发给主人的日报/私信正文，只读">
        <ArchiveTail kind="pushes_qq" lines={200} />
      </Card>
    </div>
  );
}
