import { useCallback, useEffect, useState } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { api, DEMO } from "../services/api";
import { useJobStatus } from "../hooks/useJobStatus";
import type { Clip, Job, Project, Source } from "../types";
import { ClipCard } from "../components/ClipCard";
import { Button, Card, ErrorNote, Pill, Progress, STAGE_LABELS } from "../components/ui";

export default function ProjectDetails() {
  const { id = "" } = useParams();
  const [params] = useSearchParams();
  const [project, setProject] = useState<Project | null>(null);
  const [sources, setSources] = useState<Source[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [clips, setClips] = useState<Clip[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(params.get("job"));

  const refresh = useCallback(async () => {
    try {
      const data = await api.getProject(id);
      setProject(data.project ?? null);
      setSources(data.sources);
      setJobs([...(data.jobs as Job[])]);
      setClips(await api.listClips(id));
      const active = (data.jobs as Job[]).find((j) => ["queued", "processing", "retrying"].includes(j.status));
      if (active && !jobId) setJobId(active.id);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not load project");
    }
  }, [id, jobId]);

  useEffect(() => { refresh(); }, [refresh]);

  const { job: liveJob } = useJobStatus(jobId);
  useEffect(() => { if (liveJob) refresh(); }, [liveJob?.stage, liveJob?.status]); // eslint-disable-line react-hooks/exhaustive-deps

  const latest = liveJob ?? jobs[0] ?? null;
  const active = latest && ["queued", "processing", "retrying"].includes(latest.status);
  const readyClips = clips.filter((c) => c.status === "completed");

  return (
    <div>
      <header style={{ display: "flex", justifyContent: "space-between", gap: 16, alignItems: "flex-start", flexWrap: "wrap" }}>
        <div>
          <div style={{ color: "var(--muted)", fontSize: 12.5, marginBottom: 6 }}>PROJECT</div>
          <h1 style={{ margin: 0, fontSize: 28, letterSpacing: "-0.03em" }}>{project?.name ?? "Loading…"}</h1>
          <div style={{ display: "flex", gap: 8, marginTop: 10, flexWrap: "wrap", alignItems: "center" }}>
            {project && <Pill tone={project.status === "completed" ? "ok" : project.status === "failed" ? "bad" : "warn"}>{project.status}</Pill>}
            {project?.youtube_channel && <span style={{ color: "var(--muted)", fontSize: 12.5 }}>{project.youtube_channel}</span>}
            {sources[0] && <span style={{ color: "var(--muted)", fontSize: 12.5 }}>· source: {sources[0].provider} ({sources[0].import_status})</span>}
          </div>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <Button kind="ghost" onClick={refresh}>Refresh</Button>
          {project?.youtube_video_id && (
            <a href={project.youtube_url ?? "#"} target="_blank" rel="noreferrer" style={extBtn}>Open original</a>
          )}
        </div>
      </header>

      <ErrorNote>{err}</ErrorNote>

      {active && latest && (
        <Card style={{ marginTop: 20 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12, gap: 10, flexWrap: "wrap" }}>
            <strong style={{ fontSize: 14 }}>Processing</strong>
            <Pill tone="warn">job {latest.id.slice(0, 8)}</Pill>
          </div>
          <Progress value={latest.progress} stage={latest.stage} message={latest.message} />
          <ol style={{ margin: "16px 0 0", paddingLeft: 18, color: "var(--muted)", fontSize: 12.5, display: "grid", gap: 5 }}>
            {["validating", "importing", "probing", "extracting_audio", "transcribing", "analyzing", "scoring", "rendering", "uploading", "completed"].map((s) => (
              <li key={s} style={{ color: s === latest.stage ? "var(--accent-2)" : undefined, fontWeight: s === latest.stage ? 700 : 400 }}>
                {STAGE_LABELS[s]}
              </li>
            ))}
          </ol>
        </Card>
      )}

      {latest?.status === "failed" && (
        <Card style={{ marginTop: 20, borderColor: "rgba(255,90,90,.35)" }}>
          <strong style={{ color: "#ff9b9b" }}>Processing failed</strong>
          <p style={{ color: "var(--muted)", fontSize: 13, marginBottom: 0 }}>
            {latest.error_message ?? "Unknown error"} {latest.error_code ? `(${latest.error_code})` : ""}
          </p>
        </Card>
      )}

      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginTop: 26, marginBottom: 14 }}>
        <h2 style={{ margin: 0, fontSize: 19 }}>Clips {readyClips.length > 0 && <span style={{ color: "var(--muted)", fontSize: 14, fontWeight: 400 }}>({readyClips.length})</span>}</h2>
        {DEMO && <span style={{ color: "var(--muted)", fontSize: 12 }}>Demo mode: progress and clips are simulated</span>}
      </div>

      {clips.length === 0 ? (
        <Card style={{ textAlign: "center", padding: 46, color: "var(--muted)" }}>
          {active ? "Your clips will appear here as they finish rendering." : "No clips yet for this project."}
        </Card>
      ) : (
        <div style={{ display: "grid", gap: 16, gridTemplateColumns: "repeat(auto-fill,minmax(258px,1fr))" }}>
          {clips.map((c) => <ClipCard key={c.id} clip={c} onChanged={refresh} />)}
        </div>
      )}
    </div>
  );
}

const extBtn: React.CSSProperties = {
  border: "1px solid var(--border)", borderRadius: 11, padding: "10px 16px",
  fontSize: 14, fontWeight: 600, color: "var(--text)", textDecoration: "none",
};
