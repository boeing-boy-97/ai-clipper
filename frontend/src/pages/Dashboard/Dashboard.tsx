import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api } from "../../services/api";
import type { Project } from "../../types";
import { Card } from "../../components/layout/Card";
import { Button } from "../../components/forms/Button";
import { StatusBadge } from "../../components/feedback/StatusBadge";
import { EmptyState, ErrorState, Skeleton } from "../../components/feedback/States";
import { DataTable, type Column } from "../../components/tables/DataTable";
import { Tabs } from "../../components/navigation/Tabs";
import "./Dashboard.css";

type View = "grid" | "table";

export default function Dashboard() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [view, setView] = useState<View>("grid");
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<string>("all");
  const navigate = useNavigate();

  async function load() {
    setLoading(true);
    try { setProjects(await api.listProjects()); setErr(null); }
    catch (e) { setErr(e instanceof Error ? e.message : "Could not load projects"); }
    finally { setLoading(false); }
  }
  useEffect(() => { load(); }, []);

  const filtered = projects.filter((p) => {
    const matchesQuery = query.trim() === "" ||
      `${p.name} ${p.youtube_title ?? ""} ${p.youtube_channel ?? ""}`.toLowerCase().includes(query.toLowerCase());
    const matchesStatus = status === "all" || p.status === status;
    return matchesQuery && matchesStatus;
  });

  const columns: Column<Project>[] = [
    {
      key: "name", header: "Project", render: (p) => (
        <div className="row gap-2">
          {p.youtube_thumbnail
            ? <img className="dashboard__row-thumb" src={p.youtube_thumbnail} alt="" loading="lazy" />
            : <span className="dashboard__row-thumb dashboard__row-thumb--empty" aria-hidden>▷</span>}
          <div className="grow">
            <div className="truncate" style={{ color: "var(--text)", fontWeight: 560 }}>
              {p.name}
              {p.status === "processing" && <span className="dashboard__live" aria-label="processing"> •</span>}
            </div>
            <div className="text-xs text-muted truncate">{p.youtube_title ?? p.youtube_channel ?? "Local upload"}</div>
          </div>
        </div>
      ),
    },
    { key: "status", header: "Status", width: "130px", render: (p) => <StatusBadge status={p.status} /> },
    {
      key: "clips", header: "Format", width: "120px",
      render: (p) => <span className="text-sm">{p.settings?.aspect_ratio ?? "9:16"}</span>,
    },
    {
      key: "created", header: "Created", width: "140px",
      render: (p) => <span className="text-sm text-secondary">{new Date(p.created_at).toLocaleDateString()}</span>,
    },
    {
      key: "open", header: "", width: "80px", align: "right",
      render: (p) => <Link to={`/projects/${p.id}`} onClick={(e) => e.stopPropagation()}>Open</Link>,
    },
  ];

  return (
    <div>
      <div className="page-head">
        <div>
          <h1 className="page-title">Projects</h1>
          <p className="page-subtitle">Every long video you have turned into short-form clips.</p>
        </div>
        <div className="page-head__actions">
          <Button onClick={load} disabled={loading}>Refresh</Button>
          <Button variant="primary" onClick={() => navigate("/new")}>Create automation</Button>
        </div>
      </div>

      <Card>
        <div className="dashboard__toolbar">
          <input
            className="input dashboard__search"
            placeholder="Search by title, channel or project name"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Search projects"
          />
          <div className="row gap-2 row--wrap">
            <select className="select dashboard__filter" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Filter by status">
              <option value="all">All statuses</option>
              <option value="draft">Draft</option>
              <option value="processing">Processing</option>
              <option value="completed">Completed</option>
              <option value="failed">Failed</option>
            </select>
            <Tabs
              ariaLabel="View mode"
              value={view}
              onChange={setView}
              tabs={[{ id: "grid", label: "Cards" }, { id: "table", label: "Table" }]}
            />
          </div>
        </div>
      </Card>

      <div className="mt-4">
        {loading ? (
          <Card><Skeleton rows={5} /></Card>
        ) : err ? (
          <ErrorState message={err} action={<Button onClick={load}>Try again</Button>} />
        ) : filtered.length === 0 ? (
          <EmptyState
            icon="▷"
            title={projects.length ? "No projects match your filters" : "No projects yet"}
            description={projects.length
              ? "Try clearing the search or choosing a different status."
              : "Paste a video link, choose your clip settings, and the pipeline will do the rest."}
            action={projects.length
              ? <Button onClick={() => { setQuery(""); setStatus("all"); }}>Clear filters</Button>
              : <Button variant="primary" onClick={() => navigate("/new")}>Create your first automation</Button>}
          />
        ) : view === "grid" ? (
          <div className="grid grid--cards">
            {filtered.map((p) => (
              <article key={p.id} className="project-card" onClick={() => navigate(`/projects/${p.id}`)}>
                <div className="project-card__media">
                  {p.youtube_thumbnail
                    ? <img src={p.youtube_thumbnail} alt="" loading="lazy" />
                    : <span className="project-card__media-empty" aria-hidden>▷</span>}
                </div>
                <div className="project-card__body">
                  <h3 className="project-card__title clamp-2">{p.name}</h3>
                  <p className="project-card__meta truncate">{p.youtube_channel ?? "Local upload"}</p>
                  <div className="project-card__foot">
                    <StatusBadge status={p.status} />
                    <span className="text-xs text-muted">{new Date(p.created_at).toLocaleDateString()}</span>
                  </div>
                </div>
              </article>
            ))}
          </div>
        ) : (
          <Card padded={false}>
            <DataTable columns={columns} rows={filtered} onRowClick={(p) => navigate(`/projects/${p.id}`)} />
          </Card>
        )}
      </div>
    </div>
  );
}
