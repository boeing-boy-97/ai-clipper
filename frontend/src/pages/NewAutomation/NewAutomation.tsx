import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api, uploadToSignedUrl } from "../../services/api";
import {
  automationApi,
  integrationsApi,
  socialApi,
  type AutomationMode,
  type PipelineStatus,
  type SocialAccount,
} from "../../services/integrations";
import { DEFAULTS, type ClipSettings } from "../../types";
import { Card } from "../../components/layout/Card";
import { Button } from "../../components/forms/Button";
import { Field } from "../../components/forms/Field";
import { Tabs } from "../../components/navigation/Tabs";
import { Badge } from "../../components/feedback/StatusBadge";
import { InlineError, InlineNote } from "../../components/feedback/States";
import "./NewAutomation.css";

const YT = /(?:youtube\.com\/(?:watch\?v=|shorts\/|embed\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/;
const DRIVE = /drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?.*id=)([A-Za-z0-9_-]{8,})/;
const ALLOWED_MIME = new Set(["video/mp4", "video/quicktime", "video/x-matroska", "video/webm", "video/x-msvideo"]);
type Meta = {
  video_id: string;
  title: string;
  channel: string;
  thumbnail: string;
  duration_seconds: number | null;
  embed_url: string;
  download_supported?: boolean;
};
type SourceKind = "upload" | "youtube" | "drive";
type Privacy = "private" | "unlisted" | "public";

const STEPS = ["Source video", "Clip & publish settings", "Review & start"] as const;

const MODE_LABELS: Record<AutomationMode, string> = {
  manual: "Manual approval (review each clip before posting)",
  bulk: "Queue drafts for bulk approval",
  auto: "Auto-publish to selected channels",
};

function guessContentType(file: File): string {
  if (ALLOWED_MIME.has(file.type)) return file.type;
  const ext = file.name.split(".").pop()?.toLowerCase();
  if (ext === "mov") return "video/quicktime";
  if (ext === "mkv") return "video/x-matroska";
  if (ext === "webm") return "video/webm";
  if (ext === "avi") return "video/x-msvideo";
  return "video/mp4";
}

export default function NewAutomation() {
  const navigate = useNavigate();
  const [step, setStep] = useState(0);
  const [sourceKind, setSourceKind] = useState<SourceKind>("upload");
  const [file, setFile] = useState<File | null>(null);
  const [uploadPct, setUploadPct] = useState<number | null>(null);
  const [url, setUrl] = useState("");
  const [driveUrl, setDriveUrl] = useState("");
  const [meta, setMeta] = useState<Meta | null>(null);
  const [name, setName] = useState("");
  const [settings, setSettings] = useState<ClipSettings>(DEFAULTS);
  const [publishMode, setPublishMode] = useState<AutomationMode>("manual");
  const [targetAccountIds, setTargetAccountIds] = useState<string[]>([]);
  const [privacy, setPrivacy] = useState<Privacy>("private");
  const [saveWorkflow, setSaveWorkflow] = useState(true);
  const [accounts, setAccounts] = useState<SocialAccount[]>([]);
  const [status, setStatus] = useState<PipelineStatus | null>(null);
  const [rights, setRights] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [urlError, setUrlError] = useState<string | null>(null);

  useEffect(() => {
    Promise.all([
      socialApi.list().catch(() => [] as SocialAccount[]),
      integrationsApi.status().catch(() => null),
    ]).then(([accts, st]) => {
      setAccounts(accts.filter((a) => a.platform !== "google_drive" && a.status === "connected" && a.publishing_enabled));
      setStatus(st);
    });
  }, []);

  const urlValid = YT.test(url.trim());
  const driveValid = DRIVE.test(driveUrl.trim());
  const ytDisabled = meta?.download_supported === false || (status !== null && !status.youtube_download_enabled);
  const driveDisabled = status !== null && !status.drive_download_enabled;
  const driveConnected = (status?.connected_accounts.google_drive ?? 0) > 0;
  const missingTranscription = status !== null && !status.ai.groq && !status.ai.openai;

  function onFilePicked(picked: File | null) {
    setErr(null);
    if (!picked) { setFile(null); return; }
    if (picked.size > 2048 * 1024 * 1024) {
      setErr("File exceeds the 2048 MB maximum upload size.");
      return;
    }
    setFile(picked);
    if (!name) setName(picked.name.replace(/\.[^.]+$/, "").slice(0, 120) || "Untitled project");
  }

  async function previewSource() {
    if (!urlValid) { setUrlError("Enter a valid YouTube video, Shorts or youtu.be link."); return; }
    setUrlError(null); setChecking(true); setErr(null);
    try {
      const m = await api.validateYoutube(url.trim());
      setMeta(m);
      if (!name) setName(m.title?.slice(0, 120) || "Untitled project");
      if (m.download_supported !== false) setStep(1);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not read that link");
    } finally { setChecking(false); }
  }

  function toggleTarget(id: string) {
    setTargetAccountIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  async function start() {
    if (!rights) { setErr("Confirm you have the rights to process and republish this video."); return; }
    if (publishMode === "auto" && targetAccountIds.length === 0) {
      setErr("Automatic publishing requires selecting at least one connected YouTube or Instagram channel.");
      return;
    }
    setBusy(true); setErr(null); setUploadPct(null);
    const shouldCreateWorkflow = saveWorkflow || publishMode !== "manual" || targetAccountIds.length > 0;
    const workflowSettings = {
      ...settings,
      privacy,
      ...(settings.aspect_ratio === "9:16" ? { default_hashtags: ["#Shorts"] } : {}),
    };

    try {
      let projectId: string;
      let sourceId: string;
      let directJobId: string | null = null;

      if (sourceKind === "upload") {
        if (!file) { setErr("Choose a video file to upload."); setBusy(false); return; }
        const contentType = guessContentType(file);
        const project = await api.createProject({ name: name || "Untitled project", settings });
        projectId = project.id;
        const signed = await api.uploadUrl({
          project_id: project.id,
          filename: file.name,
          content_type: contentType,
          size_bytes: file.size,
        });
        setUploadPct(0);
        await uploadToSignedUrl(signed.url, file, signed.headers ?? {}, (f) => setUploadPct(Math.round(f * 100)));
        await api.completeUpload(project.id, signed.source_id);
        sourceId = signed.source_id;
      } else if (sourceKind === "drive") {
        if (!driveValid) { setErr("Enter a valid Google Drive file link."); setBusy(false); return; }
        const project = await api.createProject({ name: name || "Untitled Drive project", settings });
        projectId = project.id;
        const res = await api.startFromDrive(project.id, driveUrl.trim(), settings, !shouldCreateWorkflow);
        sourceId = res.source.id;
        directJobId = res.job_id;
      } else {
        const project = await api.createProject({ name: name || "Untitled project", youtube_url: url.trim(), settings });
        projectId = project.id;
        const res = await api.startFromYoutube(project.id, url.trim(), settings, !shouldCreateWorkflow);
        sourceId = res.source.id;
        directJobId = res.job_id;
      }

      if (shouldCreateWorkflow) {
        const wf = await automationApi.create({
          name: (name || "Untitled automation").slice(0, 120),
          project_id: projectId,
          source_id: sourceId,
          mode: publishMode,
          target_account_ids: targetAccountIds,
          settings: workflowSettings,
          enabled: true,
        });
        const run = await automationApi.run(wf.id);
        navigate(`/projects/${projectId}${run.job_id ? `?job=${run.job_id}` : ""}`);
        return;
      }

      if (!directJobId) {
        const res = await api.startProcessing(projectId, sourceId, settings);
        directJobId = res?.job_id ?? null;
      }
      navigate(`/projects/${projectId}${directJobId ? `?job=${directJobId}` : ""}`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not start processing");
    } finally {
      setBusy(false);
      setUploadPct(null);
    }
  }

  return (
    <div className="newauto">
      <div className="page-head">
        <div>
          <h1 className="page-title">Create automation</h1>
          <p className="page-subtitle">
            Upload a video file or paste a link, choose how the clips should look, attach a YouTube
            or Instagram destination, and the pipeline handles import, transcription, moment detection,
            captions, rendering, and publishing.
          </p>
        </div>
      </div>

      {missingTranscription && (
        <div className="mb-4">
          <InlineNote tone="warning">
            No AI transcription API key (Groq or OpenAI) is detected yet. You can still upload, or{" "}
            <Link to="/integrations">configure API keys</Link> first so jobs finish smoothly.
          </InlineNote>
        </div>
      )}

      <ol className="steps" aria-label="Progress">
        {STEPS.map((label, i) => (
          <li key={label} className={`steps__item ${i === step ? "steps__item--active" : ""} ${i < step ? "steps__item--done" : ""}`}>
            <span className="steps__index">{i < step ? "✓" : i + 1}</span>
            <span>{label}</span>
          </li>
        ))}
      </ol>

      {step !== 0 && (sourceKind === "youtube" ? meta : sourceKind === "drive" ? driveUrl : file) && (
        <div className="source-bar">
          {sourceKind === "youtube" && meta ? (
            <>
              <img src={meta.thumbnail} alt="" className="source-bar__thumb" />
              <div className="grow">
                <div className="source-bar__title clamp-2">{meta.title}</div>
                <div className="text-xs text-muted">
                  {meta.channel}
                  {meta.duration_seconds ? ` · ${Math.round(meta.duration_seconds / 60)} min` : ""}
                </div>
              </div>
            </>
          ) : sourceKind === "drive" ? (
            <div className="grow">
              <div className="source-bar__title clamp-2">{driveUrl}</div>
              <div className="text-xs text-muted">Google Drive import (drive.readonly)</div>
            </div>
          ) : file ? (
            <div className="grow">
              <div className="source-bar__title">{file.name}</div>
              <div className="text-xs text-muted">{(file.size / 1024 / 1024).toFixed(1)} MB · Direct upload</div>
            </div>
          ) : null}
          <Button size="sm" variant="ghost" onClick={() => setStep(0)}>Change</Button>
        </div>
      )}

      {step === 0 && (
        <Card title="Source video" description="Upload an original video file directly to private storage, or import a YouTube or Google Drive video you own.">
          <div className="stack gap-4">
            <Tabs<SourceKind>
              ariaLabel="Source type"
              value={sourceKind}
              onChange={(v) => { setSourceKind(v); setErr(null); setUrlError(null); }}
              tabs={[
                { id: "upload", label: "Upload video file" },
                { id: "youtube", label: "YouTube link" },
                { id: "drive", label: "Google Drive" },
              ]}
            />

            {sourceKind === "upload" ? (
              <>
                <Field
                  label="Video file"
                  htmlFor="source-file"
                  required
                  hint="MP4, MOV, MKV, WebM, or AVI up to 2 GB. Uploaded directly to storage."
                >
                  <input
                    id="source-file"
                    className="input"
                    type="file"
                    accept="video/mp4,video/quicktime,video/x-matroska,video/webm,video/x-msvideo,.mp4,.mov,.mkv,.webm,.avi"
                    onChange={(e) => onFilePicked(e.target.files?.[0] ?? null)}
                  />
                </Field>
                {file && (
                  <div className="text-sm text-secondary">
                    Selected: <strong>{file.name}</strong> ({(file.size / 1024 / 1024).toFixed(1)} MB)
                  </div>
                )}
                <InlineError>{err}</InlineError>
                <div className="row gap-2 row--wrap">
                  <Button variant="primary" onClick={() => setStep(1)} disabled={!file}>
                    Continue
                  </Button>
                </div>
              </>
            ) : sourceKind === "youtube" ? (
              <>
                {ytDisabled && (
                  <InlineNote tone="warning">
                    YouTube URL download is disabled on the backend (<code className="mono">YOUTUBE_DOWNLOAD_ENABLED=false</code>).
                    Enable <code className="mono">YOUTUBE_DOWNLOAD_ENABLED=true</code> on both your API (Render) and
                    worker service to import links directly, or switch to <strong>Upload video file</strong>.
                  </InlineNote>
                )}

                <Field label="YouTube URL" htmlFor="yt-url" required error={urlError}
                  hint="Watch, Shorts and youtu.be links are all accepted.">
                  <input
                    id="yt-url"
                    className="input"
                    value={url}
                    onChange={(e) => { setUrl(e.target.value); setMeta(null); setUrlError(null); }}
                    onBlur={() => url && !urlValid && setUrlError("This does not look like a YouTube link.")}
                    placeholder="https://www.youtube.com/watch?v=…"
                    inputMode="url"
                  />
                </Field>

                <div className="row gap-2 row--wrap">
                  <Button variant="primary" onClick={previewSource} disabled={checking || !url.trim()} loading={checking}>
                    {checking ? "Reading video…" : "Read video details"}
                  </Button>
                  {meta && meta.download_supported !== false && (
                    <Button onClick={() => setStep(1)}>Continue</Button>
                  )}
                </div>

                <InlineError>{err}</InlineError>

                {meta && (
                  <div className="source-preview">
                    <img src={meta.thumbnail} alt="" className="source-preview__thumb" />
                    <div className="grow">
                      <h3 className="source-preview__title clamp-2">{meta.title}</h3>
                      <p className="text-sm text-secondary">{meta.channel}</p>
                      <p className="text-xs text-muted">
                        {meta.duration_seconds ? `${Math.round(meta.duration_seconds / 60)} minutes` : "duration unknown"}
                      </p>
                    </div>
                  </div>
                )}

                <InlineNote tone="warning">
                  Processing a YouTube link requires that you own the video or have permission to republish it
                  — the confirmation on the last step is recorded with the job.
                </InlineNote>
              </>
            ) : (
              <>
                {driveDisabled && (
                  <InlineNote tone="warning">
                    Google Drive import is currently disabled (<code className="mono">DRIVE_DOWNLOAD_ENABLED=false</code>).
                    Enable <code className="mono">DRIVE_DOWNLOAD_ENABLED=true</code> on both the API and worker to use Drive imports.
                  </InlineNote>
                )}
                {!driveDisabled && !driveConnected && (
                  <InlineNote tone="warning">
                    Connect your Google Drive account first in <Link to="/social-accounts">Social accounts</Link> (read-only access).
                  </InlineNote>
                )}
                <Field
                  label="Google Drive file link"
                  htmlFor="drive-url"
                  required
                  hint="Paste a Google Drive video URL (e.g. https://drive.google.com/file/d/…/view)."
                >
                  <input
                    id="drive-url"
                    className="input"
                    value={driveUrl}
                    onChange={(e) => {
                      setDriveUrl(e.target.value);
                      if (!name && DRIVE.test(e.target.value.trim())) setName("Google Drive video");
                    }}
                    placeholder="https://drive.google.com/file/d/…/view"
                    inputMode="url"
                  />
                </Field>
                <InlineError>{err}</InlineError>
                <div className="row gap-2 row--wrap">
                  <Button
                    variant="primary"
                    disabled={!driveValid || driveDisabled || !driveConnected}
                    onClick={() => setStep(1)}
                  >
                    Continue
                  </Button>
                </div>
              </>
            )}
          </div>
        </Card>
      )}

      {step === 1 && (
        <Card title="Clip & publishing settings" description="Configure the generated vertical Shorts and optionally connect a YouTube or Instagram destination.">
          <div className="stack gap-5">
            <Field label="Automation / project name" htmlFor="proj-name" required>
              <input id="proj-name" className="input" value={name} onChange={(e) => setName(e.target.value)} />
            </Field>

            <div className="grid grid--3">
              <Field label="Clips to generate" htmlFor="clip-count">
                <input id="clip-count" className="input" type="number" min={1} max={10}
                  value={settings.clip_count}
                  onChange={(e) => setSettings({ ...settings, clip_count: Math.min(10, Math.max(1, Number(e.target.value) || 1)) })} />
              </Field>
              <Field label="Clip length" htmlFor="clip-length">
                <select id="clip-length" className="select" value={`${settings.min_duration}-${settings.max_duration}`}
                  onChange={(e) => {
                    const [a, b] = e.target.value.split("-").map(Number);
                    setSettings({ ...settings, min_duration: a, max_duration: b });
                  }}>
                  <option value="15-30">Short · 15–30s</option>
                  <option value="30-60">Medium · 30–60s</option>
                  <option value="60-90">Long · 60–90s</option>
                </select>
              </Field>
              <Field label="Format" htmlFor="aspect">
                <select id="aspect" className="select" value={settings.aspect_ratio}
                  onChange={(e) => setSettings({ ...settings, aspect_ratio: e.target.value as ClipSettings["aspect_ratio"] })}>
                  <option value="9:16">Vertical 9:16 (YouTube Shorts)</option>
                  <option value="1:1">Square 1:1</option>
                  <option value="16:9">Landscape 16:9</option>
                </select>
              </Field>
            </div>

            <div className="grid grid--3">
              <Field label="Captions" htmlFor="captions">
                <select id="captions" className="select" value={settings.captions ? "on" : "off"}
                  onChange={(e) => setSettings({ ...settings, captions: e.target.value === "on" })}>
                  <option value="on">Burned-in subtitles</option>
                  <option value="off">No captions</option>
                </select>
              </Field>
              <Field label="Caption style" htmlFor="caption-style">
                <select id="caption-style" className="select" value={settings.caption_style}
                  onChange={(e) => setSettings({ ...settings, caption_style: e.target.value as ClipSettings["caption_style"] })}>
                  <option value="bold_keyword">Bold keyword</option>
                  <option value="word_pop">Word pop (karaoke)</option>
                  <option value="hormozi">Hormozi bold</option>
                  <option value="lime">Lime pop (neon)</option>
                  <option value="pill">Pill highlight</option>
                  <option value="one_word">One word punch</option>
                  <option value="cinema_serif">Cinema serif</option>
                  <option value="cine">Cine orange (Pro mode)</option>
                  <option value="clean">Clean</option>
                  <option value="minimal">Minimal</option>
                  <option value="large_social">Large social</option>
                </select>
              </Field>
              <Field label="Language" htmlFor="language">
                <select id="language" className="select" value={settings.language}
                  onChange={(e) => setSettings({ ...settings, language: e.target.value })}>
                  <option value="auto">Auto-detect</option>
                  <option value="en">English</option>
                  <option value="hi">Hindi</option>
                  <option value="es">Spanish</option>
                  <option value="pt">Portuguese</option>
                </select>
              </Field>
            </div>

            <div className="grid grid--2">
              <Field label="Vertical framing layout" htmlFor="layout-mode" hint="How widescreen 16:9 footage is adapted to vertical 9:16.">
                <select id="layout-mode" className="select" value={settings.layout_mode ?? "crop"}
                  onChange={(e) => setSettings({ ...settings, layout_mode: e.target.value as ClipSettings["layout_mode"] })}>
                  <option value="crop">Center / face-aware crop (fill)</option>
                  <option value="auto">Auto (AI vision / speaker detection)</option>
                  <option value="screencast">Screencast (full slides top + speaker cam bottom)</option>
                  <option value="split">Dual-speaker split screen (captions on seam)</option>
                  <option value="panel">Panel 2×2 grid (3–4 person podcast / debate)</option>
                  <option value="blur_bg">Blurred background (fit inside 9:16)</option>
                  <option value="fit">Letterbox fit (no crop)</option>
                </select>
              </Field>
              <Field label="Opening hook banner" htmlFor="hook-overlay" hint="Burn the detected opening hook line over the first 3 seconds.">
                <select id="hook-overlay" className="select" value={settings.hook_overlay ? "on" : "off"}
                  onChange={(e) => setSettings({ ...settings, hook_overlay: e.target.value === "on" })}>
                  <option value="off">Off</option>
                  <option value="on">Show AI hook banner (3s)</option>
                </select>
              </Field>
            </div>

            <div className="grid grid--3">
              <Field label="Dynamic punch-in zoom" htmlFor="punch-in" hint="Subtle 1.12× push on key spoken beats (crop mode).">
                <select id="punch-in" className="select" value={settings.punch_in ? "on" : "off"}
                  onChange={(e) => setSettings({ ...settings, punch_in: e.target.value === "on" })}>
                  <option value="off">Off (static frame)</option>
                  <option value="on">On (beat-synced zoom)</option>
                </select>
              </Field>
              <Field label="Color grade" htmlFor="color-grade" hint="Allowlisted FFmpeg look applied on render.">
                <select id="color-grade" className="select" value={settings.color_grade ?? "none"}
                  onChange={(e) => setSettings({ ...settings, color_grade: e.target.value as ClipSettings["color_grade"] })}>
                  <option value="none">Original (no grade)</option>
                  <option value="vibrant">Vibrant social</option>
                  <option value="cinema">Cinema moody</option>
                  <option value="warm">Warm studio</option>
                  <option value="crisp">Crisp sharp</option>
                  <option value="bw">Monochrome B&amp;W</option>
                </select>
              </Field>
              <Field label="Brand watermark (optional)" htmlFor="wm-text" hint="Subtle corner handle burned into renders.">
                <input
                  id="wm-text"
                  className="input"
                  maxLength={48}
                  placeholder="@yourchannel"
                  value={settings.watermark_text ?? ""}
                  onChange={(e) => setSettings({ ...settings, watermark_text: e.target.value || undefined })}
                />
              </Field>
            </div>

            <Field label="Pro Mode: auto-remove dead air / silences" htmlFor="remove-silences" hint="Cuts long silent pauses (>0.65s) with word-boundary snapping right inside FFmpeg — 100% free.">
              <select id="remove-silences" className="select" value={settings.remove_silences ? "on" : "off"}
                onChange={(e) => setSettings({ ...settings, remove_silences: e.target.value === "on" })}>
                <option value="off">Off (keep natural pacing)</option>
                <option value="on">On (tighten silent pauses with jump cuts)</option>
              </select>
            </Field>

            <div className="grid grid--2">
              <Field label="Analyze from (seconds, optional)" htmlFor="src-start" hint="Skip intros on long streams or podcasts.">
                <input
                  id="src-start"
                  className="input"
                  type="number"
                  min={0}
                  placeholder="0 (beginning)"
                  value={settings.source_start ?? ""}
                  onChange={(e) => setSettings({ ...settings, source_start: e.target.value === "" ? null : Math.max(0, Number(e.target.value)) })}
                />
              </Field>
              <Field label="Analyze until (seconds, optional)" htmlFor="src-end" hint="Leave blank to analyze through the end.">
                <input
                  id="src-end"
                  className="input"
                  type="number"
                  min={1}
                  placeholder="Full duration"
                  value={settings.source_end ?? ""}
                  onChange={(e) => setSettings({ ...settings, source_end: e.target.value === "" ? null : Math.max(1, Number(e.target.value)) })}
                />
              </Field>
            </div>

            <div className="grid grid--2">
              <Field label="Publishing mode" htmlFor="pub-mode" hint="Controls what happens right after the worker renders your clips.">
                <select id="pub-mode" className="select" value={publishMode}
                  onChange={(e) => setPublishMode(e.target.value as AutomationMode)}>
                  <option value="manual">Manual approval (review every Short)</option>
                  <option value="bulk">Bulk approval (queue all rendered Shorts)</option>
                  <option value="auto">Auto-publish to YouTube / Instagram</option>
                </select>
              </Field>
              <Field label="YouTube privacy" htmlFor="yt-privacy" hint="Start with Private or Unlisted when testing a new channel.">
                <select id="yt-privacy" className="select" value={privacy}
                  onChange={(e) => setPrivacy(e.target.value as Privacy)}>
                  <option value="private">Private</option>
                  <option value="unlisted">Unlisted</option>
                  <option value="public">Public</option>
                </select>
              </Field>
            </div>

            <Field
              label="Target channels (optional for manual, required for auto-publish)"
              htmlFor="target-channels"
              hint={accounts.length
                ? "Rendered Shorts will be handed straight to the publishing queue for these channels."
                : "No publishing channels connected yet — you can connect YouTube in Social accounts anytime."}
            >
              {accounts.length === 0 ? (
                <div className="row gap-2 row--wrap">
                  <Link className="btn btn--secondary btn--sm" to="/social-accounts">Connect YouTube channel</Link>
                </div>
              ) : (
                <div id="target-channels" className="stack gap-2">
                  {accounts.map((a) => (
                    <label key={a.id} className="checkbox-row">
                      <input
                        type="checkbox"
                        checked={targetAccountIds.includes(a.id)}
                        onChange={() => toggleTarget(a.id)}
                      />
                      <span>
                        <Badge tone="info">{a.platform}</Badge>{" "}
                        {a.display_name ?? a.username ?? a.external_account_id}
                      </span>
                    </label>
                  ))}
                </div>
              )}
            </Field>

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={saveWorkflow || publishMode !== "manual" || targetAccountIds.length > 0}
                disabled={publishMode !== "manual" || targetAccountIds.length > 0}
                onChange={(e) => setSaveWorkflow(e.target.checked)}
              />
              <span>Save as a reusable automation in Automations (keeps checkpoint history and publishing hand-off).</span>
            </label>

            <div>
              <button className="link-toggle" type="button" onClick={() => setAdvanced((v) => !v)}>
                {advanced ? "Hide advanced settings" : "Show advanced settings"}
              </button>
              {advanced && (
                <div className="grid grid--2 mt-3">
                  <Field label="Content type" htmlFor="content-type">
                    <select id="content-type" className="select" value={settings.content_type}
                      onChange={(e) => setSettings({ ...settings, content_type: e.target.value as ClipSettings["content_type"] })}>
                      <option value="podcast">Podcast</option>
                      <option value="interview">Interview</option>
                      <option value="tutorial">Tutorial</option>
                      <option value="education">Education</option>
                      <option value="commentary">Commentary</option>
                    </select>
                  </Field>
                  <Field label="Priority keywords" htmlFor="keywords" hint="Comma separated. Moments mentioning these rank higher.">
                    <input id="keywords" className="input" placeholder="pricing, hiring, retention"
                      value={(settings.keywords ?? []).join(", ")}
                      onChange={(e) => setSettings({ ...settings, keywords: e.target.value.split(",").map((s) => s.trim()).filter(Boolean) })} />
                  </Field>
                </div>
              )}
            </div>

            <div className="row row--between gap-3 row--wrap">
              <Button onClick={() => setStep(0)}>Back</Button>
              <Button variant="primary" onClick={() => setStep(2)} disabled={!name.trim()}>Continue</Button>
            </div>
          </div>
        </Card>
      )}

      {step === 2 && (
        <Card title="Review & start" description="Check the summary, then start the pipeline. You can close the tab once upload finishes — processing runs on the server.">
          <div className="stack gap-5">
            {sourceKind === "youtube" && meta && (
              <div className="source-preview">
                <img src={meta.thumbnail} alt="" className="source-preview__thumb" />
                <div className="grow">
                  <h3 className="source-preview__title clamp-2">{meta.title}</h3>
                  <p className="text-sm text-secondary">{meta.channel}</p>
                </div>
              </div>
            )}

            <dl className="summary">
              <div><dt>Automation</dt><dd>{name || "Untitled project"}</dd></div>
              <div>
                <dt>Source</dt>
                <dd>
                  {sourceKind === "upload"
                    ? `Upload (${file?.name ?? ""})`
                    : sourceKind === "drive"
                      ? "Google Drive link"
                      : "YouTube link"}
                </dd>
              </div>
              <div><dt>Clips</dt><dd>{settings.clip_count} × {settings.min_duration}–{settings.max_duration}s</dd></div>
              <div><dt>Format</dt><dd>{settings.aspect_ratio} · {settings.captions ? `${settings.caption_style} captions` : "no captions"}</dd></div>
              <div><dt>Language</dt><dd>{settings.language === "auto" ? "Auto-detect" : settings.language}</dd></div>
              <div>
                <dt>Publishing</dt>
                <dd>
                  {MODE_LABELS[publishMode]}
                  {targetAccountIds.length > 0 ? ` · ${targetAccountIds.length} channel(s) · ${privacy}` : ""}
                </dd>
              </div>
            </dl>

            {publishMode === "auto" && targetAccountIds.length === 0 && (
              <InlineNote tone="warning">
                Go back to Step 2 and select at least one connected YouTube or Instagram channel, or switch publishing mode to Manual approval.
              </InlineNote>
            )}

            <label className="checkbox-row">
              <input type="checkbox" checked={rights} onChange={(e) => setRights(e.target.checked)} />
              <span>
                I own this video or have written permission to cut and republish it.
                This confirmation is stored with the job.
              </span>
            </label>

            {uploadPct !== null && (
              <div className="text-sm text-secondary">Uploading video to storage… {uploadPct}%</div>
            )}
            <InlineError>{err}</InlineError>

            <div className="row row--between gap-3 row--wrap">
              <Button onClick={() => setStep(1)} disabled={busy}>Back</Button>
              <Button
                variant="primary"
                onClick={start}
                disabled={busy || !rights || (publishMode === "auto" && targetAccountIds.length === 0)}
                loading={busy}
              >
                {uploadPct !== null ? `Uploading ${uploadPct}%…` : busy ? "Starting pipeline…" : "Start automation"}
              </Button>
            </div>
          </div>
        </Card>
      )}
    </div>
  );
}
