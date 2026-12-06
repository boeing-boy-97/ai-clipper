import { useEffect, useState } from "react";
import { publishingApi, type PublishingJob } from "../services/integrations";
import { Button, Card, ErrorNote, Pill } from "../components/ui";

const TONE: Record<string, "ok" | "warn" | "bad" | "default"> = {
  published: "ok", scheduled: "warn", queued: "warn", publishing: "warn",
  pending_approval: "default", draft: "default", failed: "bad", needs_attention: "bad", cancelled: "default",
};

export default function PublishingQueue() {
  const [jobs, setJobs] = useState<PublishingJob[]>([]);
  const [filter, setFilter] = useState<string>("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  async function load() {
    try { setJobs(await publishingApi.list(filter ? { status: filter } : {})); setErr(null); }
    catch (e) { setErr(e instanceof Error ? e.message : "Could not load the queue"); }
  }
  useEffect(() => { load(); }, [filter]);

  const pending = jobs.filter((j) => j.status === "pending_approval").map((j) => j.id);

  async function act(id: string, fn: () => Promise<unknown>) {
    setBusy(id);
    try { await fn(); await load(); }
    catch (e) { setErr(e instanceof Error ? e.message : "Action failed"); }
    finally { setBusy(null); }
  }

  return (
    <div>
      <header style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-end", gap: 14, flexWrap: "wrap" }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 30, letterSpacing: "-0.03em" }}>Publishing queue</h1>
          <p style={{ color: "var(--muted)", margin: "6px 0 0" }}>
            Nothing publishes until you approve it. Approving moves a post into the queue; the publisher worker does the rest.
          </p>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <select value={filter} onChange={(e) => setFilter(e.target.value)}
            style={{ background: "#0d0f14", border: "1px solid var(--border)", borderRadius: 10, padding: "9px 12px", color: "var(--text)" }}>
            <option value="">All statuses</option>
            <option value="pending_approval">Pending approval</option>
            <option value="scheduled">Scheduled</option>
            <option value="published">Published</option>
            <option value="failed">Failed</option>
          </select>
          {pending.length > 0 && (
            <Button disabled={busy === "bulk"}
              onClick={() => act("bulk", () => publishingApi.bulkApprove(pending))}>
              Approve all ({pending.length})
            </Button>
          )}
        </div>
      </header>

      <ErrorNote>{err}</ErrorNote>

      {jobs.length === 0 ? (
        <Card style={{ marginTop: 20, textAlign: "center", padding: 46, color: "var(--muted)" }}>
          Nothing queued yet. Open a clip and choose “Publish” to create a post.
        </Card>
      ) : (
        <div style={{ display: "grid", gap: 12, marginTop: 20 }}>
          {jobs.map((job) => (
            <Card key={job.id} style={{ display: "grid", gap: 10 }}>
              <div style={{ display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                    <Pill tone={TONE[job.status] ?? "default"}>{job.status.replace("_", " ")}</Pill>
                    <span style={{ fontSize: 12.5, color: "var(--muted)" }}>{job.platform}</span>
                    {job.ac_social_accounts?.display_name && (
                      <span style={{ fontSize: 12.5, color: "var(--muted)" }}>· {job.ac_social_accounts.display_name}</span>
                    )}
                  </div>
                  <strong style={{ display: "block", marginTop: 6, fontSize: 14.5 }}>{job.title ?? job.ac_clips?.title ?? "Untitled"}</strong>
                  {job.description && (
                    <p style={{ margin: "4px 0 0", color: "var(--muted)", fontSize: 12.5, lineHeight: 1.5, maxWidth: 640 }}>
                      {job.description.slice(0, 180)}{job.description.length > 180 ? "…" : ""}
                    </p>
                  )}
                </div>
                {job.thumbnail_url && (
                  <img src={job.thumbnail_url} alt="" style={{ width: 74, aspectRatio: "9/16", objectFit: "cover", borderRadius: 8 }} />
                )}
              </div>

              <div style={{ display: "flex", gap: 14, flexWrap: "wrap", fontSize: 12, color: "var(--muted)" }}>
                <span>privacy: {job.privacy}</span>
                <span>attempts: {job.attempt_count}/{job.max_attempts}</span>
                {job.scheduled_at && <span>scheduled: {new Date(job.scheduled_at).toLocaleString()}</span>}
                {job.published_at && <span>published: {new Date(job.published_at).toLocaleString()}</span>}
              </div>

              {job.last_error_message && (
                <div style={{ fontSize: 12.5, color: "#ffb3b3" }}>
                  {job.last_error_code}: {job.last_error_message}
                </div>
              )}

              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                {job.status === "pending_approval" && (
                  <>
                    <Button disabled={busy === job.id} onClick={() => act(job.id, () => publishingApi.approve(job.id))}>
                      Approve & publish now
                    </Button>
                    <Button kind="ghost" disabled={busy === job.id}
                      onClick={() => {
                        const when = prompt("Publish at (YYYY-MM-DDTHH:mm):", new Date(Date.now() + 3600e3).toISOString().slice(0, 16));
                        if (when) act(job.id, () => publishingApi.approve(job.id, new Date(when).toISOString()));
                      }}>
                      Schedule…
                    </Button>
                  </>
                )}
                {["failed", "needs_attention"].includes(job.status) && (
                  <Button disabled={busy === job.id} onClick={() => act(job.id, () => publishingApi.retry(job.id))}>Retry</Button>
                )}
                {["scheduled", "queued"].includes(job.status) && (
                  <Button kind="ghost" disabled={busy === job.id} onClick={() => act(job.id, () => publishingApi.cancel(job.id))}>Cancel</Button>
                )}
                {job.external_post_url && (
                  <a href={job.external_post_url} target="_blank" rel="noreferrer"
                    style={{ alignSelf: "center", fontSize: 13 }}>View post →</a>
                )}
              </div>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
