import { useCallback, useEffect, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { api, DEMO } from "../../services/api";
import { useJobStatus } from "../../hooks/useJobStatus";
import type { Clip, Job, Project, Source } from "../../types";
import { Card } from "../../components/layout/Card";
import { Button } from "../../components/forms/Button";
import { StatusBadge } from "../../components/feedback/StatusBadge";
import { EmptyState, ErrorState, InlineError, LoadingBlock } from "../../components/feedback/States";
import { Tabs } from "../../components/navigation/Tabs";
import { ClipThumbnail, formatTime } from "../../components/video/ClipThumbnail";
import { PublishDialog } from "../../components/PublishDialog";
import "./ProjectDetail.css";

const STAGES = [
  ["queued", "Queued"],
  ["validating", "Validating source"],
  ["importing", "Importing media"],
  ["inspecting", "Inspecting video"],
  ["extracting_audio", "Extracting audio"],
  ["transcribing", "Transcribing speech"],
  ["detecting_moments", "Detecting moments"],
  ["scoring", "Scoring clips"],
  ["rendering", "Rendering clips"],
  ["uploading", "Uploading results"],
  ["completed", "Completed"],
] as const;

const STAGE_ALIASES: Record<string, string> = {
  downloading: "importing",
  probing: "inspecting",
  analyzing: "detecting_moments",
  detecting: "detecting_moments",
};

function normalizeStage(stage: string): string {
  return STAGE_ALIASES[stage] ?? stage;
}

type Tab = "clips" | "transcript" | "activity";

export default function ProjectDetail() {
  const { id = "" } = useParams();
  const [params] = useSearchParams();
  const [project, setProject] = useState<Project | null>(null);
  const [sources, setSources] = useState<Source[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [clips, setClips] = useState<Clip[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(params.get("job"));
  const [tab, setTab] = useState<Tab>("clips");
  const [transcript, setTranscript] = useState<{ language: string; full_text: string; segments: { idx: number; start_seconds: number; end_seconds: number; text: string }[] } | null>(null);
  const [transcriptErr, setTranscriptErr] = useState<string | null>(null);
  const [publishClip, setPublishClip] = useState<Clip | null>(null);
  const [jobActionBusy, setJobActionBusy] = useState<"retry" | "cancel" | null>(null);

  async function handleRetryJob(targetJobId: string) {
    setJobActionBusy("retry");
    setErr(null);
    try {
      const updated = await api.retryJob(targetJobId);
      setJobId(updated.id);
      await refresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not retry this job");
    } finally {
      setJobActionBusy(null);
    }
  }

  async function handleCancelJob(targetJobId: string) {
    setJobActionBusy("cancel");
    setErr(null);
    try {
      await api.cancelJob(targetJobId);
      await refresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not cancel this job");
    } finally {
      setJobActionBusy(null);
    }
  }

  const refresh = useCallback(async () => {
    try {
      const data = await api.getProject(id);
      setProject(data.project ?? null);
      setSources(data.sources);
      setJobs(data.jobs as Job[]);
      setClips(await api.listClips(id));
      const active = (data.jobs as Job[]).find((j) => ["queued", "processing", "retrying"].includes(j.status));
      if (active && !jobId) setJobId(active.id);
      setErr(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not load this project");
    } finally { setLoading(false); }
  }, [id, jobId]);

  useEffect(() => { refresh(); }, [refresh]);

  const { job: liveJob } = useJobStatus(jobId);
  useEffect(() => {
    if (liveJob) refresh();
  }, [liveJob?.stage, liveJob?.status]); // eslint-disable-line react-hooks/exhaustive-deps

  const latest = liveJob ?? jobs[0] ?? null;
  const active = !!latest && ["queued", "processing", "retrying"].includes(latest.status);

  async function loadTranscript() {
    setTranscriptErr(null);
    try { setTranscript(await api.getTranscript(id)); }
    catch (e) { setTranscriptErr(e instanceof Error ? e.message : "Transcript not available yet"); }
  }
  useEffect(() => { if (tab === "transcript" && !transcript) loadTranscript(); }, [tab]); // eslint-disable-line react-hooks/exhaustive-deps

  if (loading) return <Card><LoadingBlock label="Loading project…" /></Card>;
  if (err && !project) return <ErrorState message={err} action={<Button onClick={refresh}>Try again</Button>} />;

  const ready = clips.filter((c) => c.status === "completed");

  return (
    <div>
      <nav className="crumbs" aria-label="Breadcrumb">
        <Link to="/dashboard">Projects</Link>
        <span aria-hidden>/</span>
        <span className="crumbs__current">{project?.name}</span>
      </nav>

      <div className="page-head">
        <div>
          <h1 className="page-title">{project?.name}</h1>
          <div className="row gap-2 row--wrap mt-2">
            {project && <StatusBadge status={project.status} />}
            {project?.youtube_channel && <span className="text-sm text-secondary">{project.youtube_channel}</span>}
            {sources[0] && <span className="text-sm text-muted">· source: {sources[0].provider}</span>}
            {project?.youtube_duration ? <span className="text-sm text-muted">· {Math.round(project.youtube_duration / 60)} min</span> : null}
          </div>
        </div>
        <div className="page-head__actions">
          <Button onClick={refresh}>Refresh</Button>
          {project?.youtube_url && (
            <a className="btn btn--secondary btn--md" href={project.youtube_url} target="_blank" rel="noreferrer">Open original</a>
          )}
        </div>
      </div>

      <InlineError>{err}</InlineError>

      {active && latest && (() => {
        const canonicalStage = normalizeStage(latest.stage);
        const currentIndex = STAGES.findIndex(([s]) => s === canonicalStage);
        const queuedSeconds = latest.status === "queued" && latest.created_at
          ? Math.max(0, Math.floor((Date.now() - new Date(latest.created_at).getTime()) / 1000))
          : 0;
        const waitingLong = latest.status === "queued" && latest.progress === 0 && queuedSeconds >= 60;
        const cardTitle = latest.status === "retrying"
          ? "Retrying processing"
          : latest.status === "queued"
            ? "Queued"
            : "Processing";
        return (
          <Card
            title={cardTitle}
            description={latest.message ?? undefined}
            className="mb-4"
            actions={
              <Button
                size="sm"
                variant="secondary"
                disabled={jobActionBusy !== null}
                loading={jobActionBusy === "cancel"}
                onClick={() => handleCancelJob(latest.id)}
              >
                Cancel run
              </Button>
            }
          >
            <div className="progress">
              <div className="progress__bar" style={{ width: `${Math.max(2, latest.progress)}%` }} />
            </div>
            <div className="row row--between mt-2 text-xs text-muted">
              <span>{STAGES.find(([s]) => s === canonicalStage)?.[1] ?? canonicalStage}</span>
              <span>{latest.progress}%</span>
            </div>
            {waitingLong && (
              <p className="hint mt-2" role="status">
                Waiting in queue for {Math.floor(queuedSeconds / 60)}m+ — no background worker has claimed this job yet.
                Confirm the <code>ai-clipper-worker</code> service is running and connected to the same Supabase project.
              </p>
            )}
            <ol className="stage-list">
              {STAGES.map(([key, label], index) => {
                const state = index < currentIndex ? "done" : index === currentIndex ? "active" : "todo";
                return (
                  <li key={key} className={`stage-list__item stage-list__item--${state}`}>
                    <span className="stage-list__dot" aria-hidden />
                    {label}
                  </li>
                );
              })}
            </ol>
          </Card>
        );
      })()}

      {(latest?.status === "failed" || latest?.status === "cancelled") && (
        <Card
          title={latest.status === "cancelled" ? "Processing cancelled" : "Processing failed"}
          className="mb-4"
          actions={
            <Button
              size="sm"
              variant="primary"
              disabled={jobActionBusy !== null}
              loading={jobActionBusy === "retry"}
              onClick={() => handleRetryJob(latest.id)}
            >
              Retry run
            </Button>
          }
        >
          {latest.status === "failed" ? (
            <p className="text-sm" style={{ color: "var(--danger)" }}>
              {latest.error_message ?? "Unknown error"}{latest.error_code ? ` (${latest.error_code})` : ""}
            </p>
          ) : (
            <p className="text-sm text-secondary">This processing run was cancelled before completion.</p>
          )}
          <p className="hint mt-2">Retry resets this job back to the queue with fresh attempts once any source issue is resolved.</p>
        </Card>
      )}

      <Tabs<Tab>
        ariaLabel="Project sections"
        value={tab}
        onChange={setTab}
        tabs={[
          { id: "clips", label: "Clips", count: ready.length },
          { id: "transcript", label: "Transcript" },
          { id: "activity", label: "Activity", count: jobs.length },
        ]}
      />

      {tab === "clips" && (
        ready.length === 0 && clips.length === 0 ? (
          <EmptyState
            icon="▷"
            title={active ? "Clips will appear here as they finish rendering" : "No clips yet"}
            description={active ? "This usually takes a few minutes for a long recording." : "Start a new run to generate clips from this project."}
          />
        ) : (
          <div className="grid clips-grid">
            {clips.map((clip) => (
              <article key={clip.id} className="clip-card">
                <ClipThumbnail previewUrl={clip.preview_url} thumbnailUrl={clip.thumbnail_url} aspectRatio={clip.aspect_ratio} status={clip.status} caption={clip.aspect_ratio} />
                <div className="clip-card__body">
                  <div className="row row--between gap-2">
                    <h3 className="clip-card__title clamp-2">{clip.title}</h3>
                    {typeof clip.score === "number" && (
                      <span className="clip-card__score" title="AI quality score">{clip.score.toFixed(1)}</span>
                    )}
                  </div>
                  <p className="text-xs text-muted">
                    {formatTime(clip.start_seconds)} – {formatTime(clip.end_seconds)} · {Math.round(clip.duration_seconds)}s
                    {clip.version && clip.version > 1 ? ` · v${clip.version}` : ""}
                  </p>
                  {clip.caption_text && <p className="clip-card__caption clamp-3">{clip.caption_text}</p>}
                  <div className="clip-card__actions">
                    <Link className="btn btn--secondary btn--sm" to={`/editor/${clip.id}`}>Edit</Link>
                    <Button size="sm" variant="primary" disabled={clip.status !== "completed"} onClick={() => setPublishClip(clip)}>Publish</Button>
                    <Button size="sm" variant="ghost" disabled={clip.status !== "completed"}
                      onClick={async () => {
                        try {
                          setErr(null);
                          const { url, filename } = await api.downloadClip(clip.id);
                          const a = document.createElement("a");
                          a.href = url; a.download = filename ?? "clip.mp4"; document.body.appendChild(a); a.click(); a.remove();
                        } catch (e) {
                          setErr(e instanceof Error ? e.message : "Could not generate download link");
                        }
                      }}>
                      Download
                    </Button>
                  </div>
                </div>
              </article>
            ))}
          </div>
        )
      )}

      {tab === "transcript" && (
        <Card title="Transcript" description={transcript ? `${transcript.segments.length} segments · ${transcript.language}` : undefined}
          actions={<Button size="sm" onClick={loadTranscript}>Reload</Button>}>
          <InlineError>{transcriptErr}</InlineError>
          {!transcript ? (
            <p className="text-sm text-muted">Loading transcript…</p>
          ) : (
            <ol className="transcript">
              {transcript.segments.map((s) => (
                <li key={s.idx} className="transcript__row">
                  <span className="transcript__time">{formatTime(s.start_seconds)}</span>
                  <span className="transcript__text">{s.text}</span>
                </li>
              ))}
            </ol>
          )}
        </Card>
      )}

      {tab === "activity" && (
        <Card padded={false}>
          <ul className="activity-list">
            {jobs.length === 0 && <li className="overview__empty">No runs recorded.</li>}
            {jobs.map((j) => (
              <li key={j.id} className="activity-list__item">
                <StatusBadge status={j.status} />
                <div className="grow">
                  <div className="text-sm">Run {j.id.slice(0, 8)} · {j.stage.replace(/_/g, " ")}</div>
                  <div className="text-xs text-muted">{j.message ?? "—"}</div>
                </div>
                <time className="text-xs text-muted">{new Date(j.created_at ?? Date.now()).toLocaleString()}</time>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {DEMO && <p className="hint mt-4">Demo mode: progress and clips are simulated locally.</p>}

      {publishClip && (
        <PublishDialog clip={publishClip} onClose={() => setPublishClip(null)} onCreated={refresh} />
      )}
    </div>
  );
}
