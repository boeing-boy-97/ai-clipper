import { useCallback, useEffect, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { api, DEMO } from "../../services/api";
import { socialApi, type SocialAccount } from "../../services/integrations";
import { useJobStatus } from "../../hooks/useJobStatus";
import type { Clip, Job, Project, Source } from "../../types";
import { Card } from "../../components/layout/Card";
import { Button } from "../../components/forms/Button";
import { Field } from "../../components/forms/Field";
import { Modal } from "../../components/modals/Modal";
import { Badge, StatusBadge } from "../../components/feedback/StatusBadge";
import { EmptyState, ErrorState, InlineError, InlineNote, LoadingBlock } from "../../components/feedback/States";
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

type Tab = "clips" | "studio" | "transcript" | "activity";

type StudioTitle = {
  title: string;
  thumbnail_text: string;
  angle: string;
  score: number;
  char_count: number;
  mobile_safe: boolean;
};

type StudioChapter = { timestamp: string; start_seconds: number; title: string };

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
  const [notice, setNotice] = useState<string | null>(null);

  // YouTube Studio tab state
  const [titlesBusy, setTitlesBusy] = useState(false);
  const [titlesSource, setTitlesSource] = useState<"ai" | "deterministic_fallback" | null>(null);
  const [titlesNote, setTitlesNote] = useState<string | null>(null);
  const [titles, setTitles] = useState<StudioTitle[]>([]);
  const [refinePrompt, setRefinePrompt] = useState("");
  const [chaptersBusy, setChaptersBusy] = useState(false);
  const [chaptersSource, setChaptersSource] = useState<"ai" | "deterministic_fallback" | null>(null);
  const [chapters, setChapters] = useState<StudioChapter[]>([]);
  const [chaptersText, setChaptersText] = useState("");
  const [descBusy, setDescBusy] = useState(false);
  const [descSource, setDescSource] = useState<"ai" | "deterministic_fallback" | null>(null);
  const [descText, setDescText] = useState("");

  // Schedule-a-week modal state
  const [weekOpen, setWeekOpen] = useState(false);
  const [socialAccounts, setSocialAccounts] = useState<SocialAccount[]>([]);
  const [weekAccountIds, setWeekAccountIds] = useState<string[]>([]);
  const [weekHour, setWeekHour] = useState(15);
  const [weekInterval, setWeekInterval] = useState(1);
  const [weekPrivacy, setWeekPrivacy] = useState<"private" | "unlisted" | "public">("private");
  const [weekBusy, setWeekBusy] = useState(false);

  async function openWeekModal() {
    setWeekOpen(true);
    setErr(null);
    try {
      const list = await socialApi.list();
      const eligible = list.filter((a) => a.platform !== "google_drive" && a.status === "connected" && a.publishing_enabled);
      setSocialAccounts(eligible);
      if (eligible.length && weekAccountIds.length === 0) setWeekAccountIds([eligible[0].id]);
    } catch {
      setSocialAccounts([]);
    }
  }

  async function submitScheduleWeek() {
    const readyIds = clips.filter((c) => c.status === "completed").map((c) => c.id);
    if (!readyIds.length || !weekAccountIds.length) return;
    setWeekBusy(true);
    setErr(null);
    try {
      const res = await api.scheduleWeek({
        clip_ids: readyIds,
        social_account_ids: weekAccountIds,
        preferred_hour_utc: weekHour,
        days_interval: weekInterval,
        privacy: weekPrivacy,
      });
      setWeekOpen(false);
      setNotice(`Scheduled ${res.count} publishing job(s) across ${res.slots.length} staggered slot(s). View them in Publishing or Calendar.`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not schedule batch");
    } finally {
      setWeekBusy(false);
    }
  }

  async function handleBatchExport() {
    setErr(null);
    setNotice(null);
    try {
      const manifest = await api.exportProjectClips(id);
      const blob = new Blob([JSON.stringify(manifest, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      const safe = (project?.name || "project").replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 50);
      a.href = url;
      a.download = `${safe}-export-manifest.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setNotice(`Exported signed download manifest for ${manifest.total_ready} ready clip(s).`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not export project clips");
    }
  }

  async function runStudioTitles(isRefine = false) {
    setTitlesBusy(true);
    setErr(null);
    try {
      const res = await api.generateStudioTitles({
        project_id: id,
        refinement_prompt: isRefine && refinePrompt.trim() ? refinePrompt.trim() : undefined,
        previous_titles: isRefine ? titles.map((t) => t.title) : undefined,
      });
      setTitles(res.options);
      setTitlesSource(res.source);
      setTitlesNote(res.note ?? null);
      if (isRefine) setRefinePrompt("");
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not generate title options");
    } finally {
      setTitlesBusy(false);
    }
  }

  async function runStudioChapters() {
    setChaptersBusy(true);
    setErr(null);
    try {
      const res = await api.generateStudioChapters(id, 10);
      setChapters(res.chapters);
      setChaptersText(res.formatted);
      setChaptersSource(res.source);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not generate chapter markers");
    } finally {
      setChaptersBusy(false);
    }
  }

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
          {ready.length > 0 && (
            <>
              <Button variant="secondary" onClick={handleBatchExport}>Export all ({ready.length})</Button>
              <Button variant="primary" onClick={openWeekModal}>Schedule a week</Button>
            </>
          )}
          <Button onClick={refresh}>Refresh</Button>
          {project?.youtube_url && (
            <a className="btn btn--secondary btn--md" href={project.youtube_url} target="_blank" rel="noreferrer">Open original</a>
          )}
        </div>
      </div>

      <InlineError>{err}</InlineError>
      {notice && <InlineNote>{notice}</InlineNote>}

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
          { id: "studio", label: "YouTube Studio" },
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

      {tab === "studio" && (
        <div className="stack gap-4">
          <Card
            title="AI Title & Thumbnail Text Lab"
            description="Generate up to 10 deduplicated YouTube titles paired with complementary 1–4 word thumbnail text and 50-character mobile payoff checks."
            actions={
              <Button variant="primary" size="sm" loading={titlesBusy} onClick={() => runStudioTitles(false)}>
                {titles.length ? "Regenerate 10 titles" : "Generate 10 titles"}
              </Button>
            }
          >
            {titlesSource && (
              <div className="row gap-2 mb-3 row--wrap">
                <Badge tone={titlesSource === "ai" ? "success" : "warning"}>
                  {titlesSource === "ai" ? "Generated by Gemini AI" : "Transcript fallback (no AI key)"}
                </Badge>
                {titlesNote && <span className="text-xs text-muted">{titlesNote}</span>}
              </div>
            )}
            {titles.length === 0 ? (
              <p className="text-sm text-muted">Click “Generate 10 titles” to brainstorm titles across curiosity, contrarian, how-to, and proof angles.</p>
            ) : (
              <>
                <div className="stack gap-2">
                  {titles.map((opt, idx) => (
                    <div
                      key={idx}
                      className="row row--between row--wrap gap-2"
                      style={{ padding: "10px 12px", border: "1px solid var(--border)", borderRadius: 8 }}
                    >
                      <div className="grow">
                        <div className="text-sm" style={{ fontWeight: 600 }}>{opt.title}</div>
                        <div className="row gap-2 mt-1 row--wrap text-xs text-muted">
                          <Badge tone="neutral">Thumb: {opt.thumbnail_text}</Badge>
                          <span>{opt.angle}</span>
                          <span>· {opt.char_count} chars</span>
                          <Badge tone={opt.mobile_safe ? "success" : "warning"}>
                            {opt.mobile_safe ? "≤50 mobile-safe" : "truncates on phone"}
                          </Badge>
                        </div>
                      </div>
                      <div className="row gap-2">
                        <span className="clip-card__score" title="Angle score">{opt.score.toFixed(1)}</span>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            void navigator.clipboard?.writeText(opt.title);
                            setNotice("Copied title to clipboard.");
                          }}
                        >
                          Copy
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
                <div className="row gap-2 mt-4 row--wrap">
                  <input
                    className="input grow"
                    maxLength={300}
                    placeholder="Refine titles (e.g. 'Make them punchier for founders under 45 chars')…"
                    value={refinePrompt}
                    onChange={(e) => setRefinePrompt(e.target.value)}
                  />
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={!refinePrompt.trim() || titlesBusy}
                    loading={titlesBusy}
                    onClick={() => runStudioTitles(true)}
                  >
                    Refine
                  </Button>
                </div>
              </>
            )}
          </Card>

          <Card
            title="YouTube Chapter Timestamps"
            description="Auto-build paste-ready description chapters (starts at 00:00, ≥10s apart) from this project's transcript."
            actions={
              <div className="row gap-2">
                {chaptersText && (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      void navigator.clipboard?.writeText(chaptersText);
                      setNotice("Copied chapter timestamps to clipboard.");
                    }}
                  >
                    Copy chapters
                  </Button>
                )}
                <Button size="sm" variant="primary" loading={chaptersBusy} onClick={runStudioChapters}>
                  Generate chapters
                </Button>
              </div>
            }
          >
            {chaptersSource && (
              <div className="mb-2">
                <Badge tone={chaptersSource === "ai" ? "success" : "warning"}>
                  {chaptersSource === "ai" ? "Generated by Gemini AI" : "Transcript fallback"}
                </Badge>
              </div>
            )}
            {chapters.length === 0 ? (
              <p className="text-sm text-muted">Requires a completed transcript. Click “Generate chapters” to extract markers.</p>
            ) : (
              <pre
                className="mono text-sm"
                style={{
                  padding: 12,
                  borderRadius: 8,
                  background: "var(--surface-alt, #f6f3ec)",
                  border: "1px solid var(--border)",
                  whiteSpace: "pre-wrap",
                  margin: 0,
                }}
              >
                {chaptersText}
              </pre>
            )}
          </Card>

          <Card
            className="mt-4"
            title="Full SEO YouTube Description"
            description="Paste-ready description combining hook summary, key takeaways, timestamped chapters, and hashtags (free via Gemini, local Ollama, or transcript fallback)."
            actions={
              <div className="row gap-2">
                {descText && (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      void navigator.clipboard?.writeText(descText);
                      setNotice("Copied YouTube description to clipboard.");
                    }}
                  >
                    Copy description
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="primary"
                  loading={descBusy}
                  onClick={async () => {
                    if (!id) return;
                    setDescBusy(true);
                    setErr(null);
                    try {
                      const res = await api.generateStudioDescription(id);
                      setDescText(res.description);
                      setDescSource(res.source);
                    } catch (e) {
                      setErr(e instanceof Error ? e.message : "Could not generate description");
                    } finally {
                      setDescBusy(false);
                    }
                  }}
                >
                  Generate description
                </Button>
              </div>
            }
          >
            {descSource && (
              <div className="mb-2">
                <Badge tone={descSource === "ai" ? "success" : "warning"}>
                  {descSource === "ai" ? "Generated by AI" : "Transcript fallback (free)"}
                </Badge>
              </div>
            )}
            {!descText ? (
              <p className="text-sm text-muted">Requires a completed transcript. Click “Generate description” to build a paste-ready block.</p>
            ) : (
              <pre
                className="mono text-sm"
                style={{
                  padding: 12,
                  borderRadius: 8,
                  background: "var(--surface-alt, #f6f3ec)",
                  border: "1px solid var(--border)",
                  whiteSpace: "pre-wrap",
                  margin: 0,
                }}
              >
                {descText}
              </pre>
            )}
          </Card>
        </div>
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

      <Modal
        open={weekOpen}
        onClose={() => setWeekOpen(false)}
        title="Schedule a week of Shorts"
        footer={
          <div className="row gap-2">
            <Button variant="secondary" onClick={() => setWeekOpen(false)}>Cancel</Button>
            <Button
              variant="primary"
              loading={weekBusy}
              disabled={weekAccountIds.length === 0 || ready.length === 0}
              onClick={submitScheduleWeek}
            >
              Schedule {ready.length} clip(s)
            </Button>
          </div>
        }
      >
        <div className="stack gap-4">
          <p className="text-sm text-secondary" style={{ margin: 0 }}>
            Spread all <strong>{ready.length}</strong> completed clip(s) across upcoming calendar days.
            Already-booked hour slots on your selected channels are skipped automatically.
          </p>
          {socialAccounts.length === 0 ? (
            <InlineNote tone="warning">
              No publishing channels connected yet. Connect YouTube or Instagram in{" "}
              <Link to="/social-accounts">Social accounts</Link> first.
            </InlineNote>
          ) : (
            <div className="stack gap-2">
              <span className="label">Target channels</span>
              {socialAccounts.map((acc) => (
                <label key={acc.id} className="row gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={weekAccountIds.includes(acc.id)}
                    onChange={(e) =>
                      setWeekAccountIds((prev) =>
                        e.target.checked ? [...prev, acc.id] : prev.filter((x) => x !== acc.id),
                      )
                    }
                  />
                  <span>{acc.display_name || acc.username || acc.platform} ({acc.platform})</span>
                </label>
              ))}
            </div>
          )}
          <div className="grid grid--3">
            <Field label="Hour (UTC)" htmlFor="wk-hour">
              <input
                id="wk-hour"
                className="input"
                type="number"
                min={0}
                max={23}
                value={weekHour}
                onChange={(e) => setWeekHour(Math.min(23, Math.max(0, Number(e.target.value) || 0)))}
              />
            </Field>
            <Field label="Every N days" htmlFor="wk-int">
              <input
                id="wk-int"
                className="input"
                type="number"
                min={1}
                max={14}
                value={weekInterval}
                onChange={(e) => setWeekInterval(Math.min(14, Math.max(1, Number(e.target.value) || 1)))}
              />
            </Field>
            <Field label="Privacy" htmlFor="wk-priv">
              <select
                id="wk-priv"
                className="select"
                value={weekPrivacy}
                onChange={(e) => setWeekPrivacy(e.target.value as typeof weekPrivacy)}
              >
                <option value="private">Private</option>
                <option value="unlisted">Unlisted</option>
                <option value="public">Public</option>
              </select>
            </Field>
          </div>
        </div>
      </Modal>
    </div>
  );
}
