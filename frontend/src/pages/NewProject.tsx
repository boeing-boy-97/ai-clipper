import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { api, DEMO } from "../services/api";
import { DEFAULTS, type ClipSettings } from "../types";
import { Button, Card, ErrorNote, Field, input } from "../components/ui";

const YT = /(?:youtube\.com\/(?:watch\?v=|shorts\/|embed\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/;

type Meta = { video_id: string; title: string; channel: string; thumbnail: string; duration_seconds: number | null; embed_url: string };

export default function NewProject() {
  const nav = useNavigate();
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [meta, setMeta] = useState<Meta | null>(null);
  const [checking, setChecking] = useState(false);
  const [rights, setRights] = useState(false);
  const [settings, setSettings] = useState<ClipSettings>(DEFAULTS);
  const [advanced, setAdvanced] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const valid = YT.test(url.trim());

  async function preview() {
    setChecking(true); setErr(null);
    try {
      if (DEMO) {
        const id = url.trim().match(YT)![1];
        setMeta({
          video_id: id, title: "YouTube video (demo preview)", channel: "Your channel",
          thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, duration_seconds: 3600,
          embed_url: `https://www.youtube-nocookie.com/embed/${id}`,
        });
      } else {
        setMeta(await api.validateYoutube(url.trim()));
      }
      if (!name) setName(url.trim().match(YT) ? "Untitled project" : "");
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not read that link");
    } finally { setChecking(false); }
  }

  async function start() {
    setBusy(true); setErr(null);
    try {
      const project = await api.createProject({ name: name || "Untitled project", youtube_url: url.trim(), settings });
      if (!meta) throw new Error("Preview the link first so we can confirm the video");
      if (!rights) throw new Error("Please confirm you have the rights to process this video");
      const res = await api.startFromYoutube(project.id, url.trim(), settings);
      nav(`/projects/${project.id}${res.job_id ? `?job=${res.job_id}` : ""}`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not start processing");
    } finally { setBusy(false); }
  }

  return (
    <div style={{ maxWidth: 760 }}>
      <h1 style={{ margin: 0, fontSize: 30, letterSpacing: "-0.03em" }}>New project</h1>
      <p style={{ color: "var(--muted)", margin: "6px 0 22px" }}>
        Paste a YouTube link. We import it, transcribe it, find the best moments and render vertical clips with captions.
      </p>

      <Card style={{ display: "grid", gap: 16 }}>
        <Field label="YouTube URL">
          <input style={input} value={url} onChange={(e) => { setUrl(e.target.value); setMeta(null); }} placeholder="https://www.youtube.com/watch?v=…" />
        </Field>
        <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          <Button kind="ghost" onClick={preview} disabled={!valid || checking}>{checking ? "Reading…" : "Preview video"}</Button>
          {url && !valid && <span style={{ color: "#ff9b9b", fontSize: 13 }}>That is not a YouTube video link.</span>}
        </div>

        {meta && (
          <div style={{ display: "grid", gap: 14, borderTop: "1px solid var(--border)", paddingTop: 16 }}>
            <div style={{ display: "flex", gap: 14, flexWrap: "wrap" }}>
              <img src={meta.thumbnail} alt="" style={{ width: 200, borderRadius: 10, aspectRatio: "16/9", objectFit: "cover" }} />
              <div style={{ flex: 1, minWidth: 220 }}>
                <strong style={{ display: "block", marginBottom: 4 }}>{meta.title}</strong>
                <div style={{ color: "var(--muted)", fontSize: 13 }}>{meta.channel}</div>
                <div style={{ color: "var(--muted)", fontSize: 13, marginTop: 4 }}>
                  {meta.duration_seconds ? `${Math.round(meta.duration_seconds / 60)} min` : "duration unknown"}
                </div>
              </div>
            </div>
            <iframe
              title="preview"
              src={meta.embed_url}
              style={{ width: "100%", aspectRatio: "16/9", border: 0, borderRadius: 10 }}
              allow="encrypted-media; picture-in-picture"
            />
            <label style={{ display: "flex", gap: 10, alignItems: "flex-start", fontSize: 13, color: "var(--muted)" }}>
              <input type="checkbox" checked={rights} onChange={(e) => setRights(e.target.checked)} style={{ marginTop: 3 }} />
              I own this video or have written permission to download and re-cut it. ClipForge records this confirmation with the job.
            </label>
          </div>
        )}
      </Card>

      <Card style={{ marginTop: 16, display: "grid", gap: 16 }}>
        <Field label="Project name"><input style={input} value={name} onChange={(e) => setName(e.target.value)} placeholder="Podcast ep. 42" /></Field>

        <div style={{ display: "grid", gap: 14, gridTemplateColumns: "repeat(auto-fit,minmax(150px,1fr))" }}>
          <Field label="Clips">
            <input style={input} type="number" min={1} max={10} value={settings.clip_count}
              onChange={(e) => setSettings({ ...settings, clip_count: Number(e.target.value) })} />
          </Field>
          <Field label="Clip length">
            <select style={input} value={`${settings.min_duration}-${settings.max_duration}`}
              onChange={(e) => {
                const [a, b] = e.target.value.split("-").map(Number);
                setSettings({ ...settings, min_duration: a, max_duration: b });
              }}>
              <option value="15-30">Short · 15–30s</option>
              <option value="30-60">Medium · 30–60s</option>
              <option value="60-90">Long · 60–90s</option>
            </select>
          </Field>
          <Field label="Format">
            <select style={input} value={settings.aspect_ratio}
              onChange={(e) => setSettings({ ...settings, aspect_ratio: e.target.value as ClipSettings["aspect_ratio"] })}>
              <option value="9:16">Vertical 9:16</option>
              <option value="1:1">Square 1:1</option>
              <option value="16:9">Landscape 16:9</option>
            </select>
          </Field>
        </div>

        <div style={{ display: "grid", gap: 14, gridTemplateColumns: "repeat(auto-fit,minmax(150px,1fr))" }}>
          <Field label="Captions">
            <select style={input} value={settings.captions ? "on" : "off"}
              onChange={(e) => setSettings({ ...settings, captions: e.target.value === "on" })}>
              <option value="on">Burned-in subtitles</option>
              <option value="off">No captions</option>
            </select>
          </Field>
          <Field label="Caption style">
            <select style={input} value={settings.caption_style}
              onChange={(e) => setSettings({ ...settings, caption_style: e.target.value as ClipSettings["caption_style"] })}>
              <option value="bold_keyword">Bold keyword pop</option>
              <option value="clean">Clean white</option>
              <option value="minimal">Minimal</option>
              <option value="large_social">Large social</option>
            </select>
          </Field>
          <Field label="Language">
            <select style={input} value={settings.language} onChange={(e) => setSettings({ ...settings, language: e.target.value })}>
              <option value="auto">Auto-detect</option>
              <option value="en">English</option>
              <option value="hi">Hindi</option>
              <option value="es">Spanish</option>
              <option value="pt">Portuguese</option>
            </select>
          </Field>
        </div>

        <button onClick={() => setAdvanced((v) => !v)} style={{ background: "none", border: 0, color: "var(--accent-2)", cursor: "pointer", fontSize: 13, textAlign: "left", padding: 0 }}>
          {advanced ? "− Hide advanced" : "+ Advanced settings"}
        </button>
        {advanced && (
          <div style={{ display: "grid", gap: 14, gridTemplateColumns: "repeat(auto-fit,minmax(170px,1fr))" }}>
            <Field label="Content type">
              <select style={input} value={settings.content_type}
                onChange={(e) => setSettings({ ...settings, content_type: e.target.value as ClipSettings["content_type"] })}>
                <option value="podcast">Podcast</option>
                <option value="interview">Interview</option>
                <option value="tutorial">Tutorial</option>
                <option value="education">Education</option>
                <option value="commentary">Commentary</option>
              </select>
            </Field>
            <Field label="Keywords" hint="Comma separated, optional">
              <input style={input} value={(settings.keywords ?? []).join(", ")}
                onChange={(e) => setSettings({ ...settings, keywords: e.target.value.split(",").map((s) => s.trim()).filter(Boolean) })} />
            </Field>
          </div>
        )}

        <ErrorNote>{err}</ErrorNote>
        <Button onClick={start} disabled={busy || !meta || !rights}>{busy ? "Starting pipeline…" : "Generate clips"}</Button>
        <p style={{ margin: 0, color: "var(--muted)", fontSize: 12 }}>
          Processing runs in the background. You can close this tab — clips appear in your dashboard when they are ready.
        </p>
      </Card>
    </div>
  );
}
