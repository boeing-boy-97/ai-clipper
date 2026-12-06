import "./ClipThumbnail.css";

const RATIO: Record<string, string> = { "9:16": "9 / 16", "1:1": "1 / 1", "16:9": "16 / 9" };

export function ClipThumbnail({
  previewUrl, thumbnailUrl, aspectRatio = "9:16", status, caption,
}: {
  previewUrl?: string | null; thumbnailUrl?: string | null;
  aspectRatio?: string; status?: string; caption?: string;
}) {
  const pending = status && status !== "completed";
  return (
    <div className={`clip-thumb ${!previewUrl && !thumbnailUrl ? "clip-thumb--empty" : ""}`}
      style={{ aspectRatio: RATIO[aspectRatio] ?? "9 / 16" }}>
      {previewUrl ? (
        <video src={previewUrl} poster={thumbnailUrl ?? undefined} controls preload="metadata" playsInline />
      ) : thumbnailUrl ? (
        <img src={thumbnailUrl} alt="" loading="lazy" />
      ) : (
        <div className="clip-thumb__placeholder">
          <span className="clip-thumb__icon" aria-hidden>▷</span>
          <span>{pending ? "Rendering…" : "No preview"}</span>
        </div>
      )}
      {pending && <span className="clip-thumb__overlay">{status?.replace(/_/g, " ")}</span>}
      {caption && <span className="clip-thumb__ratio">{caption}</span>}
    </div>
  );
}

export function formatTime(seconds: number | null | undefined): string {
  const s = Math.max(0, Math.floor(seconds ?? 0));
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, "0")}`;
}
