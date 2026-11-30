/** 一组不依赖第三方库的小组件，保持视觉一致、行为可预期。 */
import { useEffect, useState, type ButtonHTMLAttributes, type ReactNode } from "react";

export type Tone = "ok" | "warn" | "danger" | "info" | "muted";

export function Badge({ tone = "muted", children }: { tone?: Tone; children: ReactNode }) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}

export function Card({
  title,
  sub,
  actions,
  children,
}: {
  title?: ReactNode;
  sub?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="card">
      {(title !== undefined || actions !== undefined) && (
        <header className="card-head">
          <div>
            {title !== undefined && <h2>{title}</h2>}
            {sub !== undefined && <p className="card-sub">{sub}</p>}
          </div>
          {actions !== undefined && <div className="card-actions">{actions}</div>}
        </header>
      )}
      <div className="card-body">{children}</div>
    </section>
  );
}

type BtnVariant = "primary" | "ghost" | "danger";

export function Btn({
  variant = "ghost",
  className = "",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: BtnVariant }) {
  return <button type="button" className={`btn btn-${variant} ${className}`.trim()} {...props} />;
}

/** 需要二次点击才真正执行；5 秒未确认自动收回。 */
export function ConfirmButton({
  label,
  confirmLabel,
  onConfirm,
  variant = "ghost",
  confirmVariant = "primary",
  disabled,
  title,
}: {
  label: string;
  confirmLabel: string;
  onConfirm: () => void;
  variant?: BtnVariant;
  confirmVariant?: BtnVariant;
  disabled?: boolean;
  title?: string;
}) {
  const [armed, setArmed] = useState(false);

  useEffect(() => {
    if (!armed) return;
    const timer = window.setTimeout(() => setArmed(false), 5_000);
    return () => window.clearTimeout(timer);
  }, [armed]);

  useEffect(() => {
    if (disabled) setArmed(false);
  }, [disabled]);

  return (
    <Btn
      variant={armed ? confirmVariant : variant}
      disabled={disabled}
      title={title}
      onClick={() => {
        if (!armed) {
          setArmed(true);
          return;
        }
        setArmed(false);
        onConfirm();
      }}
    >
      {armed ? confirmLabel : label}
    </Btn>
  );
}

export function Notice({ tone, title, children }: { tone: Tone; title: ReactNode; children?: ReactNode }) {
  return (
    <div className={`notice notice-${tone}`}>
      <strong className="notice-title">{title}</strong>
      {children !== undefined && <div className="notice-body">{children}</div>}
    </div>
  );
}

export function Stat({ label, value, tone }: { label: string; value: ReactNode; tone?: Tone }) {
  return (
    <div className="stat">
      <span className="stat-label">{label}</span>
      <b className={tone ? `t-${tone}` : undefined}>{value}</b>
    </div>
  );
}

/** 日志原文：整块等宽显示，不做任何 HTML 解释。 */
export function LogLines({ lines, empty = "暂无内容" }: { lines: string[]; empty?: string }) {
  if (!lines.length) return <p className="muted">{empty}</p>;
  return <pre className="log">{lines.join("\n")}</pre>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="muted empty">{children}</p>;
}

/** 模态框：二次密码确认、导入之类的短流程用。遮罩点击不关闭，避免误触丢输入。 */
export function Modal({
  title,
  sub,
  children,
  footer,
}: {
  title: ReactNode;
  sub?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div className="modal-mask">
      <div className="modal" role="dialog" aria-modal="true">
        <header className="modal-head">
          <div>
            <h2>{title}</h2>
            {sub !== undefined && <p className="card-sub">{sub}</p>}
          </div>
        </header>
        <div className="modal-body">{children}</div>
        {footer !== undefined && <footer className="modal-foot">{footer}</footer>}
      </div>
    </div>
  );
}