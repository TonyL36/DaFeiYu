/** 二次密码弹窗：敏感写（sudo 票）之前的一次确认。 */
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Btn, Modal } from "./ui";

export interface SudoAsk {
  /** 这次要做什么（来自 api 层的 `sudo` 参数）。 */
  reason: string;
  resolve: (password: string | null) => void;
}

export function SudoDialog({ ask, onAnswer }: { ask: SudoAsk | null; onAnswer: (password: string | null) => void }) {
  const [password, setPassword] = useState("");
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setPassword("");
    if (ask) input.current?.focus();
  }, [ask]);

  if (!ask) return null;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!password.trim()) return;
    onAnswer(password);
  }

  return (
    <Modal
      title="需要二次密码"
      sub={ask.reason}
      footer={
        <>
          <Btn onClick={() => onAnswer(null)}>取消</Btn>
          <Btn variant="primary" onClick={() => (password.trim() ? onAnswer(password) : undefined)}>
            确认
          </Btn>
        </>
      }
    >
      <form className="field" onSubmit={submit}>
        <span className="field-label">面板密码</span>
        <input
          ref={input}
          className="input"
          type="password"
          autoComplete="current-password"
          placeholder="面板密码"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
        <span className="field-hint">
          票是一次性的，但本页确认过一次后不再重复打扰；锁定面板即失效。密码只在本页内存里，不写任何存储。
        </span>
      </form>
    </Modal>
  );
}
