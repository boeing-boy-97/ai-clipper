import { useState } from "react";
import { api } from "../services/api";
import type { Clip } from "../types";
import { Button, Card, Pill } from "./ui";
import { PublishDialog } from "./PublishDialog";

export function ClipCard({ clip, onChanged }: { clip: Clip; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [title, setTitle] = useState(clip.title);
  const [start, setStart] = useState(clip.start_seconds);
  const [end, setEnd] = useState(clip.end_seconds);

  async function download() {
    setBusy(true);
    try {
      const { url, filename } = await api.downloadClip(clip.id);
      const a = document.createElement("a");
      a.href = url; a.download = filename ?? "clip.mp4"; a.rel = "noopener";
      document.body.appendChild(a); a.click(); a.remove();
    } finally { setBusy(false); }
  }

  async function save() {
    setBusy(true);
    try {
      await api.updateClip(clip.id, { title, start_seconds: start, end_seconds: end });
      try { await api.renderClip(clip.id, { title, start_seconds: start, end_seconds: end }); } catch { /* demo mode */ }
      setEditing(false); onChanged();
    } finally { setBusy(false); }
  }

  async function remove() {
    if (!confirm("Delete this clip?")) return;
    setBusy(true);
    try { await api.deleteClip(clip.id); onChanged(); } finally { setBusy(false); }
  }

  return (
    <Card style={{ display: "grid", gap: 12 }}>
      <div style={{ borderRadius: 12, overflow: "hidden", background: "#0b0d12", aspectRatio: clip.aspect_ratio === "16:9" ? "16/9" : clip.aspect_ratio === "1:1" ? "1/1" : "9/16", maxHeight: 420, display: "grid", placeItems: "center" }}>
        {clip.preview_url ? (
          <video src={clip.preview_url} poster={clip.thumbnail_url ?? undefined} controls playsInline style={{ width: "100%", height: "100%", objectFit: "cover" }} />
        ) : clip.thumbnail_url ? (
          <img src={clip.thumbnail_url} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
        ) : (
          <div style={{ textAlign: "center", color: "var(--muted)", fontSize: 12.5, padding: 18 }}>
            <div style={{ fontSize: 26, marginBottom: 6 }}>🎬</div>
            {clip.status === "completed" ? "Preview available once storage is connected" : "Rendering…"}
          </div>
        )}
      </div>

      {editing ? (
        <div style={{ display: "grid", gap: 10 }}>
          <input value={title} onChange={(e) => setTitle(e.target.value)} style={inp} />
          <div style={{ display: "flex", gap: 8 }}>
            <input type="number" step="0.1" value={start} onChange={(e) => setStart(Number(e.target.value))} style={inp} />
            <input type="number" step="0.1" value={end} onChange={(e) => setEnd(Number(e.target.value))} style={inp} />
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <Button onClick={save} disabled={busy} style={{ flex: 1 }}>Save & re-render</Button>
            <Button kind="ghost" onClick={() => setEditing(false)}>Cancel</Button>
          </div>
        </div>
      ) : (
        <>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 10, alignItems: "flex-start" }}>
            <h3 style={{ margin: 0, fontSize: 15, lineHeight: 1.35 }}>{clip.title}</h3>
            {typeof clip.score === "number" && <Pill tone="ok">{clip.score.toFixed(1)}</Pill>}
          </div>
          <div style={{ color: "var(--muted)", fontSize: 12.5 }}>
            {fmt(clip.start_seconds)} → {fmt(clip.end_seconds)} · {Math.round(clip.duration_seconds)}s · {clip.aspect_ratio} · {clip.caption_style.replace("_", " ")}
          </div>
          {clip.caption_text && (
            <p style={{ margin: 0, color: "var(--muted)", fontSize: 12.5, lineHeight: 1.55, display: "-webkit-box", WebkitLineClamp: 3, WebkitBoxOrient: "vertical", overflow: "hidden" }}>
              {clip.caption_text}
            </p>
          )}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <Button onClick={download} disabled={busy || clip.status !== "completed"} style={{ flex: 1 }}>Download</Button>
            <Button kind="ghost" onClick={() => setPublishing(true)} disabled={clip.status !== "completed"}>Publish</Button>
            <Button kind="ghost" onClick={() => setEditing(true)}>Edit</Button>
            <Button kind="danger" onClick={remove} disabled={busy}>Delete</Button>
          </div>
        </>
      )}

      {publishing && <PublishDialog clip={clip} onClose={() => setPublishing(false)} onCreated={onChanged} />}
    </Card>
  );
}

const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const inp: React.CSSProperties = {
  background: "#0d0f14", border: "1px solid var(--border)", borderRadius: 9,
  padding: "9px 11px", color: "var(--text)", fontSize: 13, width: "100%",
};
