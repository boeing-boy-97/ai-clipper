import { useEffect, useState } from "react";
import { publishingApi, type PublishingJob } from "../services/integrations";
import { Card, Pill } from "../components/ui";

export default function Calendar() {
  const [jobs, setJobs] = useState<PublishingJob[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [monthOffset, setMonthOffset] = useState(0);

  useEffect(() => {
    publishingApi.list()
      .then((all) => setJobs(all.filter((j) => j.scheduled_at || j.published_at)))
      .catch((e) => setErr(e instanceof Error ? e.message : "Could not load the calendar"));
  }, []);

  const base = new Date();
  const month = new Date(base.getFullYear(), base.getMonth() + monthOffset, 1);
  const daysInMonth = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const firstWeekday = (new Date(month.getFullYear(), month.getMonth(), 1).getDay() + 6) % 7; // Monday-first

  const byDay = (day: number) => {
    const key = `${month.getFullYear()}-${String(month.getMonth() + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    return jobs.filter((j) => (j.scheduled_at ?? j.published_at ?? "").startsWith(key));
  };

  return (
    <div>
      <header style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 30, letterSpacing: "-0.03em" }}>Content calendar</h1>
          <p style={{ color: "var(--muted)", margin: "6px 0 0" }}>Scheduled and published posts by day.</p>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <button style={navBtn} onClick={() => setMonthOffset((m) => m - 1)}>←</button>
          <strong style={{ fontSize: 14, minWidth: 150, textAlign: "center" }}>
            {month.toLocaleString(undefined, { month: "long", year: "numeric" })}
          </strong>
          <button style={navBtn} onClick={() => setMonthOffset((m) => m + 1)}>→</button>
        </div>
      </header>

      {err && <p style={{ color: "#ffb3b3", fontSize: 13 }}>{err}</p>}

      <div style={{ display: "grid", gridTemplateColumns: "repeat(7,1fr)", gap: 6, marginTop: 18 }}>
        {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => (
          <div key={d} style={{ fontSize: 11, color: "var(--muted)", fontWeight: 700, padding: "4px 6px" }}>{d}</div>
        ))}
        {Array.from({ length: firstWeekday }).map((_, i) => <div key={`pad-${i}`} />)}
        {Array.from({ length: daysInMonth }).map((_, i) => {
          const day = i + 1;
          const items = byDay(day);
          const today = monthOffset === 0 && day === base.getDate();
          return (
            <div key={day} style={{
              minHeight: 84, border: `1px solid ${today ? "var(--accent)" : "var(--border)"}`,
              borderRadius: 10, padding: 6, background: "#0d0f14", display: "grid", gap: 4, alignContent: "start",
            }}>
              <div style={{ fontSize: 11, color: today ? "var(--accent-2)" : "var(--muted)", fontWeight: 700 }}>{day}</div>
              {items.slice(0, 3).map((j) => (
                <div key={j.id} style={{ fontSize: 10.5, lineHeight: 1.3, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  <span style={{ color: j.status === "published" ? "#6ee7b7" : "#ffd479" }}>●</span>{" "}
                  {j.platform}: {(j.title ?? "clip").slice(0, 16)}
                </div>
              ))}
              {items.length > 3 && <div style={{ fontSize: 10, color: "var(--muted)" }}>+{items.length - 3} more</div>}
            </div>
          );
        })}
      </div>

      <Card style={{ marginTop: 16 }}>
        <div style={{ display: "flex", gap: 16, fontSize: 12.5, color: "var(--muted)", flexWrap: "wrap" }}>
          <span><Pill tone="ok">published</Pill> live on the platform</span>
          <span><Pill tone="warn">scheduled</Pill> waiting for its time slot</span>
          <span><Pill>pending approval</Pill> not scheduled yet</span>
        </div>
      </Card>
    </div>
  );
}

const navBtn: React.CSSProperties = {
  background: "transparent", border: "1px solid var(--border)", color: "var(--text)",
  borderRadius: 9, padding: "7px 12px", cursor: "pointer",
};
