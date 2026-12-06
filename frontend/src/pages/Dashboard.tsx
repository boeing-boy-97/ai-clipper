import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api } from "../services/api";
import type { Project } from "../types";
import { Button, Card, Pill } from "../components/ui";

export default function Dashboard() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const nav = useNavigate();

  useEffect(() => {
    api.listProjects()
      .then(setProjects)
      .catch((e) => setErr(e.message))
      .finally(() => setLoading(false));
  }, []);

  return (
    <div>
      <header style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-end", gap: 16, flexWrap: "wrap" }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 30, letterSpacing: "-0.03em" }}>Projects</h1>
          <p style={{ color: "var(--muted)", margin: "6px 0 0" }}>Every long video you have turned into shorts.</p>
        </div>
        <Button onClick={() => nav("/new")}>+ New project</Button>
      </header>

      {err && <p style={{ color: "#ff9b9b" }}>{err}</p>}

      {loading ? (
        <p style={{ color: "var(--muted)", animation: "pulse 1.4s infinite" }}>Loading projects…</p>
      ) : projects.length === 0 ? (
        <Card style={{ marginTop: 24, textAlign: "center", padding: 54 }}>
          <div style={{ fontSize: 34, marginBottom: 8 }}>✂️</div>
          <h3 style={{ margin: "0 0 6px" }}>No projects yet</h3>
          <p style={{ color: "var(--muted)", margin: "0 0 20px" }}>Paste a YouTube link and let the pipeline do the rest.</p>
          <Button onClick={() => nav("/new")}>Create your first project</Button>
        </Card>
      ) : (
        <div style={{ display: "grid", gap: 14, marginTop: 24, gridTemplateColumns: "repeat(auto-fill,minmax(290px,1fr))" }}>
          {projects.map((p) => (
            <Card key={p.id} style={{ display: "grid", gap: 12, cursor: "pointer" }}>
              <div onClick={() => nav(`/projects/${p.id}`)} style={{ display: "grid", gap: 12 }}>
                {p.youtube_thumbnail ? (
                  <img src={p.youtube_thumbnail} alt="" style={{ width: "100%", aspectRatio: "16/9", objectFit: "cover", borderRadius: 10 }} />
                ) : (
                  <div style={{ width: "100%", aspectRatio: "16/9", borderRadius: 10, background: "#12151d", display: "grid", placeItems: "center", color: "var(--muted)", fontSize: 13 }}>
                    Uploaded file
                  </div>
                )}
                <div>
                  <h3 style={{ margin: "0 0 4px", fontSize: 16, lineHeight: 1.3 }}>{p.name}</h3>
                  <div style={{ color: "var(--muted)", fontSize: 12.5 }}>
                    {p.youtube_channel || "Local upload"} · {new Date(p.created_at).toLocaleDateString()}
                  </div>
                </div>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <Pill tone={p.status === "completed" ? "ok" : p.status === "failed" ? "bad" : "warn"}>{p.status}</Pill>
                <Link to={`/projects/${p.id}`} style={{ fontSize: 13, textDecoration: "none" }}>Open →</Link>
              </div>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
