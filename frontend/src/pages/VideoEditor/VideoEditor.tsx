import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { api } from "../../services/api";
import { useJobStatus } from "../../hooks/useJobStatus";
import type { Clip } from "../../types";
import { Button } from "../../components/forms/Button";
import { Field } from "../../components/forms/Field";
import { InlineError, InlineNote } from "../../components/feedback/States";
import { formatTime } from "../../components/video/ClipThumbnail";
import "./VideoEditor.css";

/**
 * Dark workspace — the only place a dark surface is used, because judging video,
 * captions and safe areas is materially easier against #171A1F than against white.
 * Edits are saved to the clip, then a NEW render job is queued on the server.
 */
export default function VideoEditor() {
  const { clipId = "" } = useParams();
  const navigate = useNavigate();
  const [clip, setClip] = useState<(Clip & { segments?: { idx: number; start_seconds: number; end_seconds: number; text: string }[] }) | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState(0);
  const [aspect, setAspect] = useState("9:16");
  const [style, setStyle] = useState("bold_keyword");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [renderJobId, setRenderJobId] = useState<string | null>(null);
  const { job: renderJob } = useJobStatus(renderJobId, 2000);

  // Caption styling — every value here is sent to the render API and applied by FFmpeg.
  const [font, setFont] = useState("Inter");
  const [fontSize, setFontSize] = useState(66);
  const [textColor, setTextColor] = useState("#FFFFFF");
  const [highlightColor, setHighlightColor] = useState("#FACC15");
  const [background, setBackground] = useState(false);
  const [position, setPosition] = useState<"bottom" | "middle" | "top">("bottom");
  const [cropBias, setCropBias] = useState(0.5);

  useEffect(() => {
    (async () => {
      try {
        const c = await api.getClip(clipId);
        setClip(c);
        setTitle(c.title);
        setStart(c.start_seconds);
        setEnd(c.end_seconds);
        setAspect(c.aspect_ratio);
        setStyle(c.caption_style);
      } catch (e) {
        setErr(e instanceof Error ? e.message : "Could not load this clip");
      } finally { setLoading(false); }
    })();
  }, [clipId]);

  useEffect(() => {
    if (!renderJob) return;
    if (renderJob.status === "completed") {
      setSaved("Re-render completed. Preview updated.");
      setRenderJobId(null);
      api.getClip(clipId).then((c) => setClip(c)).catch(() => {});
    } else if (renderJob.status === "failed" || renderJob.status === "cancelled") {
      setRenderError(renderJob.error_message ?? "Re-render failed");
      setSaved(null);
      setRenderJobId(null);
    }
  }, [renderJob, clipId]);

  const duration = Math.max(0, end - start);
  const invalid = duration <= 1 || end <= start || start < 0;

  const cuePreview = useMemo(
    () => (clip?.segments ?? []).filter((s) => s.end_seconds > start && s.start_seconds < end).slice(0, 6),
    [clip, start, end],
  );

  const stylePayload = {
    caption_font: font,
    caption_size: fontSize,
    caption_color: textColor,
    keyword_highlight_color: highlightColor,
    caption_background: background,
    caption_position: position,
    crop_bias: cropBias,
  };

  async function saveAndRender() {
    if (invalid) { setErr("The end time must be at least 1 second after the start time."); return; }
    setSaving(true); setErr(null); setSaved(null); setRenderError(null);
    try {
      await api.updateClip(clipId, {
        title, start_seconds: start, end_seconds: end, aspect_ratio: aspect, caption_style: style,
      } as Partial<Clip>);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not save the clip");
      setSaving(false);
      return;
    }
    try {
      const job = await api.renderClip(clipId, {
        start_seconds: start, end_seconds: end, aspect_ratio: aspect, caption_style: style,
        ...stylePayload,
      });
      setRenderJobId(job.job_id);
      setSaved("Saved. Re-rendering clip… preview updates automatically when ready.");
    } catch (e) {
      // Never claim success here: the metadata saved but no new video was queued.
      setRenderError(e instanceof Error ? e.message : "The re-render could not be queued");
    } finally { setSaving(false); }
  }

  if (loading) return <div className="editor editor--center">Loading editor…</div>;
  if (err && !clip) return <div className="editor editor--center"><p>{err}</p><Button onClick={() => navigate(-1)}>Go back</Button></div>;

  return (
    <div className="editor">
      <header className="editor__bar">
        <div className="row gap-3">
          <Link to={`/projects/${clip?.project_id}`} className="editor__back">← Project</Link>
          <span className="editor__sep" aria-hidden />
          <input
            className="editor__title-input"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            maxLength={160}
            size={Math.min(64, Math.max(24, title.length + 4))}
            aria-label="Clip title"
          />
        </div>
        <div className="row gap-2">
          <span className="editor__meta">{formatTime(start)} – {formatTime(end)} · {Math.round(duration)}s</span>
          <Button variant="primary" size="sm" onClick={saveAndRender} disabled={saving || invalid} loading={saving}>
            {saving ? "Saving…" : "Save & re-render"}
          </Button>
        </div>
      </header>

      <div className="editor__body">
        <section className="editor__stage" aria-label="Clip preview">
          <div className={`editor__canvas editor__canvas--${aspect.replace(":", "-")}`}>
            {clip?.preview_url ? (
              <video key={clip.preview_url} src={clip.preview_url} poster={clip.thumbnail_url ?? undefined} controls playsInline />
            ) : (
              <div className="editor__canvas-empty">
                <span className="editor__canvas-icon" aria-hidden>▷</span>
                <span>{clip?.status === "completed" ? "Preview loads once storage is connected" : "Rendering…"}</span>
              </div>
            )}
            {cuePreview.length > 0 && (
              <div
                className={`editor__caption-preview editor__caption-preview--${position}`}
                style={{
                  color: textColor,
                  fontSize: `${Math.round(fontSize * 0.28)}px`,
                  fontFamily: font === "DejaVu Sans" ? "var(--font-sans)" : "var(--font-sans)",
                  background: background ? "rgba(0,0,0,0.55)" : "transparent",
                  textShadow: background ? "none" : "0 1px 3px rgba(0,0,0,0.85)",
                }}
              >
                {cuePreview[0].text.slice(0, 90)}
              </div>
            )}
          </div>

          <div className="editor__timeline">
            <div className="editor__track">
              <div
                className="editor__range"
                style={{
                  left: `${(start / Math.max(1, (clip?.end_seconds ?? 1) + 20)) * 100}%`,
                  width: `${Math.min(100, (duration / Math.max(1, (clip?.end_seconds ?? 1) + 20)) * 100)}%`,
                }}
              />
            </div>
            <div className="editor__timeline-labels">
              <span>{formatTime(start)}</span>
              <span className="editor__timeline-duration">{Math.round(duration)}s selected</span>
              <span>{formatTime(end)}</span>
            </div>
          </div>
        </section>

        <aside className="editor__panel" aria-label="Clip settings">
          <div className="editor__panel-section">
            <h2 className="editor__panel-title">Trim</h2>
            <div className="editor__grid-2">
              <Field label="Start (seconds)" htmlFor="ed-start" error={start < 0 ? "Cannot be negative" : null}>
                <input id="ed-start" className="input editor__input" type="number" min={0} step={0.1}
                  value={start} onChange={(e) => setStart(Number(e.target.value))} />
              </Field>
              <Field label="End (seconds)" htmlFor="ed-end" error={end <= start ? "Must be after start" : null}>
                <input id="ed-end" className="input editor__input" type="number" min={0} step={0.1}
                  value={end} onChange={(e) => setEnd(Number(e.target.value))} />
              </Field>
            </div>
            <p className="hint">Clips are capped at 195 seconds for platform compatibility.</p>
          </div>

          <div className="editor__panel-section">
            <h2 className="editor__panel-title">Format & captions</h2>
            <Field label="Aspect ratio" htmlFor="ed-aspect">
              <select id="ed-aspect" className="select editor__input" value={aspect} onChange={(e) => setAspect(e.target.value)}>
                <option value="9:16">Vertical 9:16</option>
                <option value="1:1">Square 1:1</option>
                <option value="16:9">Landscape 16:9</option>
              </select>
            </Field>
            <Field label="Caption style" htmlFor="ed-style">
              <select id="ed-style" className="select editor__input" value={style} onChange={(e) => setStyle(e.target.value)}>
                <option value="bold_keyword">Bold keyword</option>
                <option value="clean">Clean</option>
                <option value="minimal">Minimal</option>
                <option value="large_social">Large social</option>
              </select>
            </Field>
          </div>

          <div className="editor__panel-section">
            <h2 className="editor__panel-title">Caption styling</h2>
            <div className="editor__grid-2">
              <Field label="Font" htmlFor="ed-font">
                <select id="ed-font" className="select editor__input" value={font} onChange={(e) => setFont(e.target.value)}>
                  <option value="Inter">Inter</option>
                  <option value="DejaVu Sans">DejaVu Sans</option>
                  <option value="Roboto">Roboto</option>
                  <option value="Montserrat">Montserrat</option>
                </select>
              </Field>
              <Field label="Size" htmlFor="ed-size">
                <input id="ed-size" className="input editor__input" type="number" min={28} max={120}
                  value={fontSize} onChange={(e) => setFontSize(Number(e.target.value))} />
              </Field>
              <Field label="Text colour" htmlFor="ed-color">
                <input id="ed-color" className="input editor__input" type="color"
                  value={textColor} onChange={(e) => setTextColor(e.target.value.toUpperCase())} />
              </Field>
              <Field label="Highlight" htmlFor="ed-highlight" hint="Used for the emphasised word.">
                <input id="ed-highlight" className="input editor__input" type="color"
                  value={highlightColor} onChange={(e) => setHighlightColor(e.target.value.toUpperCase())} />
              </Field>
            </div>
            <Field label="Position" htmlFor="ed-position">
              <select id="ed-position" className="select editor__input" value={position}
                onChange={(e) => setPosition(e.target.value as typeof position)}>
                <option value="bottom">Bottom</option>
                <option value="middle">Middle</option>
                <option value="top">Top</option>
              </select>
            </Field>
            <label className="editor__check">
              <input type="checkbox" checked={background} onChange={(e) => setBackground(e.target.checked)} />
              <span>Solid caption background</span>
            </label>
            <Field label="Framing (horizontal crop)" htmlFor="ed-crop" hint="Left keeps — Centre — right keeps">
              <input
                id="ed-crop" className="editor__range-input" type="range" min={0} max={1} step={0.05}
                value={cropBias} onChange={(e) => setCropBias(Number(e.target.value))}
                aria-valuetext={`${Math.round(cropBias * 100)}% from the left`}
              />
            </Field>
          </div>

          <div className="editor__panel-section">
            <h2 className="editor__panel-title">Captions in range</h2>
            {cuePreview.length === 0 ? (
              <p className="hint">No transcript segments inside this range.</p>
            ) : (
              <ul className="editor__cues">
                {cuePreview.map((s) => (
                  <li key={s.idx}>
                    <span className="editor__cue-time">{formatTime(s.start_seconds)}</span>
                    <span className="editor__cue-text">{s.text}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {err && <InlineError>{err}</InlineError>}
          {renderError && <InlineError>{renderError}</InlineError>}
          {saved && <InlineNote>{saved}</InlineNote>}
        </aside>
      </div>
    </div>
  );
}
