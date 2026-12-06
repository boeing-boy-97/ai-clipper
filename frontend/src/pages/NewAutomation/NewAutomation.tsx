import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { api, uploadToSignedUrl } from "../../services/api";
import { DEFAULTS, type ClipSettings } from "../../types";
import { Card } from "../../components/layout/Card";
import { Button } from "../../components/forms/Button";
import { Field } from "../../components/forms/Field";
import { Tabs } from "../../components/navigation/Tabs";
import { InlineError, InlineNote } from "../../components/feedback/States";
import "./NewAutomation.css";

const YT = /(?:youtube\.com\/(?:watch\?v=|shorts\/|embed\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/;
const ALLOWED_MIME = new Set(["video/mp4", "video/quicktime", "video/x-matroska", "video/webm", "video/x-msvideo"]);
type Meta = { video_id: string; title: string; channel: string; thumbnail: string; duration_seconds: number | null; embed_url: string };
type SourceKind = "upload" | "youtube";

const STEPS = ["Source video", "Clip settings", "Review & start"] as const;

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
  const [meta, setMeta] = useState<Meta | null>(null);
  const [name, setName] = useState("");
  const [settings, setSettings] = useState<ClipSettings>(DEFAULTS);
  const [rights, setRights] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [urlError, setUrlError] = useState<string | null>(null);

  const urlValid = YT.test(url.trim());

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
      setStep(1);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not read that link");
    } finally { setChecking(false); }
  }

  async function start() {
    if (!rights) { setErr("Confirm you have the rights to process and republish this video."); return; }
    setBusy(true); setErr(null); setUploadPct(null);
    try {
      if (sourceKind === "upload") {
        if (!file) { setErr("Choose a video file to upload."); setBusy(false); return; }
        const contentType = guessContentType(file);
        const project = await api.createProject({ name: name || "Untitled project", settings });
        const signed = await api.uploadUrl({
          project_id: project.id,
          filename: file.name,
          content_type: contentType,
          size_bytes: file.size,
        });
        setUploadPct(0);
        await uploadToSignedUrl(signed.url, file, signed.headers ?? {}, (f) => setUploadPct(Math.round(f * 100)));
        await api.completeUpload(project.id, signed.source_id);
        const res = await api.startProcessing(project.id, signed.source_id, settings);
        navigate(`/projects/${project.id}${res?.job_id ? `?job=${res.job_id}` : ""}`);
        return;
      }

      const project = await api.createProject({ name: name || "Untitled project", youtube_url: url.trim(), settings });
      const res = await api.startFromYoutube(project.id, url.trim(), settings);
      navigate(`/projects/${project.id}${res.job_id ? `?job=${res.job_id}` : ""}`);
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
            Upload a video file or paste a link, choose how the clips should look, and the pipeline
            handles import, transcription, moment detection, rendering and captions.
          </p>
        </div>
      </div>

      <ol className="steps" aria-label="Progress">
        {STEPS.map((label, i) => (
          <li key={label} className={`steps__item ${i === step ? "steps__item--active" : ""} ${i < step ? "steps__item--done" : ""}`}>
            <span className="steps__index">{i < step ? "✓" : i + 1}</span>
            <span>{label}</span>
          </li>
        ))}
      </ol>

      {step !== 0 && (sourceKind === "youtube" ? meta : file) && (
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
        <Card title="Source video" description="Upload an original video file directly to private storage, or import a YouTube link you own.">
          <div className="stack gap-4">
            <Tabs<SourceKind>
              ariaLabel="Source type"
              value={sourceKind}
              onChange={(v) => { setSourceKind(v); setErr(null); setUrlError(null); }}
              tabs={[
                { id: "upload", label: "Upload video file" },
                { id: "youtube", label: "YouTube link" },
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
            ) : (
              <>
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
            )}
          </div>
        </Card>
      )}

      {step === 1 && (
        <Card title="Clip settings" description="Sensible defaults — adjust only what matters for this video.">
          <div className="stack gap-5">
            <Field label="Project name" htmlFor="proj-name" required>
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
                  <option value="9:16">Vertical 9:16</option>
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
              <div><dt>Project</dt><dd>{name || "Untitled project"}</dd></div>
              <div><dt>Source</dt><dd>{sourceKind === "upload" ? `Upload (${file?.name ?? ""})` : "YouTube link"}</dd></div>
              <div><dt>Clips</dt><dd>{settings.clip_count} × {settings.min_duration}–{settings.max_duration}s</dd></div>
              <div><dt>Format</dt><dd>{settings.aspect_ratio} · {settings.captions ? `${settings.caption_style} captions` : "no captions"}</dd></div>
              <div><dt>Language</dt><dd>{settings.language === "auto" ? "Auto-detect" : settings.language}</dd></div>
              <div><dt>Publishing</dt><dd>Manual approval (nothing posts automatically)</dd></div>
            </dl>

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
              <Button variant="primary" onClick={start} disabled={busy || !rights} loading={busy}>
                {uploadPct !== null ? `Uploading ${uploadPct}%…` : busy ? "Starting pipeline…" : "Start processing"}
              </Button>
            </div>
          </div>
        </Card>
      )}
    </div>
  );
}
