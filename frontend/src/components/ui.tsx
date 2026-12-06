import type { CSSProperties, ReactNode } from "react";

export function Card({ children, style }: { children: ReactNode; style?: CSSProperties }) {
  return <div style={{ ...card, ...style }}>{children}</div>;
}
export const card: CSSProperties = {
  background: "var(--panel)", border: "1px solid var(--border)", borderRadius: 16, padding: 20,
};
export function Button({ children, onClick, kind = "primary", disabled, type = "button", style }: {
  children: ReactNode; onClick?: () => void; kind?: "primary" | "ghost" | "danger"; disabled?: boolean;
  type?: "button" | "submit"; style?: CSSProperties;
}) {
  const base: CSSProperties = {
    borderRadius: 11, padding: "11px 18px", fontSize: 14, fontWeight: 600, cursor: disabled ? "not-allowed" : "pointer",
    border: "1px solid transparent", opacity: disabled ? 0.55 : 1, transition: "transform .08s ease",
  };
  const kinds: Record<string, CSSProperties> = {
    primary: { background: "linear-gradient(135deg,#7c5cff,#4ad6c3)", color: "#08090d" },
    ghost: { background: "transparent", border: "1px solid var(--border)", color: "var(--text)" },
    danger: { background: "transparent", border: "1px solid rgba(255,90,90,.4)", color: "#ff8b8b" },
  };
  return <button type={type} onClick={onClick} disabled={disabled} style={{ ...base, ...kinds[kind], ...style }}>{children}</button>;
}
export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label style={{ display: "grid", gap: 6 }}>
      <span style={{ fontSize: 12.5, color: "var(--muted)", fontWeight: 600, letterSpacing: ".02em" }}>{label}</span>
      {children}
      {hint && <span style={{ fontSize: 11.5, color: "var(--muted)" }}>{hint}</span>}
    </label>
  );
}
export const input: CSSProperties = {
  background: "#0d0f14", border: "1px solid var(--border)", borderRadius: 10,
  padding: "11px 13px", color: "var(--text)", fontSize: 14, width: "100%", outline: "none",
};
export function Progress({ value, stage, message }: { value: number; stage?: string; message?: string | null }) {
  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12.5, color: "var(--muted)", marginBottom: 7 }}>
        <span>{stage ? STAGE_LABELS[stage] ?? stage : "Working"}</span>
        <span>{Math.round(value)}%</span>
      </div>
      <div style={{ height: 8, borderRadius: 99, background: "#171a22", overflow: "hidden" }}>
        <div style={{
          height: "100%", width: `${Math.min(100, Math.max(2, value))}%`,
          background: "linear-gradient(90deg,#7c5cff,#4ad6c3)", transition: "width .5s ease",
        }} />
      </div>
      {message && <div style={{ fontSize: 12.5, color: "var(--muted)", marginTop: 8 }}>{message}</div>}
    </div>
  );
}
export const STAGE_LABELS: Record<string, string> = {
  queued: "Queued", validating: "Validating source", importing: "Importing media", probing: "Inspecting video",
  extracting_audio: "Extracting audio", transcribing: "Transcribing speech", analyzing: "Finding moments",
  scoring: "Scoring clips", rendering: "Rendering clips", uploading: "Uploading results", completed: "Completed",
};
export function ErrorNote({ children }: { children: ReactNode }) {
  if (!children) return null;
  return (
    <div style={{
      background: "rgba(255,90,90,.08)", border: "1px solid rgba(255,90,90,.3)",
      color: "#ffb3b3", borderRadius: 10, padding: "10px 13px", fontSize: 13,
    }}>{children}</div>
  );
}
export function Pill({ children, tone = "default" }: { children: ReactNode; tone?: "default" | "ok" | "warn" | "bad" }) {
  const tones = {
    default: { color: "var(--muted)", border: "var(--border)" },
    ok: { color: "#6ee7b7", border: "rgba(110,231,183,.35)" },
    warn: { color: "#ffd479", border: "rgba(255,212,121,.35)" },
    bad: { color: "#ff9b9b", border: "rgba(255,155,155,.35)" },
  }[tone];
  return (
    <span style={{
      fontSize: 11, fontWeight: 700, textTransform: "uppercase", letterSpacing: ".05em",
      border: `1px solid ${tones.border}`, color: tones.color, borderRadius: 99, padding: "3px 9px",
    }}>{children}</span>
  );
}
