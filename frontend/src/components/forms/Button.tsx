import type { ButtonHTMLAttributes, ReactNode } from "react";
import "./Button.css";

type Variant = "primary" | "secondary" | "ghost" | "danger" | "link";
type Size = "sm" | "md";

export function Button({
  children, variant = "secondary", size = "md", block, loading, iconLeft, className = "", ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: Variant; size?: Size; block?: boolean; loading?: boolean;
  iconLeft?: ReactNode; children: ReactNode;
}) {
  return (
    <button
      className={`btn btn--${variant} btn--${size} ${block ? "btn--block" : ""} ${className}`}
      aria-busy={loading || undefined}
      {...rest}
    >
      {loading ? <span className="btn__spinner" aria-hidden /> : iconLeft}
      <span>{children}</span>
    </button>
  );
}
