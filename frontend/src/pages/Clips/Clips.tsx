import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, DEMO } from "../../services/api";
import type { Clip, Project } from "../../types";
import { Card } from "../../components/layout/Card";
import { Button } from "../../components/forms/Button";
import { StatusBadge } from "../../components/feedback/StatusBadge";
import { EmptyState, ErrorState, LoadingBlock } from "../../components/feedback/States";
import { DataTable, type Column } from "../../components/tables/DataTable";
import { ClipThumbnail, formatTime } from "../../components/video/ClipThumbnail";
import { PublishDialog } from "../../components/PublishDialog";
import "./Clips.css";

type Row = Clip & { projectName: string };

export default function Clips() {
  const [params] = useSearchParams();
  /** Deep link from a "clips ready" notification: /clips?project=<id>. */
  const projectFilter = params.get("project");
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("");
  const [sort, setSort] = useState<"score" | "recent">("recent");
  const [view, setView] = useState<"grid" | "table">("grid");
  const [publishClip, setPublishClip] = useState<Clip | null>(null);

  async function load() {
    setLoading(true);
    try {
      const allProjects: Project[] = await api.listProjects();
      const projects = projectFilter ? allProjects.filter((p) => p.id === projectFilter) : allProjects;
      const all = await Promise.all(projects.map(async (p) => {
        const clips = await api.listClips(p.id).catch(() => [] as Clip[]);
        return clips.map((c) => ({ ...c, projectName: p.name }));
      }));
      setRows(all.flat());
      setErr(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not load clips");
    } finally { setLoading(false); }
  }
  // Re-run when the deep link target changes so navigating between projects works.
  useEffect(() => { load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [projectFilter]);

  const filtered = useMemo(() => {
    const term = q.trim().toLowerCase();
    let list = rows.filter((c) =>
      (!status || c.status === status) &&
      (!term || c.title.toLowerCase().includes(term) || c.projectName.toLowerCase().includes(term)),
    );
    list = [...list].sort((a, b) =>
      sort === "score" ? (b.score ?? 0) - (a.score ?? 0) : b.id.localeCompare(a.id),
    );
    return list;
  }, [rows, q, status, sort]);

  async function download(clip: Clip) {
    const { url, filename } = await api.downloadClip(clip.id);
    const a = document.createElement("a");
    a.href = url; a.download = filename ?? "clip.mp4";
    document.body.appendChild(a); a.click(); a.remove();
  }

  const columns: Column<Row>[] = [
    {
      key: "clip", header: "Clip", width: "40%",
      render: (c) => (
        <div className="clips-cell">
          <div className="clips-cell__thumb">
            {c.thumbnail_url
              ? <img src={c.thumbnail_url} alt="" loading="lazy" />
              : <span className="clips-cell__ph" aria-hidden>▷</span>}
          </div>
          <div>
            <div className="clips-cell__title clamp-2">{c.title}</div>
            <div className="text-xs text-muted">{c.projectName}</div>
          </div>
        </div>
      ),
    },
    { key: "project", header: "Source", width: "16%", render: (c) => <span className="text-sm text-secondary">{c.projectName}</span> },
    {
      key: "length", header: "Length", width: "10%",
      render: (c) => <span className="mono text-sm">{formatTime(c.start_seconds)}–{formatTime(c.end_seconds)}</span>,
    },
    {
      key: "score", header: "Score", width: "8%", align: "right",
      render: (c) => typeof c.score === "number" ? <span className="score-chip">{c.score.toFixed(1)}</span> : <span className="text-muted">—</span>,
    },
    { key: "status", header: "Status", width: "14%", render: (c) => <StatusBadge status={c.status} /> },
    {
      key: "actions", header: "", width: "16%", align: "right",
      render: (c) => (
        <div className="row gap-2" style={{ justifyContent: "flex-end" }}>
          <Link className="btn btn--ghost btn--sm" to={`/editor/${c.id}`}>Edit</Link>
          <Button size="sm" variant="primary" disabled={c.status !== "completed"} onClick={() => setPublishClip(c)}>Publish</Button>
        </div>
      ),
    },
  ];

  return (
    <div>
      <div className="page-head">
        <div>
          <h1 className="page-title">Clips</h1>
          <p className="page-subtitle">Every clip across your projects, ready to review, refine and publish.</p>
        </div>
        <div className="page-head__actions">
          <Link className="btn btn--primary btn--md" to="/new">New automation</Link>
        </div>
      </div>

      <Card padded={false} className="clips-toolbar-card">
        <div className="clips-toolbar">
          <input
            className="input clips-toolbar__search"
            placeholder="Search clips or projects…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            aria-label="Search clips"
          />
          <select className="select" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Filter by status">
            <option value="">All statuses</option>
            <option value="completed">Ready</option>
            <option value="rendering">Rendering</option>
            <option value="pending">Pending</option>
            <option value="failed">Failed</option>
          </select>
          <select className="select" value={sort} onChange={(e) => setSort(e.target.value as "score" | "recent")} aria-label="Sort clips">
            <option value="recent">Newest first</option>
            <option value="score">Highest score</option>
          </select>
          <div className="segmented" role="group" aria-label="View">
            <button className={`segmented__btn ${view === "grid" ? "segmented__btn--active" : ""}`} onClick={() => setView("grid")}>Grid</button>
            <button className={`segmented__btn ${view === "table" ? "segmented__btn--active" : ""}`} onClick={() => setView("table")}>Table</button>
          </div>
        </div>
      </Card>

      {loading ? <Card><LoadingBlock label="Loading clips…" /></Card>
        : err ? <ErrorState message={err} action={<Button onClick={load}>Try again</Button>} />
        : filtered.length === 0 ? (
          <EmptyState
            icon="▷"
            title={rows.length ? "No clips match these filters" : "No clips yet"}
            description={rows.length ? "Try clearing the search or status filter." : "Run an automation to generate your first clips."}
            action={rows.length
              ? <Button onClick={() => { setQ(""); setStatus(""); }}>Clear filters</Button>
              : <Link className="btn btn--primary btn--md" to="/new">Create automation</Link>}
          />
        ) : view === "grid" ? (
          <div className="grid clips-grid">
            {filtered.map((c) => (
              <article key={c.id} className="clips-card">
                <ClipThumbnail previewUrl={c.preview_url} thumbnailUrl={c.thumbnail_url} aspectRatio={c.aspect_ratio} status={c.status} />
                <div className="clips-card__body">
                  <div className="row row--between gap-2">
                    <h3 className="clips-card__title clamp-2">{c.title}</h3>
                    {typeof c.score === "number" && <span className="score-chip">{c.score.toFixed(1)}</span>}
                  </div>
                  <p className="text-xs text-muted">
                    {c.projectName} · {Math.round(c.duration_seconds)}s · {c.aspect_ratio}
                  </p>
                  <div className="row gap-2 row--wrap mt-2">
                    <Link className="btn btn--secondary btn--sm" to={`/editor/${c.id}`}>Edit</Link>
                    <Button size="sm" variant="ghost" onClick={() => download(c)} disabled={c.status !== "completed"}>Download</Button>
                    <Button size="sm" variant="primary" onClick={() => setPublishClip(c)} disabled={c.status !== "completed"}>Publish</Button>
                  </div>
                </div>
              </article>
            ))}
          </div>
        ) : (
          <Card padded={false}>
            <DataTable columns={columns} rows={filtered} emptyMessage="No clips to show." />
          </Card>
        )}

      {!DEMO && (
        <p className="hint mt-4">
          Showing {filtered.length} of {rows.length} clip{rows.length === 1 ? "" : "s"}.
        </p>
      )}

      {publishClip && <PublishDialog clip={publishClip} onClose={() => setPublishClip(null)} onCreated={load} />}
    </div>
  );
}
