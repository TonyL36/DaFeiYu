/** 总览：一句话回答「现在一切正常吗？」——面板 / QQ / 微信 / B站 四在线指示 + 审计链 + 日报本轮结果。 */
import { api } from "../api";
import { Badge, Btn, Card, Notice, Stat, type Tone } from "../components/ui";
import { fmtDuration, fmtTime } from "../lib/format";
import { usePoll } from "../lib/hooks";
import type { BiliStatusData, HealthResponse, QQStateData, Upstream, WeChatStateData } from "../types";

export function OverviewView({
  onOpenDuty,
  onOpenQq,
  onOpenWechat,
  onOpenLogin,
}: {
  onOpenDuty: () => void;
  onOpenQq: () => void;
  onOpenWechat: () => void;
  onOpenLogin: () => void;
}) {
  const health = usePoll(() => api<HealthResponse>("GET", "/api/health"), 15_000);
  const qq = usePoll(() => api<Upstream<QQStateData>>("GET", "/api/qq/state"), 12_000);
  const wechat = usePoll(() => api<Upstream<WeChatStateData>>("GET", "/api/wechat/state"), 12_000);
  const bili = usePoll(() => api<Upstream<BiliStatusData>>("GET", "/api/bili/status"), 15_000);

  const audit = health.data?.audit;
  const qqUpstream = qq.data;
  const qqData = qqUpstream?.data;
  const qqConfigured = qqUpstream?.configured !== false;
  const wechatUpstream = wechat.data;
  const wechatData = wechatUpstream?.data;
  const wechatConfigured = wechatUpstream?.configured !== false;
  const biliUpstream = bili.data;
  const biliData = biliUpstream?.data;

  // 一句话结论：任一「硬故障」是 danger，任一「降级」是 warn，否则 ok。
  const problems: string[] = [];
  const warnings: string[] = [];
  if (health.error) problems.push("面板自检失败");
  if (audit && !audit.ok) problems.push(`审计链断于 #${audit.brokenAtSeq}`);
  if (qqUpstream && qqConfigured && !qqUpstream.ok) problems.push("QQ 控制口连不上");
  if (wechatUpstream && wechatConfigured && !wechatUpstream.ok) problems.push("微信控制口连不上");
  if (biliUpstream && !biliUpstream.ok) warnings.push("B 站插件无响应");
  if (qqUpstream && !qqConfigured) warnings.push("QQ 控制口未配置");
  if (wechatUpstream && !wechatConfigured) warnings.push("微信控制口未配置");
  if (qqUpstream?.ok && qqData && !qqData.online) warnings.push("QQ 离线");
  if (wechatUpstream?.ok && wechatData && !wechatData.online) warnings.push("微信离线");
  if (biliUpstream?.ok && biliData && biliData.loggedIn === false) warnings.push("B 站未登录");
  if (biliUpstream?.ok && biliData && biliData.ranToday === false) warnings.push("今天日报还没跑");

  const verdict: { tone: Tone; text: string } = problems.length
    ? { tone: "danger", text: `有 ${problems.length} 项需要处理：${problems.join("、")}` }
    : warnings.length
      ? { tone: "warn", text: `整体可用，但有 ${warnings.length} 项需留意：${warnings.join("、")}` }
      : { tone: "ok", text: "现在一切正常：面板、QQ、微信、B 站都在线，审计链完好。" };

  return (
    <div className="stack">
      <Notice tone={verdict.tone} title={verdict.text}>
        <span className="muted small">更新于 {fmtTime(health.at || qq.at || wechat.at || bili.at)}</span>
      </Notice>

      {!upstreamHealthy(qqUpstream) && (
        <Notice tone="danger" title="QQ 控制口连不上">
          {qqUpstream?.reachable ? `上游返回 ${qqUpstream.upstreamStatus ?? "-"}` : qqUpstream?.error ?? "连接失败"}
          。
          <Btn className="btn-sm" onClick={onOpenQq}>
            去 QQ 页看证据与重登
          </Btn>
        </Notice>
      )}
      {qqUpstream && !qqConfigured && (
        <Notice tone="warn" title="QQ 控制口未配置">
          {qqUpstream.error ?? "面板没有 DAFEIYU_QQ_CONTROL_TOKEN"}。在启动面板的环境里补上同名变量后重启面板，才能读取 QQ
          状态。
        </Notice>
      )}
      {qqUpstream?.ok && qqData && !qqData.online && (
        <Notice tone="warn" title="QQ 当前离线">
          已离线 {fmtDuration(qqData.offlineMs)}（最后在线 {fmtTime(qqData.lastOnlineAt)}）。
          <Btn className="btn-sm" onClick={onOpenLogin}>
            一键重登
          </Btn>
        </Notice>
      )}
      {wechatUpstream && !wechatConfigured && (
        <Notice tone="warn" title="微信控制口未配置">
          {wechatUpstream.error ?? "面板没有 DAFEIYU_WECHAT_CONTROL_TOKEN"}。在启动面板的环境里补上同名变量后重启面板，才能读取微信
          状态。
          <Btn className="btn-sm" onClick={onOpenWechat}>
            去微信页
          </Btn>
        </Notice>
      )}
      {wechatUpstream?.ok && wechatData && !wechatData.online && (
        <Notice tone="warn" title="微信当前离线">
          已离线 {fmtDuration(wechatData.offlineMs)}（最后在线 {fmtTime(wechatData.lastOnlineAt)}）。
          {wechatData.sidecarReachable
            ? wechatData.clientAlive
              ? "sidecar 可达、微信客户端也在，但探针已经超时。"
              : `sidecar 可达，但微信客户端没在运行${wechatData.sidecarError ? `（${wechatData.sidecarError}）` : ""}。`
            : "sidecar 探活失败（微信进程或 sidecar 没起来）。"}
          <Btn className="btn-sm" onClick={onOpenLogin}>
            去登录页重连
          </Btn>
        </Notice>
      )}
      {biliUpstream && !biliUpstream.ok && (
        <Notice tone="warn" title="B 站插件没响应">
          {biliUpstream.reachable ? `上游返回 ${biliUpstream.upstreamStatus ?? "-"}` : biliUpstream.error ?? "连接失败"}
          。
          <Btn className="btn-sm" onClick={onOpenDuty}>
            去值守页
          </Btn>
        </Notice>
      )}
      {biliUpstream?.ok && biliData && biliData.loggedIn === false && (
        <Notice tone="warn" title="B 站未登录">
          日报拿不到数据。
          <Btn className="btn-sm" onClick={onOpenDuty}>
            去扫码重登
          </Btn>
        </Notice>
      )}

      <div className="grid">
        <Card
          title="面板"
          sub={health.data ? `${health.data.host}:${health.data.port} · v${health.data.version}` : "读取中…"}
        >
          {health.error && <p className="error-text">{health.error}</p>}
          {health.data && (
            <div className="stat-row">
              <Stat label="已运行" value={fmtDuration(health.data.uptimeSec * 1000)} />
              <Stat label="审计条数" value={health.data.audit.count} />
              <Stat
                label="审计链"
                value={health.data.audit.ok ? "完好" : `断于 #${health.data.audit.brokenAtSeq}`}
                tone={health.data.audit.ok ? "ok" : "danger"}
              />
            </div>
          )}
        </Card>

        <Card
          title="QQ"
          sub={qq.at ? `更新于 ${fmtTime(qq.at)}` : "读取中…"}
          actions={
            <Btn className="btn-sm" onClick={() => void qq.refresh()} disabled={qq.loading}>
              刷新
            </Btn>
          }
        >
          {!qqUpstream && <p className="muted">读取中…</p>}
          {qqUpstream && (
            <div className="stat-row">
              <Stat
                label="连接状态"
                value={qqData ? (qqData.online ? "在线" : "离线") : "未知"}
                tone={qqData ? (qqData.online ? "ok" : "warn") : "muted"}
              />
              <Stat label="反向 WS 连接数" value={qqData?.connections ?? "-"} />
              <Stat label="离线时长" value={qqData ? fmtDuration(qqData.offlineMs) : "-"} />
              <Stat label="自动回复" value={qqData ? (qqData.agentEnabled ? "开" : "关") : "-"} />
              <Stat label="视觉" value={qqData ? (qqData.visionEnabled ? "开" : "关") : "-"} />
              <Stat label="人设来源" value={qqData?.personaSource ?? "-"} />
            </div>
          )}
        </Card>

        <Card
          title="微信"
          sub={wechat.at ? `更新于 ${fmtTime(wechat.at)}` : "读取中…"}
          actions={
            <Btn className="btn-sm" onClick={() => void wechat.refresh()} disabled={wechat.loading}>
              刷新
            </Btn>
          }
        >
          {!wechatUpstream && <p className="muted">读取中…</p>}
          {wechatUpstream && !wechatConfigured && <p className="muted">未配置 DAFEIYU_WECHAT_CONTROL_TOKEN</p>}
          {wechatUpstream && wechatConfigured && !wechatUpstream.ok && (
            <p className="muted">上游不可达：{wechatUpstream.error ?? `返回 ${wechatUpstream.upstreamStatus ?? "-"}`}</p>
          )}
          {wechatUpstream?.ok && wechatData && (
            <div className="stat-row">
              <Stat
                label="连接状态"
                value={wechatData.online ? "在线" : "离线"}
                tone={wechatData.online ? "ok" : "warn"}
              />
              <Stat
                label="sidecar"
                value={wechatData.sidecarReachable ? "可达" : "探活失败"}
                tone={wechatData.sidecarReachable ? "ok" : "warn"}
              />
              <Stat
                label="客户端"
                value={wechatData.clientAlive ? "在跑" : "没在跑"}
                tone={wechatData.clientAlive ? "ok" : "warn"}
              />
              <Stat label="离线时长" value={fmtDuration(wechatData.offlineMs)} />
              <Stat label="自己" value={wechatData.selfWxid ? `${wechatData.selfNick || "?"}（${wechatData.selfWxid}）` : "-"} />
              <Stat label="主人" value={wechatData.ownerWxid ? `${wechatData.ownerAlias || "?"}（${wechatData.ownerWxid}）` : "-"} />
              <Stat
                label="监听线程"
                value={wechatData.listenerRunning ? "运行中" : "已停"}
                tone={wechatData.listenerRunning ? "ok" : "warn"}
              />
              <Stat label="自动回复" value={wechatData.agentEnabled ? "开" : "关"} />
              <Stat label="受限回复" value={wechatData.guestAgentEnabled ? "开" : "关"} />
              <Stat label="群白名单" value={wechatData.groupWhitelist.length} />
              <Stat label="插件" value={wechatData.plugins.length ? wechatData.plugins.join(" / ") : "无"} />
              <Stat label="人设来源" value={wechatData.personaSource || "-"} />
            </div>
          )}
        </Card>

        <Card
          title="B 站值班 · 日报本轮"
          sub={bili.at ? `更新于 ${fmtTime(bili.at)}` : "读取中…"}
          actions={
            <Btn className="btn-sm" onClick={() => void bili.refresh()} disabled={bili.loading}>
              刷新
            </Btn>
          }
        >
          {biliUpstream && !biliUpstream.ok && <p className="muted">上游不可达：{biliUpstream.error ?? "连接失败"}</p>}
          {biliUpstream?.ok && biliData && (
            <div className="stat-row">
              <Stat
                label="今天跑过"
                value={biliData.ranToday === undefined ? "-" : biliData.ranToday ? "是" : "否"}
                tone={biliData.ranToday === undefined ? "muted" : biliData.ranToday ? "ok" : "warn"}
              />
              <Stat label="今天选中" value={biliData.pickedToday ?? "-"} />
              <Stat label="上次运行" value={fmtTime(biliData.lastRunAt)} />
              <Stat
                label="登录"
                value={biliData.loggedIn === undefined ? "-" : biliData.loggedIn ? "已登录" : "未登录"}
                tone={biliData.loggedIn === undefined ? "muted" : biliData.loggedIn ? "ok" : "warn"}
              />
              {biliData.lastWhy && (
                <div className="stat stat-wide">
                  <span className="stat-label">上次原因</span>
                  <b>{String(biliData.lastWhy)}</b>
                </div>
              )}
            </div>
          )}
        </Card>
      </div>

      <div className="toolbar">
        <Badge tone={verdict.tone}>总览</Badge>
        <Btn className="btn-sm" onClick={() => void health.refresh()}>
          重新自检
        </Btn>
        <Btn className="btn-sm" onClick={onOpenDuty}>
          去值守页
        </Btn>
        <Btn className="btn-sm" onClick={onOpenQq}>
          去 QQ 页
        </Btn>
        <Btn className="btn-sm" onClick={onOpenWechat}>
          去微信页
        </Btn>
        <Btn className="btn-sm" onClick={onOpenLogin}>
          去登录页
        </Btn>
      </div>
    </div>
  );
}

/** `undefined`（还没拉到）不算故障，只有「拿到且 ok=false 且已配置」才算。 */
function upstreamHealthy(upstream: Upstream | null | undefined): boolean {
  if (!upstream) return true;
  return upstream.ok || upstream.configured === false;
}
