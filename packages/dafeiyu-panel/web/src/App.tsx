/**
 * 应用外壳：密码闸门 + 十个导航 + 二次密码弹窗。
 *
 * 页面按「通道 + 任务」划分：总览 / 对话 / QQ / 微信 / 格物班 / B站 / 登录 / 人设 / 模型 / 设置。
 * 每个通道一页（QQ、微信、格物班、B站），三家的登录/扫码/重连集中在「登录」页；
 * 会话与记忆在「对话」页按通道彻底分开。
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
import { GewuView } from "./views/GewuView";
import { LoginView } from "./views/LoginView";
import { OverviewView } from "./views/OverviewView";
import { PersonaView } from "./views/PersonaView";
import { RouterView } from "./views/RouterView";
import { SettingsView } from "./views/SettingsView";
import { WeChatView } from "./views/WeChatView";
import type { ConversationChannelView } from "./types";

type Tab =
  | "overview"
  | "conversations"
  | "qq"
  | "wechat"
  | "gewu"
  | "bili"
  | "login"
  | "persona"
  | "router"
  | "settings";

const TABS: { id: Tab; label: string; hint: string }[] = [
  { id: "overview", label: "总览", hint: "现在一切正常吗？" },
  { id: "conversations", label: "对话", hint: "QQ / 微信分开看：我跟谁聊了什么、她记得什么？" },
  { id: "qq", label: "QQ", hint: "QQ 连接、主人账号、发消息、漏回与掉线证据" },
  { id: "wechat", label: "微信", hint: "微信通道：配置与会话" },
  { id: "gewu", label: "格物班", hint: "格物班心得与先生点评" },
  { id: "bili", label: "B站", hint: "值守、日报、主动看视频与 B 站归档" },
  { id: "login", label: "登录", hint: "QQ / 微信 / B站 的登录、扫码与重连" },
  { id: "persona", label: "人设", hint: "她现在是谁？" },
  { id: "router", label: "模型", hint: "L1/L2/看图分别用哪家 API？" },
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
  const [convChannel, setConvChannel] = useState<ConversationChannelView>("qq");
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
          <OverviewView
            onOpenDuty={() => setTab("bili")}
            onOpenQq={() => setTab("qq")}
            onOpenWechat={() => setTab("wechat")}
            onOpenLogin={() => setTab("login")}
          />
        )}
        {tab === "wechat" && (
          <WeChatView
            onOpenConversations={() => {
              setConvChannel("wechat");
              setTab("conversations");
            }}
            onOpenLogin={() => setTab("login")}
          />
        )}
        {tab === "gewu" && <GewuView />}
        {tab === "conversations" && <ConversationsView initialChannel={convChannel} />}
        {tab === "persona" && <PersonaView />}
        {tab === "bili" && <DutyView onOpenLogin={() => setTab("login")} />}
        {tab === "login" && <LoginView onOpenSettings={() => setTab("settings")} />}
        {tab === "qq" && <AccountView />}
        {tab === "router" && <RouterView />}
        {tab === "settings" && <SettingsView />}
      </main>

      <footer className="footer">掉线只展示证据，不自动处置 · 敏感写要二次密码 · 所有写操作都会落审计</footer>

      <SudoDialog ask={sudoAsk} onAnswer={answerSudo} />
    </div>
  );
}
