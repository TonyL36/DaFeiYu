/** 总览：一句话回答「现在一切正常吗？」——面板 / QQ / 微信 / B站 四在线指示 + 审计链 + 日报本轮结果 + 通道运维。 */
import { useEffect, useState } from "react";
import {
  api,
  errorText,
  opsFixHotupdate,
  opsFixIntegrity,
  opsRestartNapcat,
  opsRestartQqAdapter,
  opsStatus,
} from "../api";
import { Badge, Btn, Card, ConfirmButton, LogLines, Notice, Stat, type Tone } from "../components/ui";
import { fmtDuration, fmtTime } from "../lib/format";
import { usePoll } from "../lib/hooks";
import type {
  BiliStatusData,
  HealthResponse,
  OpsStatusResponse,
  QQStateData,
  Upstream,
  WeChatStateData,
  WechatWatchdogData,
} from "../types";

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

  // 微信看护（可选计划任务）：默认关；打开后每 N 分钟检查一次 sidecar。
  const watchdog = usePoll(() => api<WechatWatchdogData>("GET", "/api/ops/wechat-watchdog"), 30_000);
  const [wdBusy, setWdBusy] = useState(false);
  const [wdError, setWdError] = useState("");
  const [wdInterval, setWdInterval] = useState(5);
  useEffect(() => {
    if (watchdog.data?.intervalMinutes) setWdInterval(watchdog.data.intervalMinutes);
  }, [watchdog.data?.intervalMinutes]);

  async function toggleWatchdog(enabled: boolean): Promise<void> {
    setWdBusy(true);
    setWdError("");
    try {
      await api<WechatWatchdogData>("POST", "/api/ops/wechat-watchdog", {
        body: { enabled, intervalMinutes: wdInterval },
        sudo: enabled ? "打开微信看护任务" : "关闭微信看护任务",
      });
      await watchdog.refresh();
    } catch (error) {
      setWdError(errorText(error));
    } finally {
      setWdBusy(false);
    }
  }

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
                tone={wechatData.listenerRunning && wechatData.clientAlive ? "ok" : "warn"}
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
          title="微信看护（可选）"
          sub="默认关闭；打开后每 N 分钟检查一次 sidecar，重启会把微信窗口拉到前台"
          actions={
            <Btn className="btn-sm" onClick={() => void watchdog.refresh()} disabled={watchdog.loading}>
              刷新
            </Btn>
          }
        >
          {!watchdog.data && <p className="muted">读取中…</p>}
          {watchdog.data && (
            <>
              <div className="stat-row">
                <Stat
                  label="任务"
                  value={watchdog.data.installed ? watchdog.data.state ?? "已安装" : "未安装"}
                  tone={watchdog.data.installed ? "warn" : "ok"}
                />
                <Stat
                  label="间隔"
                  value={watchdog.data.intervalMinutes ? `${watchdog.data.intervalMinutes} 分钟` : "-"}
                />
                <Stat label="下次" value={watchdog.data.nextRun ?? "-"} />
                <Stat label="上次" value={watchdog.data.lastRun ?? "-"} />
                <Stat label="暂停标记" value={watchdog.data.paused ? "有（不再检查）" : "无"} />
              </div>
              <div className="field field-inline">
                <label className="field-inline">
                  <input
                    type="checkbox"
                    checked={watchdog.data.installed}
                    disabled={wdBusy || !watchdog.data.ok}
                    onChange={(event) => void toggleWatchdog(event.target.checked)}
                  />
                  <span>启用看护任务</span>
                </label>
                <span className="field-label">间隔（分钟）</span>
                <input
                  className="input"
                  type="number"
                  min={1}
                  max={1440}
                  value={wdInterval}
                  disabled={wdBusy}
                  onChange={(event) =>
                    setWdInterval(Math.max(1, Math.min(1440, Number(event.target.value) || 5)))
                  }
                />
              </div>
            </>
          )}
          {wdError && <p className="muted">{wdError}</p>}
          {watchdog.data && !watchdog.data.ok && watchdog.data.error && (
            <p className="muted">读不到任务状态：{watchdog.data.error}</p>
          )}
          <p className="muted small">
            没装时不会打扰你。即使开了，也要连续 2 次不健康才重启，且 15 分钟内不重复；微信没在跑会直接跳过。
            想临时暂停：在 data\wechat\ 下建一个空文件 watchdog-paused。
          </p>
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

      <OpsCard />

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

/* ---------- 通道运维 / 一键修复 ---------- */

/** warning 文案 → 红条还是黄条（硬故障红、可能降级黄）。 */
function opsWarningTone(text: string): Tone {
  return /未就绪|未运行|未连上|降级|热更新|未配置/.test(text) ? "danger" : "warn";
}

function adapterResultText(waitMs: number, health: { online: boolean } | null): string {
  const waited = fmtDuration(waitMs);
  const healthText = health
    ? health.online
      ? "控制口健康：在线"
      : "控制口可达，但 QQ 还没连上 NapCat"
    : "面板没配 QQ 控制口令牌，未探测健康";
  return `QQ 适配器已恢复：8081 在 ${waited} 后监听，${healthText}。`;
}

/**
 * 通道运维：启动 / 重启 / 自检 / 修复全在面板上点，不用再手工敲命令、点 .bat。
 *
 * 只读自检走 GET /api/ops/status（不打扰）；四个动作都是 POST，走 sudo 第五道闸（二次密码），
 * 其中重启 NapCat / 修复完整性 / 清除热更新是危险操作，先来一次按钮内的二次确认。
 */
function OpsCard() {
  const ops = usePoll(() => opsStatus(), 20_000);
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<{ tone: Tone; text: string; logTail?: string[] } | null>(null);

  const data: OpsStatusResponse | null = ops.data;
  const disabled = busy !== null;

  async function run(
    key: string,
    task: () => Promise<{ tone: Tone; text: string; logTail?: string[] }>,
  ): Promise<void> {
    setBusy(key);
    setResult(null);
    try {
      setResult(await task());
    } catch (error) {
      setResult({ tone: "danger", text: errorText(error) });
    } finally {
      setBusy(null);
      void ops.refresh();
    }
  }

  function restartAdapter(): void {
    void run("adapter", async () => {
      const res = await opsRestartQqAdapter();
      if (!res.ok) {
        return {
          tone: "danger",
          text: res.error ?? "重启超时：8081 还没监听，先看下面的日志尾行。",
          logTail: res.logTail,
        };
      }
      return { tone: "ok", text: adapterResultText(res.waitedMs, res.health), logTail: res.logTail };
    });
  }

  function restartNapcat(): void {
    void run("napcat", async () => {
      const res = await opsRestartNapcat();
      if (!res.ok) {
        return {
          tone: "danger",
          text: res.error ?? "重启 NapCat 超时：6099 还没监听，先看 logs/napcat.out.log。",
        };
      }
      return {
        tone: "ok",
        text: `NapCat 已重启：6099 在 ${fmtDuration(res.waitedMs)} 后监听，QQ 进程 ${res.qqProcs ?? "-"} 个。${
          res.note ?? "重启后可能需要在 NapCat WebUI 扫码。"
        }`,
      };
    });
  }

  function fixHotupdate(): void {
    void run("hotupdate", async () => {
      const res = await opsFixHotupdate();
      if (!res.ok) return { tone: "danger", text: res.error ?? "清除待应用热更新失败" };
      const before = res.before?.readyVersion ?? "";
      return {
        tone: "ok",
        text: before
          ? `已清除待应用热更新：${before} → （空）。QQ 不会再自动升级，NapCat 兼容性保住了。`
          : "本来就没有待应用的热更新；已重新确认为空串。",
      };
    });
  }

  function fixIntegrity(): void {
    void run("integrity", async () => {
      const res = await opsFixIntegrity();
      const codes = res.results.map((row) => `${row.name} exit=${row.exitCode}`).join("；");
      if (!res.ok) {
        return { tone: "danger", text: `${res.error ?? "修复目录完整性失败"}（${codes}）` };
      }
      return { tone: "ok", text: `目录完整性已修回 Medium（${codes}）。之前被降级的注入 DLL 现在能正常加载。` };
    });
  }

  return (
    <Card
      title="通道运维"
      sub={
        data
          ? `更新于 ${fmtTime(data.at)} · 启动 / 重启 / 自检 / 修复都能在这里点`
          : "正在自检端口与进程…"
      }
      actions={
        <Btn className="btn-sm" onClick={() => void ops.refresh()} disabled={ops.loading || disabled}>
          {ops.loading ? "刷新中…" : "刷新状态"}
        </Btn>
      }
    >
      {ops.error && <p className="error-text">{ops.error}</p>}
      {!data && !ops.error && <p className="muted">读取中…</p>}

      {data && (
        <>
          <div className="chips">
            {data.ports.map((item) => (
              <span
                key={item.name}
                className={`chip${item.listening ? " chip-active" : ""}`}
                title={`${item.name} · 127.0.0.1:${item.port}`}
              >
                <span className={item.listening ? "t-ok" : "t-danger"}>●</span>
                <span>{item.name}</span>
                <span className="chip-hint">{item.port}</span>
              </span>
            ))}
          </div>

          <div className="stat-row">
            <Stat
              label="QQ 适配器"
              value={data.qq.adapterOnline ? "在线" : data.qq.configured ? "未连上" : "未配置令牌"}
              tone={data.qq.adapterOnline ? "ok" : "warn"}
            />
            <Stat
              label="NapCat WebUI"
              value={data.qq.napcatWebui ? "在听" : "没在听"}
              tone={data.qq.napcatWebui ? "ok" : "warn"}
            />
            <Stat label="QQ 版本" value={data.qq.version ?? "-"} />
            <Stat
              label="目录完整性"
              value={data.qq.integrity}
              tone={data.qq.integrity === "Low" ? "danger" : data.qq.integrity === "Unknown" ? "warn" : "ok"}
            />
            <Stat
              label="待应用热更新"
              value={data.qq.hotUpdateReady || "无"}
              tone={data.qq.hotUpdateReady ? "danger" : "ok"}
            />
            <Stat
              label="QQ / 引导进程"
              value={`${data.processes.qq ?? "-"} / ${data.processes.napcatBoot ?? "-"}`}
            />
          </div>

          {data.warnings.map((text) => (
            <Notice key={text} tone={opsWarningTone(text)} title={text} />
          ))}
          {!data.qq.configured && (
            <p className="muted small">
              没读到 QQ 控制口令牌（环境变量与 data/qq/control-token.txt 都没有），“适配器在线”无法判断。
              重启适配器时会把读到的令牌写进新进程的环境。
            </p>
          )}
        </>
      )}

      <div className="toolbar">
        <Btn className="btn-sm" variant="primary" onClick={restartAdapter} disabled={disabled}>
          {busy === "adapter" ? "重启中…（最多 60 秒）" : "重启 QQ 适配器"}
        </Btn>
        <ConfirmButton
          label="重启 NapCat"
          confirmLabel="确认重启（会先关掉本机 QQ）"
          onConfirm={restartNapcat}
          disabled={disabled}
          title="会先关掉本机 QQ 进程，重启后可能需要在 NapCat WebUI 扫码"
        />
        <ConfirmButton
          label="清除待应用热更新"
          confirmLabel="确认清除热更新标记"
          onConfirm={fixHotupdate}
          disabled={disabled}
          title="QQ 自动升级会破坏 NapCat 兼容"
        />
        <ConfirmButton
          label="修复目录完整性"
          confirmLabel="确认修复（可能需要管理员）"
          onConfirm={fixIntegrity}
          disabled={disabled}
          title="把仓库目录与 napcat-shell 的完整性级别修回 Medium"
        />
      </div>
      <p className="muted small">
        重启适配器 / NapCat 最多各等 60 / 90 秒；修复目录完整性需要面板以管理员身份运行，否则会如实失败。
        所有动作都要二次密码并写审计。
      </p>
      {busy === "napcat" && (
        <p className="muted small">正在关闭本机 QQ 进程并重起 NapCat…重启后可能需要在 NapCat WebUI 扫码。</p>
      )}
      {result && <p className={`msg t-${result.tone}`}>{result.text}</p>}
      {result?.logTail && result.logTail.length > 0 && <LogLines lines={result.logTail} empty="日志里还没有内容" />}
    </Card>
  );
}
