import type { ReactNode } from "react";
import "./Field.css";

export function Field({
  label, htmlFor, hint, error, required, children,
}: {
  label: string; htmlFor?: string; hint?: string; error?: string | null; required?: boolean; children: ReactNode;
}) {
  return (
    <div className={`field ${error ? "field--error" : ""}`}>
      <label className="label" htmlFor={htmlFor}>
        {label}
        {required && <span className="field__required" aria-hidden> *</span>}
      </label>
      {children}
      {error ? <p className="field__error" role="alert">{error}</p> : hint ? <p className="hint">{hint}</p> : null}
    </div>
  );
}
