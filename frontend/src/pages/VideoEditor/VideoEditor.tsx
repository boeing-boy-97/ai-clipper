import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { api } from "../../services/api";
import { useJobStatus } from "../../hooks/useJobStatus";
import type { Clip, EditSegment, LayoutMode } from "../../types";
import { Button } from "../../components/forms/Button";
import { Field } from "../../components/forms/Field";
import { InlineError, InlineNote } from "../../components/feedback/States";
import { formatTime } from "../../components/video/ClipThumbnail";
import "./VideoEditor.css";

type TrimPickMode = "seek" | "start" | "end";

const CAPTION_PRESET_OPTIONS = [
  { value: "bold_keyword", label: "Bold keyword (highlight)" },
  { value: "word_pop", label: "Word pop (active word)" },
  { value: "hormozi", label: "Hormozi (bold uppercase)" },
  { value: "pill", label: "Pill box (dark badge)" },
  { value: "one_word", label: "One word (rapid)" },
  { value: "clean", label: "Clean" },
  { value: "minimal", label: "Minimal" },
  { value: "large_social", label: "Large social" },
] as const;

const LAYOUT_OPTIONS: { value: LayoutMode; label: string; hint: string }[] = [
  { value: "crop", label: "Smart crop (fill)", hint: "Fills the frame using your horizontal crop position." },
  { value: "auto", label: "Auto reframe", hint: "Uses face tracking (or splits two speakers) when available." },
  { value: "blur_bg", label: "Blurred background", hint: "Sharp wide video centered over a soft blurred backdrop." },
  { value: "split", label: "Dual-speaker split (9:16)", hint: "Stacks left & right halves vertically for two-person interviews." },
  { value: "fit", label: "Letterbox fit", hint: "Shows 100% of the frame with dark studio bars." },
];

/**
 * Full-screen dark Clip Editor workspace.
 * Every control here persists to `ac_clips` / `pending_style` and drives real FFmpeg
 * rendering on the worker (trim, multi-segment jump cuts, layout mode, active-word ASS
 * captions, custom caption text override, and top hook text banner).
 */
export default function VideoEditor() {
  const { clipId = "" } = useParams();
  const navigate = useNavigate();
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const [clip, setClip] = useState<Clip | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState(0);
  const [aspect, setAspect] = useState("9:16");
  const [style, setStyle] = useState("bold_keyword");
  const [layoutMode, setLayoutMode] = useState<LayoutMode>("crop");
  const [autoReframe, setAutoReframe] = useState(false);

  // Caption & hook styling — hydrated from clip.pending_style on load.
  const [font, setFont] = useState("Inter");
  const [fontSize, setFontSize] = useState(66);
  const [textColor, setTextColor] = useState("#FFFFFF");
  const [highlightColor, setHighlightColor] = useState("#FACC15");
  const [background, setBackground] = useState(false);
  const [position, setPosition] = useState<"bottom" | "middle" | "top">("bottom");
  const [cropBias, setCropBias] = useState(0.5);
  const [captionText, setCaptionText] = useState("");
  const [hookText, setHookText] = useState("");
  const [hookDuration, setHookDuration] = useState(3.5);
  const [editSegments, setEditSegments] = useState<EditSegment[]>([]);

  // Interactive transcript & preview playback state
  const [playhead, setPlayhead] = useState(0);
  const [trimMode, setTrimMode] = useState<TrimPickMode>("seek");
  const [saving, setSaving] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [renderJobId, setRenderJobId] = useState<string | null>(null);
  const { job: renderJob } = useJobStatus(renderJobId, 2000);

  function hydrateClip(c: Clip) {
    setClip(c);
    setTitle(c.title);
    setStart(Number(c.start_seconds ?? 0));
    setEnd(Number(c.end_seconds ?? 0));
    setAspect(c.aspect_ratio || "9:16");
    setStyle(c.caption_style || "bold_keyword");
    setCaptionText(c.caption_text ?? "");

    const ps = c.pending_style ?? {};
    if (ps.caption_font) setFont(ps.caption_font);
    if (typeof ps.caption_size === "number") setFontSize(ps.caption_size);
    if (ps.caption_color) setTextColor(ps.caption_color.toUpperCase());
    if (ps.keyword_highlight_color) setHighlightColor(ps.keyword_highlight_color.toUpperCase());
    if (typeof ps.caption_background === "boolean") setBackground(ps.caption_background);
    if (ps.caption_position) setPosition(ps.caption_position);
    if (typeof ps.crop_bias === "number") setCropBias(ps.crop_bias);
    if (ps.layout_mode) setLayoutMode(ps.layout_mode);
    if (typeof ps.auto_reframe === "boolean") setAutoReframe(ps.auto_reframe);
    if (typeof ps.hook_text === "string") setHookText(ps.hook_text);
    if (typeof ps.hook_duration === "number") setHookDuration(ps.hook_duration);
    if (Array.isArray(ps.edit_segments)) setEditSegments(ps.edit_segments);
  }

  useEffect(() => {
    (async () => {
      try {
        const c = await api.getClip(clipId);
        hydrateClip(c);
      } catch (e) {
        setErr(e instanceof Error ? e.message : "Could not load this clip");
      } finally {
        setLoading(false);
      }
    })();
  }, [clipId]);

  useEffect(() => {
    if (!renderJob) return;
    if (renderJob.status === "completed") {
      setSaved("Re-render completed. Preview updated.");
      setRenderJobId(null);
      api.getClip(clipId).then(hydrateClip).catch(() => {});
    } else if (renderJob.status === "failed" || renderJob.status === "cancelled") {
      setRenderError(renderJob.error_message ?? "Re-render failed");
      setSaved(null);
      setRenderJobId(null);
    }
  }, [renderJob, clipId]);

  const timelineMax = useMemo(() => {
    const segMax = (clip?.segments ?? []).reduce((m, s) => Math.max(m, s.end_seconds), 0);
    return Math.max(10, clip?.source_duration_seconds ?? 0, segMax + 5, end + 15, (clip?.end_seconds ?? 0) + 15);
  }, [clip, end]);

  const activeSegments = editSegments.length >= 2 ? editSegments : null;
  const duration = useMemo(() => {
    if (activeSegments) {
      return activeSegments.reduce((sum, s) => sum + Math.max(0, s.end - s.start), 0);
    }
    return Math.max(0, end - start);
  }, [activeSegments, start, end]);

  const segmentsInvalid = editSegments.some((s) => s.start < 0 || s.end <= s.start + 0.4);
  const invalid = duration <= 1 || duration > 195 || (!activeSegments && (end <= start || start < 0)) || segmentsInvalid;

  const allSegments = useMemo(() => clip?.segments ?? [], [clip]);
  const inRangeSegments = useMemo(
    () => allSegments.filter((s) => s.end_seconds > start && s.start_seconds < end),
    [allSegments, start, end],
  );

  // Live preview caption tracks the video playhead relative to the clip start
  const livePreviewCaption = useMemo(() => {
    const customTrimmed = captionText.trim();
    const originalTrimmed = (clip?.caption_text ?? "").trim();
    if (customTrimmed && customTrimmed !== originalTrimmed) {
      return customTrimmed.split(/\s+/).slice(0, style === "one_word" ? 1 : style === "hormozi" ? 3 : 8).join(" ");
    }
    const absTime = (clip?.start_seconds ?? start) + playhead;
    const hit =
      inRangeSegments.find((s) => absTime >= s.start_seconds && absTime <= s.end_seconds) ??
      inRangeSegments[0];
    if (!hit) return "";
    const tokens = hit.text.split(/\s+/);
    if (style === "one_word") return (tokens[0] ?? "").toUpperCase();
    if (style === "hormozi") return tokens.slice(0, 3).join(" ").toUpperCase();
    return hit.text.slice(0, 90);
  }, [captionText, clip, inRangeSegments, playhead, start, style]);

  const showHookPreview = hookText.trim().length > 0 && playhead <= hookDuration;

  const buildPayload = () => ({
    title,
    start_seconds: Number(start.toFixed(2)),
    end_seconds: Number(end.toFixed(2)),
    aspect_ratio: aspect,
    caption_style: style,
    caption_text: captionText,
    caption_font: font,
    caption_size: fontSize,
    caption_color: textColor,
    keyword_highlight_color: highlightColor,
    caption_background: background || style === "pill",
    caption_position: position,
    crop_bias: cropBias,
    layout_mode: layoutMode,
    auto_reframe: autoReframe || layoutMode === "auto",
    hook_text: hookText.trim(),
    hook_duration: Number(hookDuration),
    edit_segments: editSegments.map((s) => ({
      start: Number(s.start.toFixed(2)),
      end: Number(s.end.toFixed(2)),
    })),
  });

  async function saveDraft() {
    if (invalid) {
      setErr("Clip duration must be between 1s and 195s, and every segment must end after it starts.");
      return;
    }
    setSaving(true); setErr(null); setSaved(null); setRenderError(null);
    try {
      const updated = await api.updateClip(clipId, buildPayload());
      setClip((prev) => (prev ? { ...prev, ...updated } : updated));
      setSaved("Draft saved. Click 'Save & re-render' to bake these edits into a new MP4.");
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not save draft");
    } finally {
      setSaving(false);
    }
  }

  async function saveAndRender() {
    if (invalid) {
      setErr("Clip duration must be between 1s and 195s, and every segment must end after it starts.");
      return;
    }
    setSaving(true); setErr(null); setSaved(null); setRenderError(null);
    const payload = buildPayload();
    try {
      await api.updateClip(clipId, payload);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not save the clip");
      setSaving(false);
      return;
    }
    try {
      const { title: _omitTitle, ...overrides } = payload;
      const job = await api.renderClip(clipId, overrides);
      setRenderJobId(job.job_id);
      setSaved("Saved. Re-rendering clip on the worker… preview updates automatically when ready.");
    } catch (e) {
      setRenderError(e instanceof Error ? e.message : "The re-render could not be queued");
    } finally {
      setSaving(false);
    }
  }

  async function handleDownload() {
    setDownloading(true); setErr(null);
    try {
      const res = await api.downloadClip(clipId);
      const a = document.createElement("a");
      a.href = res.url;
      a.download = res.filename || "clip.mp4";
      a.rel = "noreferrer";
      a.target = "_blank";
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Clip is not ready for download yet");
    } finally {
      setDownloading(false);
    }
  }

  function handleTranscriptClick(tStart: number, tEnd: number) {
    if (trimMode === "start") {
      const next = Math.max(0, Number(tStart.toFixed(2)));
      setStart(next);
      if (end <= next + 1) setEnd(Number((next + 5).toFixed(2)));
    } else if (trimMode === "end") {
      const next = Number(tEnd.toFixed(2));
      setEnd(next);
      if (start >= next - 1) setStart(Math.max(0, Number((next - 5).toFixed(2))));
    } else if (videoRef.current && clip) {
      const rel = Math.max(0, tStart - clip.start_seconds);
      videoRef.current.currentTime = rel;
      setPlayhead(rel);
      void videoRef.current.play().catch(() => {});
    }
  }

  function addMultiSegment() {
    if (editSegments.length === 0) {
      const mid = Number(((start + end) / 2).toFixed(2));
      if (end - start >= 6) {
        setEditSegments([
          { start: Number(start.toFixed(2)), end: Number((mid - 0.5).toFixed(2)) },
          { start: Number((mid + 0.5).toFixed(2)), end: Number(end.toFixed(2)) },
        ]);
      } else {
        setEditSegments([
          { start: Number(start.toFixed(2)), end: Number(end.toFixed(2)) },
          { start: Number((end + 1).toFixed(2)), end: Number(Math.min(timelineMax, end + 6).toFixed(2)) },
        ]);
      }
      return;
    }
    if (editSegments.length >= 12) return;
    const last = editSegments[editSegments.length - 1];
    const nextStart = Number(Math.min(timelineMax - 2, last.end + 1).toFixed(2));
    const nextEnd = Number(Math.min(timelineMax, nextStart + 5).toFixed(2));
    setEditSegments([...editSegments, { start: nextStart, end: nextEnd }]);
  }

  function updateSegment(idx: number, field: "start" | "end", value: number) {
    setEditSegments((prev) =>
      prev.map((seg, i) => (i === idx ? { ...seg, [field]: Math.max(0, value) } : seg)),
    );
  }

  function removeSegment(idx: number) {
    setEditSegments((prev) => {
      const next = prev.filter((_, i) => i !== idx);
      return next.length <= 1 ? [] : next;
    });
  }

  if (loading) return <div className="editor editor--center">Loading editor…</div>;
  if (err && !clip) {
    return (
      <div className="editor editor--center">
        <p>{err}</p>
        <Button onClick={() => navigate(-1)}>Go back</Button>
      </div>
    );
  }

  const effectiveBox = background || style === "pill";
  const selectedLayoutHint = LAYOUT_OPTIONS.find((o) => o.value === layoutMode)?.hint ?? "";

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
            size={Math.min(56, Math.max(22, title.length + 4))}
            aria-label="Clip title"
          />
          {clip?.version && clip.version > 1 && (
            <span className="editor__version">v{clip.version}</span>
          )}
        </div>
        <div className="row gap-2 row--wrap">
          <span className="editor__meta">
            {activeSegments
              ? `${activeSegments.length} segments · ${duration.toFixed(1)}s`
              : `${formatTime(start)} – ${formatTime(end)} · ${duration.toFixed(1)}s`}
          </span>
          <Button
            variant="ghost"
            size="sm"
            onClick={handleDownload}
            disabled={downloading || clip?.status !== "completed"}
            loading={downloading}
          >
            Download MP4
          </Button>
          <Button variant="secondary" size="sm" onClick={saveDraft} disabled={saving || invalid}>
            Save draft
          </Button>
          <Button variant="primary" size="sm" onClick={saveAndRender} disabled={saving || invalid || !!renderJobId} loading={saving || !!renderJobId}>
            {renderJobId
              ? `Rendering ${renderJob?.progress ?? 0}%…`
              : saving
                ? "Saving…"
                : "Save & re-render"}
          </Button>
        </div>
      </header>

      <div className="editor__body">
        <section className="editor__stage" aria-label="Clip preview">
          <div className={`editor__canvas editor__canvas--${aspect.replace(":", "-")}`}>
            {clip?.preview_url ? (
              <video
                ref={videoRef}
                key={clip.preview_url}
                src={clip.preview_url}
                poster={clip.thumbnail_url ?? undefined}
                controls
                playsInline
                onTimeUpdate={(e) => setPlayhead(e.currentTarget.currentTime)}
              />
            ) : (
              <div className="editor__canvas-empty">
                <span className="editor__canvas-icon" aria-hidden>▷</span>
                <span>{clip?.status === "completed" ? "Preview loads once storage is connected" : "Waiting for render…"}</span>
              </div>
            )}

            {showHookPreview && (
              <div className="editor__hook-preview" aria-label="Hook overlay preview">
                {hookText.trim()}
              </div>
            )}

            {livePreviewCaption && (
              <div
                className={`editor__caption-preview editor__caption-preview--${style === "one_word" && position === "bottom" ? "middle" : position}`}
                style={{
                  color: style === "one_word" ? highlightColor : textColor,
                  fontSize: `${Math.max(11, Math.round(fontSize * 0.27))}px`,
                  fontWeight: style === "clean" || style === "minimal" ? 500 : 800,
                  background: effectiveBox ? "rgba(0,0,0,0.72)" : "transparent",
                  padding: style === "pill" ? "6px 12px" : "4px 8px",
                  borderRadius: style === "pill" ? "999px" : "4px",
                  textShadow: effectiveBox ? "none" : "0 2px 4px rgba(0,0,0,0.92)",
                }}
              >
                {livePreviewCaption}
              </div>
            )}
          </div>

          <div className="editor__timeline">
            <div className="editor__track" aria-label="Clip timeline">
              {activeSegments ? (
                activeSegments.map((seg, i) => (
                  <div
                    key={i}
                    className="editor__range editor__range--multi"
                    title={`Segment ${i + 1}: ${formatTime(seg.start)} – ${formatTime(seg.end)}`}
                    style={{
                      left: `${(seg.start / timelineMax) * 100}%`,
                      width: `${Math.max(1, ((seg.end - seg.start) / timelineMax) * 100)}%`,
                    }}
                  />
                ))
              ) : (
                <div
                  className="editor__range"
                  style={{
                    left: `${(start / timelineMax) * 100}%`,
                    width: `${Math.min(100, (duration / timelineMax) * 100)}%`,
                  }}
                />
              )}
              <div
                className="editor__playhead"
                style={{
                  left: `${Math.min(100, (((clip?.start_seconds ?? start) + playhead) / timelineMax) * 100)}%`,
                }}
              />
            </div>

            {!activeSegments && (
              <div className="editor__scrub-row">
                <label className="editor__scrub-label">
                  <span>In</span>
                  <input
                    className="editor__range-input"
                    type="range"
                    min={0}
                    max={Math.max(1, Number((end - 1).toFixed(1)))}
                    step={0.1}
                    value={Math.min(start, Math.max(0, end - 1))}
                    onChange={(e) => setStart(Number(e.target.value))}
                  />
                </label>
                <label className="editor__scrub-label">
                  <span>Out</span>
                  <input
                    className="editor__range-input"
                    type="range"
                    min={Math.min(timelineMax, Number((start + 1).toFixed(1)))}
                    max={timelineMax}
                    step={0.1}
                    value={Math.max(end, start + 1)}
                    onChange={(e) => setEnd(Number(e.target.value))}
                  />
                </label>
              </div>
            )}

            <div className="editor__timeline-labels">
              <span>{formatTime(start)}</span>
              <span className="editor__timeline-duration">
                {duration.toFixed(1)}s selected {duration > 195 ? "(exceeds 195s max)" : ""}
              </span>
              <span>{formatTime(end)} / {formatTime(timelineMax)}</span>
            </div>
          </div>

          {renderJob && (
            <div className="editor__render-progress">
              <div className="editor__render-progress-bar" style={{ width: `${Math.max(5, renderJob.progress ?? 0)}%` }} />
              <span>{renderJob.stage}: {renderJob.message || `${renderJob.progress ?? 0}%`}</span>
            </div>
          )}

          {/* Interactive Word-Level Transcript Panel */}
          <div className="editor__transcript-card">
            <div className="editor__transcript-head">
              <h2 className="editor__panel-title">Transcript &amp; word-level trimming</h2>
              <div className="editor__mode-pills" role="group" aria-label="Click behavior">
                <button
                  type="button"
                  className={`editor__pill ${trimMode === "seek" ? "is-active" : ""}`}
                  onClick={() => setTrimMode("seek")}
                >
                  Seek
                </button>
                <button
                  type="button"
                  className={`editor__pill ${trimMode === "start" ? "is-active" : ""}`}
                  onClick={() => setTrimMode("start")}
                >
                  Click → Set Start
                </button>
                <button
                  type="button"
                  className={`editor__pill ${trimMode === "end" ? "is-active" : ""}`}
                  onClick={() => setTrimMode("end")}
                >
                  Click → Set End
                </button>
              </div>
            </div>
            {allSegments.length === 0 ? (
              <p className="hint">No transcript segments stored for this clip yet.</p>
            ) : (
              <ul className="editor__cues editor__cues--interactive">
                {allSegments.map((seg) => {
                  const inside = seg.end_seconds > start && seg.start_seconds < end;
                  const words = Array.isArray(seg.words) && seg.words.length > 0 ? seg.words : null;
                  return (
                    <li key={seg.idx} className={inside ? "is-inside" : "is-outside"}>
                      <button
                        type="button"
                        className="editor__cue-time-btn"
                        onClick={() => handleTranscriptClick(seg.start_seconds, seg.end_seconds)}
                        title={`At ${formatTime(seg.start_seconds)}`}
                      >
                        {formatTime(seg.start_seconds)}
                      </button>
                      <span className="editor__cue-text">
                        {words ? (
                          words.map((w, wi) => {
                            const wInside = w.end > start && w.start < end;
                            return (
                              <button
                                key={`${seg.idx}-${wi}`}
                                type="button"
                                className={`editor__word ${wInside ? "is-inside" : ""}`}
                                onClick={() => handleTranscriptClick(w.start, w.end)}
                                title={`${w.start.toFixed(2)}s – ${w.end.toFixed(2)}s`}
                              >
                                {w.word}
                              </button>
                            );
                          })
                        ) : (
                          <button
                            type="button"
                            className="editor__seg-btn"
                            onClick={() => handleTranscriptClick(seg.start_seconds, seg.end_seconds)}
                          >
                            {seg.text}
                          </button>
                        )}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </section>

        <aside className="editor__panel" aria-label="Clip settings">
          <div className="editor__panel-section">
            <h2 className="editor__panel-title">Trim &amp; jump cuts</h2>
            <div className="editor__grid-2">
              <Field label="Start (s)" htmlFor="ed-start" error={start < 0 ? "Cannot be negative" : null}>
                <input
                  id="ed-start"
                  className="input editor__input"
                  type="number"
                  min={0}
                  step={0.1}
                  value={start}
                  disabled={!!activeSegments}
                  onChange={(e) => setStart(Number(e.target.value))}
                />
              </Field>
              <Field label="End (s)" htmlFor="ed-end" error={end <= start ? "Must be after start" : null}>
                <input
                  id="ed-end"
                  className="input editor__input"
                  type="number"
                  min={0}
                  step={0.1}
                  value={end}
                  disabled={!!activeSegments}
                  onChange={(e) => setEnd(Number(e.target.value))}
                />
              </Field>
            </div>

            <div className="editor__segments">
              <div className="row row--between">
                <span className="label">Multi-segment cuts ({editSegments.length || 1})</span>
                <div className="row gap-1">
                  {editSegments.length > 0 && (
                    <button type="button" className="editor__link-btn" onClick={() => setEditSegments([])}>
                      Reset
                    </button>
                  )}
                  <button
                    type="button"
                    className="editor__link-btn"
                    onClick={addMultiSegment}
                    disabled={editSegments.length >= 12}
                  >
                    + Add cut
                  </button>
                </div>
              </div>
              {editSegments.length > 0 && (
                <div className="editor__segment-list">
                  {editSegments.map((seg, i) => (
                    <div key={i} className="editor__segment-row">
                      <span className="editor__seg-badge">#{i + 1}</span>
                      <input
                        className="input editor__seg-input"
                        type="number"
                        min={0}
                        step={0.1}
                        aria-label={`Segment ${i + 1} start`}
                        value={seg.start}
                        onChange={(e) => updateSegment(i, "start", Number(e.target.value))}
                      />
                      <span className="hint">–</span>
                      <input
                        className="input editor__seg-input"
                        type="number"
                        min={0.5}
                        step={0.1}
                        aria-label={`Segment ${i + 1} end`}
                        value={seg.end}
                        onChange={(e) => updateSegment(i, "end", Number(e.target.value))}
                      />
                      <button
                        type="button"
                        className="editor__seg-del"
                        aria-label={`Remove segment ${i + 1}`}
                        onClick={() => removeSegment(i)}
                      >
                        ×
                      </button>
                    </div>
                  ))}
                  <p className="hint">FFmpeg trims &amp; concatenates these segments in order with synced captions.</p>
                </div>
              )}
            </div>
          </div>

          <div className="editor__panel-section">
            <h2 className="editor__panel-title">Format &amp; layout</h2>
            <Field label="Aspect ratio" htmlFor="ed-aspect">
              <select id="ed-aspect" className="select editor__input" value={aspect} onChange={(e) => setAspect(e.target.value)}>
                <option value="9:16">Vertical 9:16 (Shorts / Reels)</option>
                <option value="1:1">Square 1:1</option>
                <option value="16:9">Landscape 16:9</option>
              </select>
            </Field>
            <Field label="Layout mode" htmlFor="ed-layout" hint={selectedLayoutHint}>
              <select
                id="ed-layout"
                className="select editor__input"
                value={layoutMode}
                onChange={(e) => setLayoutMode(e.target.value as LayoutMode)}
              >
                {LAYOUT_OPTIONS.map((opt) => (
                  <option
                    key={opt.value}
                    value={opt.value}
                    disabled={opt.value === "split" && aspect !== "9:16"}
                  >
                    {opt.label}
                  </option>
                ))}
              </select>
            </Field>
            {layoutMode === "crop" && (
              <>
                <label className="editor__check">
                  <input
                    type="checkbox"
                    checked={autoReframe}
                    onChange={(e) => setAutoReframe(e.target.checked)}
                  />
                  <span>Auto-track speaker face (when enabled on worker)</span>
                </label>
                <Field label="Horizontal crop bias" htmlFor="ed-crop" hint="Left — Centre — Right">
                  <input
                    id="ed-crop"
                    className="editor__range-input"
                    type="range"
                    min={0}
                    max={1}
                    step={0.05}
                    value={cropBias}
                    onChange={(e) => setCropBias(Number(e.target.value))}
                    aria-valuetext={`${Math.round(cropBias * 100)}% from the left`}
                  />
                </Field>
              </>
            )}
          </div>

          <div className="editor__panel-section">
            <h2 className="editor__panel-title">Hook text overlay</h2>
            <Field
              label="Opening hook banner (top safe area)"
              htmlFor="ed-hook"
              hint="Burned into the top of the video for the first few seconds. Leave empty to disable."
            >
              <input
                id="ed-hook"
                className="input editor__input"
                type="text"
                maxLength={120}
                placeholder="e.g. The #1 mistake costing founders deals"
                value={hookText}
                onChange={(e) => setHookText(e.target.value)}
              />
            </Field>
            {hookText.trim().length > 0 && (
              <Field label={`Show hook for ${hookDuration.toFixed(1)}s`} htmlFor="ed-hook-dur">
                <input
                  id="ed-hook-dur"
                  className="editor__range-input"
                  type="range"
                  min={1}
                  max={10}
                  step={0.5}
                  value={hookDuration}
                  onChange={(e) => setHookDuration(Number(e.target.value))}
                />
              </Field>
            )}
          </div>

          <div className="editor__panel-section">
            <h2 className="editor__panel-title">Caption styling</h2>
            <Field label="Preset" htmlFor="ed-style">
              <select id="ed-style" className="select editor__input" value={style} onChange={(e) => setStyle(e.target.value)}>
                {CAPTION_PRESET_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>{opt.label}</option>
                ))}
              </select>
            </Field>
            <div className="editor__grid-2">
              <Field label="Font" htmlFor="ed-font">
                <select id="ed-font" className="select editor__input" value={font} onChange={(e) => setFont(e.target.value)}>
                  <option value="Inter">Inter</option>
                  <option value="DejaVu Sans">DejaVu Sans</option>
                  <option value="Roboto">Roboto</option>
                  <option value="Montserrat">Montserrat</option>
                </select>
              </Field>
              <Field label="Size (px)" htmlFor="ed-size">
                <input
                  id="ed-size"
                  className="input editor__input"
                  type="number"
                  min={28}
                  max={120}
                  value={fontSize}
                  onChange={(e) => setFontSize(Number(e.target.value))}
                />
              </Field>
              <Field label="Text colour" htmlFor="ed-color">
                <input
                  id="ed-color"
                  className="input editor__input"
                  type="color"
                  value={textColor}
                  onChange={(e) => setTextColor(e.target.value.toUpperCase())}
                />
              </Field>
              <Field label="Active / highlight" htmlFor="ed-highlight">
                <input
                  id="ed-highlight"
                  className="input editor__input"
                  type="color"
                  value={highlightColor}
                  onChange={(e) => setHighlightColor(e.target.value.toUpperCase())}
                />
              </Field>
            </div>
            <Field label="Vertical position" htmlFor="ed-position">
              <select
                id="ed-position"
                className="select editor__input"
                value={position}
                onChange={(e) => setPosition(e.target.value as typeof position)}
              >
                <option value="bottom">Bottom</option>
                <option value="middle">Middle (recommended for split)</option>
                <option value="top">Top</option>
              </select>
            </Field>
            <label className="editor__check">
              <input type="checkbox" checked={background} onChange={(e) => setBackground(e.target.checked)} />
              <span>Solid caption background box</span>
            </label>
            <Field
              label="Caption text override"
              htmlFor="ed-caption-text"
              hint="Edit to change burned-in captions on re-render. Unchanged text uses synced transcript timings."
            >
              <textarea
                id="ed-caption-text"
                className="input editor__textarea"
                rows={4}
                maxLength={5000}
                value={captionText}
                onChange={(e) => setCaptionText(e.target.value)}
              />
            </Field>
          </div>

          {err && <InlineError>{err}</InlineError>}
          {renderError && <InlineError>{renderError}</InlineError>}
          {saved && <InlineNote>{saved}</InlineNote>}
        </aside>
      </div>
    </div>
  );
}
