import type { ReactNode } from "react";
import "./States.css";

export function EmptyState({
  title, description, action, icon,
}: { title: string; description?: string; action?: ReactNode; icon?: ReactNode }) {
  return (
    <div className="state state--empty">
      {icon && <div className="state__icon" aria-hidden>{icon}</div>}
      <h3 className="state__title">{title}</h3>
      {description && <p className="state__desc">{description}</p>}
      {action && <div className="state__action">{action}</div>}
    </div>
  );
}

export function ErrorState({ title = "Something went wrong", message, action }: {
  title?: string; message?: string; action?: ReactNode;
}) {
  return (
    <div className="state state--error" role="alert">
      <h3 className="state__title">{title}</h3>
      {message && <p className="state__desc">{message}</p>}
      {action && <div className="state__action">{action}</div>}
    </div>
  );
}

export function InlineError({ children }: { children: ReactNode }) {
  if (!children) return null;
  return <div className="inline-error" role="alert">{children}</div>;
}

export function InlineNote({ children, tone = "info" }: { children: ReactNode; tone?: "info" | "warning" }) {
  if (!children) return null;
  return <div className={`inline-note inline-note--${tone}`}>{children}</div>;
}

export function Skeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="skeleton" aria-hidden>
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="skeleton__row" style={{ width: `${100 - i * 12}%` }} />
      ))}
    </div>
  );
}

export function LoadingBlock({ label = "Loading…" }: { label?: string }) {
  return (
    <div className="loading-block" role="status" aria-live="polite">
      <span className="loading-block__spinner" aria-hidden />
      <span>{label}</span>
    </div>
  );
}
