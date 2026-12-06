import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { analyticsApi, notificationsApi } from "../services/integrations";
import { Card, Pill } from "../components/ui";

type Overview = Awaited<ReturnType<typeof analyticsApi.overview>>;
type Note = Awaited<ReturnType<typeof notificationsApi.list>>[number];

export default function Overview() {
  const [stats, setStats] = useState<Overview | null>(null);
  const [notes, setNotes] = useState<Note[]>([]);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    Promise.all([analyticsApi.overview(), notificationsApi.list()])
      .then(([o, n]) => { setStats(o); setNotes(n); })
      .catch((e) => setErr(e instanceof Error ? e.message : "Could not load the overview"));
  }, []);

  return (
    <div>
      <header style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-end", gap: 12, flexWrap: "wrap" }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 30, letterSpacing: "-0.03em" }}>Overview</h1>
          <p style={{ color: "var(--muted)", margin: "6px 0 0" }}>Everything happening across your automation.</p>
        </div>
        <Link to="/new" style={cta}>+ New automation</Link>
      </header>

      {err && <p style={{ color: "#ffb3b3", fontSize: 13 }}>{err}</p>}

      <div style={{ display: "grid", gap: 12, marginTop: 20, gridTemplateColumns: "repeat(auto-fill,minmax(160px,1fr))" }}>
        <Stat label="Clips generated" value={stats?.clips_generated} />
        <Stat label="Posts published" value={stats?.posts_published} tone="ok" />
        <Stat label="Scheduled" value={stats?.posts_scheduled} tone="warn" />
        <Stat label="Needs attention" value={stats?.posts_failed} tone={stats?.posts_failed ? "bad" : "default"} />
        <Stat label="Accounts connected" value={stats?.accounts_connected} />
        <Stat label="Minutes processed" value={stats?.minutes_processed} />
      </div>

      {stats && stats.accounts_needing_reconnect > 0 && (
        <Card style={{ marginTop: 14, borderColor: "rgba(255,212,121,.35)" }}>
          <strong style={{ color: "#ffd479" }}>{stats.accounts_needing_reconnect} account(s) need reconnecting</strong>
          <p style={{ margin: "4px 0 0", fontSize: 13, color: "var(--muted)" }}>
            Scheduled posts for those accounts are paused until you reconnect them.{" "}
            <Link to="/social-accounts">Manage accounts →</Link>
          </p>
        </Card>
      )}

      <div style={{ display: "grid", gap: 14, marginTop: 22, gridTemplateColumns: "repeat(auto-fit,minmax(280px,1fr))" }}>
        <Card>
          <strong style={{ fontSize: 14 }}>Recent activity</strong>
          {notes.length === 0 ? (
            <p style={{ color: "var(--muted)", fontSize: 13, margin: "10px 0 0" }}>No notifications yet.</p>
          ) : (
            <ul style={{ listStyle: "none", padding: 0, margin: "12px 0 0", display: "grid", gap: 10 }}>
              {notes.slice(0, 6).map((n) => (
                <li key={n.id} style={{ display: "flex", gap: 10, alignItems: "flex-start" }}>
                  <Pill tone={n.severity === "error" ? "bad" : n.severity === "success" ? "ok" : "warn"}>
                    {n.severity}
                  </Pill>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 13 }}>{n.title}</div>
                    <div style={{ fontSize: 11.5, color: "var(--muted)" }}>{new Date(n.created_at).toLocaleString()}</div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card>
          <strong style={{ fontSize: 14 }}>Cost control</strong>
          <p style={{ color: "var(--muted)", fontSize: 13, margin: "10px 0 0", lineHeight: 1.6 }}>
            {stats?.minutes_processed ?? 0} minutes processed · estimated provider cost{" "}
            ${stats?.estimated_cost_usd?.toFixed(4) ?? "0.0000"}.
            Transcription and analysis are chunked so a long video never re-sends the whole recording.
          </p>
          <Link to="/publishing" style={{ fontSize: 13 }}>Open publishing queue →</Link>
        </Card>
      </div>
    </div>
  );
}

function Stat({ label, value, tone = "default" }: { label: string; value?: number; tone?: "default" | "ok" | "warn" | "bad" }) {
  const color = { default: "var(--text)", ok: "#6ee7b7", warn: "#ffd479", bad: "#ff9b9b" }[tone];
  return (
    <Card style={{ padding: 16 }}>
      <div style={{ fontSize: 26, fontWeight: 700, color, letterSpacing: "-0.02em" }}>{value ?? "—"}</div>
      <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 2 }}>{label}</div>
    </Card>
  );
}

const cta: React.CSSProperties = {
  textDecoration: "none", color: "#08090d", fontWeight: 600, fontSize: 14,
  background: "linear-gradient(135deg,#7c5cff,#4ad6c3)", borderRadius: 11, padding: "11px 18px",
};
