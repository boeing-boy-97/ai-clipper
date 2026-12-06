import "./StatusBadge.css";

export type Tone = "neutral" | "info" | "success" | "warning" | "danger";

const STATUS_TONE: Record<string, Tone> = {
  // processing pipeline
  completed: "success", published: "success", connected: "success", valid: "success", ready: "success",
  processing: "info", publishing: "info", queued: "info", rendering: "info", importing: "info",
  scheduled: "warning", pending_approval: "warning", retrying: "warning", needs_reconnect: "warning",
  needs_attention: "warning", pending: "warning", draft: "neutral",
  failed: "danger", invalid: "danger", error: "danger", cancelled: "neutral", disabled: "neutral",
  disconnected: "neutral", completed_clips: "success",
};

export function StatusBadge({ status, label }: { status: string; label?: string }) {
  const tone = STATUS_TONE[status] ?? "neutral";
  return (
    <span className={`badge badge--${tone}`}>
      <span className="badge__dot" aria-hidden />
      {label ?? status.replace(/_/g, " ")}
    </span>
  );
}

export function Badge({ children, tone = "neutral" }: { children: React.ReactNode; tone?: Tone }) {
  return <span className={`badge badge--${tone}`}>{children}</span>;
}
