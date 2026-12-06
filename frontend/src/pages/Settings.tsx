import { useEffect, useState } from "react";
import { api, DEMO } from "../services/api";
import { Card, Pill } from "../components/ui";

type Usage = { plan_tier: string; clips_used: number; clips_quota: number; minutes_used: number; minutes_quota: number };

export default function Settings() {
  const [usage, setUsage] = useState<Usage | null>(null);

  useEffect(() => {
    if (DEMO) {
      setUsage({ plan_tier: "free", clips_used: 0, clips_quota: 20, minutes_used: 0, minutes_quota: 120 });
      return;
    }
    api.usage().then(setUsage).catch(() => setUsage(null));
  }, []);

  return (
    <div style={{ maxWidth: 720 }}>
      <h1 style={{ margin: 0, fontSize: 30, letterSpacing: "-0.03em" }}>Settings</h1>
      <p style={{ color: "var(--muted)", margin: "6px 0 22px" }}>Account, usage and data retention.</p>

      <Card style={{ display: "grid", gap: 16 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <strong>Plan</strong>
          <Pill tone="ok">{usage?.plan_tier ?? "free"}</Pill>
        </div>
        <Meter label="Clips this cycle" used={usage?.clips_used ?? 0} quota={usage?.clips_quota ?? 20} />
        <Meter label="Minutes processed" used={usage?.minutes_used ?? 0} quota={usage?.minutes_quota ?? 120} />
      </Card>

      <Card style={{ marginTop: 16, display: "grid", gap: 10 }}>
        <strong>Data & privacy</strong>
        <p style={{ margin: 0, color: "var(--muted)", fontSize: 13.5, lineHeight: 1.65 }}>
          Originals, transcripts and rendered clips are stored in private object storage and served
          through short-lived signed URLs. Audio is sent to your configured transcription provider
          and transcript text to your configured analysis provider only for the duration of a job.
          Deleting a project removes its database rows immediately and its media under the retention policy.
        </p>
      </Card>
    </div>
  );
}

function Meter({ label, used, quota }: { label: string; used: number; quota: number }) {
  const pct = quota > 0 ? Math.min(100, (used / quota) * 100) : 0;
  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12.5, color: "var(--muted)", marginBottom: 6 }}>
        <span>{label}</span><span>{used} / {quota}</span>
      </div>
      <div style={{ height: 7, background: "#171a22", borderRadius: 99, overflow: "hidden" }}>
        <div style={{ width: `${pct}%`, height: "100%", background: "linear-gradient(90deg,#7c5cff,#4ad6c3)" }} />
      </div>
    </div>
  );
}
