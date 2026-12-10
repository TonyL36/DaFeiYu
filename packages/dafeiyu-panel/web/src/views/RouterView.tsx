/**
 * 模型路由「多级选择」：L1/L2/看图分别用哪家 API？
 *
 * 只读展示路由注册表（供应商 / 模型 / 有没有 key）+ 当前选择 + 路由健康；
 * 改写（保存选择、跑测试）要二次密码。真源是路由进程读的 `data/router/selection.json`，
 * 改完即时生效，不用重启路由 / QQ / 微信。
 */
import { useEffect, useMemo, useState } from "react";
import { api, errorText } from "../api";
import { Badge, Btn, Card, Notice, Stat } from "../components/ui";
import type { RouterStateResponse, RouterTestResponse, RouterImportResponse } from "../types";
import { usePoll } from "../lib/hooks";

const CATEGORIES: { key: string; label: string; sub: string }[] = [
  { key: "chat", label: "简单闲聊（L1）", sub: "短问答、日常对话 → 免费档" },
  { key: "vision", label: "看图（L1）", sub: "收到图片时走这里" },
  { key: "coding", label: "编码（L2）", sub: "写代码 / 调试 / 算法" },
  { key: "complex", label: "复杂 / 长文（L2）", sub: "长输入、分析、规划" },
];

const CATEGORY_KEYS = CATEGORIES.map((c) => c.key);

function providerLabel(p: { name: string; model: string; tier: string; hasKey: boolean }): string {
  return `${p.name} · ${p.model} · ${p.tier}${p.hasKey ? "" : "（缺 key）"}`;
}

export function RouterView() {
  const state = usePoll(() => api<RouterStateResponse>("GET", "/api/router/state"), 15_000);
  const [form, setForm] = useState<Record<string, string>>({});
  const [ready, setReady] = useState(false);
  const [saveMsg, setSaveMsg] = useState<{ tone: "ok" | "danger" | "warn"; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [test, setTest] = useState<RouterTestResponse | null>(null);
  const [testing, setTesting] = useState(false);
  const [testErr, setTestErr] = useState("");
  const [importing, setImporting] = useState(false);
  const [importMsg, setImportMsg] = useState<{ tone: "ok" | "danger" | "warn"; text: string } | null>(null);

  // 首次拿到数据时初始化表单：优先当前选择，否则按「类别默认匹配 + 有 key」兜底。
  useEffect(() => {
    if (ready || !state.data) return;
    const defaults: Record<string, string> = {};
    for (const cat of CATEGORY_KEYS) {
      const selected = state.data.selection?.[cat];
      const fallback = state.data.providers.find(
        (p) => p.category === cat && p.enabled && p.hasKey,
      );
      const value = selected ?? fallback?.name ?? "";
      if (value) defaults[cat] = value;
    }
    setForm(defaults);
    setReady(true);
  }, [state.data, ready]);

  const providers = useMemo(() => state.data?.providers ?? [], [state.data]);

  async function save() {
    setSaving(true);
    setSaveMsg(null);
    try {
      await api("POST", "/api/router/selection", {
        body: form,
        sudo: "改模型路由分级选择",
      });
      setSaveMsg({ tone: "ok", text: "已保存，路由已即时生效（无需重启）。" });
      void state.refresh();
    } catch (err) {
      setSaveMsg({ tone: "danger", text: errorText(err) });
    } finally {
      setSaving(false);
    }
  }

  async function runTest() {
    setTesting(true);
    setTest(null);
    setTestErr("");
    try {
      const result = await api<RouterTestResponse>("POST", "/api/router/test", {
        sudo: "跑一次路由两级探活（一短一长）",
      });
      setTest(result);
    } catch (err) {
      setTestErr(errorText(err));
    } finally {
      setTesting(false);
    }
  }

  async function importFrom3080() {
    setImporting(true);
    setImportMsg(null);
    try {
      const result = await api<RouterImportResponse>("POST", "/api/router/import", {
        sudo: "从 3080（DSH 设置）导入供应商到路由",
      });
      if (result.ok) {
        setImportMsg({
          tone: result.count ? "ok" : "warn",
          text: result.count
            ? `已导入 ${result.count} 个供应商：${(result.imported ?? []).join(" / ")}。已热重载，可直接在下面选择。`
            : "没有新供应商可导入（3080 里配的都已存在，或没有新增）。",
        });
      } else {
        setImportMsg({ tone: "danger", text: result.error ?? "导入失败" });
      }
      void state.refresh();
    } catch (err) {
      setImportMsg({ tone: "danger", text: errorText(err) });
    } finally {
      setImporting(false);
    }
  }

  const reachable = state.data?.health.reachable ?? false;

  return (
    <div className="stack">
      <Card
        title="模型路由分级选择"
        sub="L1（简单/看图）与 L2（编码/复杂）分别用哪家 API；DeepSeek 官方作为 429/5xx 时的自动兜底"
        actions={
          <Btn className="btn-sm" onClick={() => void state.refresh()} disabled={state.loading}>
            刷新
          </Btn>
        }
      >
        {state.error && <p className="error-text">{state.error}</p>}

        {!reachable && (
          <Notice tone="danger" title="路由不可达（127.0.0.1:8787）">
            模型代理没在跑，这里改选择也不会生效。先看 logs/router.err.log。
          </Notice>
        )}

        {reachable && state.data && (
          <>
            <div className="stat-row">
              <Stat label="供应商数" value={providers.length} />
              <Stat label="缺 key" value={providers.filter((p) => !p.hasKey).length} tone={providers.some((p) => !p.hasKey) ? "warn" : "ok"} />
              <Stat label="路由健康" value={state.data.health.upstreamStatus === 200 ? "OK" : "异常"} tone={state.data.health.upstreamStatus === 200 ? "ok" : "danger"} />
            </div>

            <div className="field-stack">
              {CATEGORIES.map((cat) => {
                const value = form[cat.key] ?? "";
                const chosen = providers.find((p) => p.name === value);
                return (
                  <div className="field" key={cat.key}>
                    <div className="field-head">
                      <span className="field-label">{cat.label}</span>
                      <span className="muted small">{cat.sub}</span>
                    </div>
                    <select
                      className="input"
                      value={value}
                      onChange={(event) => setForm({ ...form, [cat.key]: event.target.value })}
                    >
                      {!value && <option value="">（未选择，走默认路由）</option>}
                      {providers
                        .filter((p) => p.enabled)
                        .sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100))
                        .map((p) => (
                          <option key={p.name} value={p.name} disabled={!p.hasKey}>
                            {providerLabel(p)}
                          </option>
                        ))}
                    </select>
                    {chosen && !chosen.hasKey && <span className="error-text small">这个供应商缺 key，选中也不会生效</span>}
                  </div>
                );
              })}
            </div>

            <div className="toolbar">
              <Btn variant="primary" onClick={() => void save()} disabled={saving || !reachable}>
                {saving ? "保存中…" : "保存选择（要二次密码）"}
              </Btn>
              <Btn onClick={() => void runTest()} disabled={testing || !reachable}>
                {testing ? "测试中…" : "跑一次两级探活"}
              </Btn>
              <Btn onClick={() => void importFrom3080()} disabled={importing || !reachable}>
                {importing ? "导入中…" : "从 3080 导入供应商"}
              </Btn>
              {saveMsg && <span className={`msg t-${saveMsg.tone}`}>{saveMsg.text}</span>}
            </div>
            {importMsg && <p className={`msg t-${importMsg.tone}`}>{importMsg.text}</p>}
          </>
        )}
      </Card>

      {test && (
        <Card title="路由探活结果" sub="一短（L1）一长（L2），只验证路由通不通，不判断内容质量">
          <div className="grid">
            {(["chat", "complex"] as const).map((key) => {
              const r = test.results[key];
              const content = (r?.data as { choices?: { message?: { content?: string } }[] } | undefined)
                ?.choices?.[0]?.message?.content;
              return (
                <Card key={key} title={key === "chat" ? "L1 简单" : "L2 复杂/长文"}>
                  <p className="muted small">
                    {r ? (
                      <Badge tone={r.ok ? "ok" : "danger"}>{r.ok ? `HTTP ${r.upstreamStatus}` : `失败 ${r.upstreamStatus ?? "-"}`}</Badge>
                    ) : (
                      <Badge tone="muted">无结果</Badge>
                    )}
                  </p>
                  {content && <p className="mono small">{String(content).slice(0, 120)}</p>}
                  {r?.error && <p className="error-text small">{r.error}</p>}
                </Card>
              );
            })}
          </div>
        </Card>
      )}

      {testErr && <Notice tone="danger" title="测试失败">{testErr}</Notice>}

      <Card title="兜底说明" sub="按 providers.yml 的 priority 自动降级，不在这里选">
        <p className="muted small">
          L1 失败（智谱 429/5xx）会<strong>先升到 L2</strong>：yuyu 通用 → yuyu 编码 → 最后才是 DeepSeek 官方；
          L2 失败不会降回 L1。带 <code>terminal</code> 标记的供应商（现在只有
          <code>deepseek-fallback</code>）永远排在链尾。想改顺序或换供应商，编辑
          <code> dafeiyu.providers.yml</code> 后重启路由（<code>scripts\restart-service.ps1 -Service router</code>）。
        </p>
      </Card>
    </div>
  );
}
