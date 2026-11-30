/**
 * 应用外壳：密码闸门 + 六导航 + 二次密码弹窗。
 *
 * 导航按**任务**划分（设计 §3 信息架构）：总览 / 对话 / 人设 / 值守 / 账号 / 设置。
 * 每页首屏只回答一个问题，旧版四个 tab 的功能各自有归属，不丢功能。
 */
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  authState,
  clearSudoAuth,
  errorText,
  loginWithPassword,
  logout,
  onUnauthorized,
  setSudoPrompter,
  setupPassword,
} from "./api";
import { SudoDialog, type SudoAsk } from "./components/SudoDialog";
import { Btn } from "./components/ui";
import { AccountView } from "./views/AccountView";
import { ConversationsView } from "./views/ConversationsView";
import { DutyView } from "./views/DutyView";
import { OverviewView } from "./views/OverviewView";
import { PersonaView } from "./views/PersonaView";
import { SettingsView } from "./views/SettingsView";

type Tab = "overview" | "conversations" | "persona" | "duty" | "account" | "settings";

const TABS: { id: Tab; label: string; hint: string }[] = [
  { id: "overview", label: "总览", hint: "现在一切正常吗？" },
  { id: "conversations", label: "对话", hint: "我跟谁聊了什么、她记得什么？" },
  { id: "persona", label: "人设", hint: "她现在是谁？" },
  { id: "duty", label: "值守", hint: "日报为什么没出？" },
  { id: "account", label: "账号", hint: "主人账号与边界在哪？" },
  { id: "settings", label: "设置", hint: "面板自身安全吗？" },
];

const MIN_PASSWORD = 8;

function Gate({
  needsSetup,
  notice,
  onUnlock,
}: {
  needsSetup: boolean;
  notice: string;
  onUnlock: () => void;
}) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState(notice);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const pass = password.trim();
    if (!pass) {
      setError("请先填密码");
      return;
    }
    if (needsSetup) {
      if (pass.length < MIN_PASSWORD) {
        setError(`密码至少 ${MIN_PASSWORD} 位`);
        return;
      }
      if (pass !== confirm.trim()) {
        setError("两次输入的密码不一致");
        return;
      }
    }
    setBusy(true);
    setError("");
    try {
      if (needsSetup) await setupPassword(pass);
      else await loginWithPassword(pass);
      onUnlock();
    } catch (err) {
      setError(errorText(err));
      setPassword("");
      setConfirm("");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="gate">
      <form className="gate-card" onSubmit={(event) => void submit(event)}>
        <div className="brand brand-lg">
          <span className="brand-mark" />
          大肥鱼 · 控制面板
        </div>
        <p className="gate-sub">{needsSetup ? "第一次使用：给面板设个密码" : "本机面板，请输入密码"}</p>
        <input
          className="input"
          type="password"
          autoFocus
          autoComplete={needsSetup ? "new-password" : "current-password"}
          placeholder={needsSetup ? `密码（至少 ${MIN_PASSWORD} 位）` : "密码"}
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
        {needsSetup && (
          <input
            className="input"
            type="password"
            autoComplete="new-password"
            placeholder="再输一遍"
            value={confirm}
            onChange={(event) => setConfirm(event.target.value)}
          />
        )}
        <Btn variant="primary" type="submit" disabled={busy}>
          {busy ? "验证中…" : needsSetup ? "设置密码并进入" : "登录"}
        </Btn>
        {error && <p className="error-text">{error}</p>}
        <p className="gate-hint">
          密码只存在本机 <code>data/panel/credentials.json</code> 里（scrypt 哈希，不存明文）。
          忘记密码：删掉这个文件后刷新页面即可重设。
        </p>
      </form>
    </div>
  );
}

export default function App() {
  const [phase, setPhase] = useState<"loading" | "gate" | "app">("loading");
  const [needsSetup, setNeedsSetup] = useState(false);
  const [notice, setNotice] = useState("");
  const [tab, setTab] = useState<Tab>("overview");
  const [sudoAsk, setSudoAsk] = useState<SudoAsk | null>(null);
  const askRef = useRef<SudoAsk | null>(null);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const state = await authState();
        if (!alive) return;
        setNeedsSetup(state.needsSetup);
        setNotice(state.error ?? "");
        setPhase(state.authenticated ? "app" : "gate");
      } catch (err) {
        if (!alive) return;
        setNotice(errorText(err));
        setPhase("gate");
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => onUnauthorized(() => setPhase("gate")), []);

  // api 层需要二次密码时通过这里要一次；答案用 ref 传，避免把 resolve 塞进 setState。
  useEffect(() => {
    setSudoPrompter(
      (reason) =>
        new Promise<string | null>((resolve) => {
          const ask: SudoAsk = { reason, resolve };
          askRef.current = ask;
          setSudoAsk(ask);
        }),
    );
    return () => setSudoPrompter(null);
  }, []);

  function answerSudo(password: string | null): void {
    const ask = askRef.current;
    askRef.current = null;
    setSudoAsk(null);
    ask?.resolve(password);
  }

  function lock(): void {
    clearSudoAuth();
    void logout()
      .catch(() => undefined)
      .finally(() => setPhase("gate"));
  }

  if (phase === "loading") {
    return (
      <div className="gate">
        <div className="gate-card">
          <div className="brand brand-lg">
            <span className="brand-mark" />
            大肥鱼 · 控制面板
          </div>
          <p className="gate-sub">正在确认登录状态…</p>
        </div>
      </div>
    );
  }

  if (phase === "gate") {
    return (
      <Gate
        needsSetup={needsSetup}
        notice={notice}
        onUnlock={() => {
          setNeedsSetup(false);
          setNotice("");
          setPhase("app");
        }}
      />
    );
  }

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" />
          大肥鱼 · 控制面板
        </div>
        <nav className="tabs">
          {TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              title={item.hint}
              className={`tab${tab === item.id ? " tab-active" : ""}`}
              onClick={() => setTab(item.id)}
            >
              {item.label}
            </button>
          ))}
        </nav>
        <div className="topbar-side">
          <span className="muted small">{TABS.find((item) => item.id === tab)?.hint}</span>
          <Btn className="btn-sm" onClick={lock}>
            锁定
          </Btn>
        </div>
      </header>

      <main className="main">
        {tab === "overview" && (
          <OverviewView onOpenDuty={() => setTab("duty")} onOpenAccount={() => setTab("account")} />
        )}
        {tab === "conversations" && <ConversationsView />}
        {tab === "persona" && <PersonaView />}
        {tab === "duty" && <DutyView onOpenAccount={() => setTab("account")} />}
        {tab === "account" && <AccountView onOpenSettings={() => setTab("settings")} />}
        {tab === "settings" && <SettingsView />}
      </main>

      <footer className="footer">掉线只展示证据，不自动处置 · 敏感写要二次密码 · 所有写操作都会落审计</footer>

      <SudoDialog ask={sudoAsk} onAnswer={answerSudo} />
    </div>
  );
}
