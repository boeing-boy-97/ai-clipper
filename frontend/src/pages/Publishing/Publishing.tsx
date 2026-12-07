import { useCallback, useEffect, useMemo, useState } from "react";
import { publishingApi, type PublishingJob } from "../../services/integrations";
import { DEMO } from "../../services/api";
import { InlineNote } from "../../components/feedback/States";
import { Card } from "../../components/layout/Card";
import { Button } from "../../components/forms/Button";
import { Field } from "../../components/forms/Field";
import { StatusBadge, Badge } from "../../components/feedback/StatusBadge";
import { EmptyState, ErrorState, InlineError, LoadingBlock } from "../../components/feedback/States";
import { Modal } from "../../components/modals/Modal";
import { Tabs } from "../../components/navigation/Tabs";
import "./Publishing.css";

type Tab = "needs_action" | "scheduled" | "published" | "all";
const STATUS_FILTER: Record<Tab, string | undefined> = {
  needs_action: "pending_approval", scheduled: "scheduled", published: "published", all: undefined,
};

const fmt = (iso: string | null) => iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "—";

export default function Publishing() {
  const [tab, setTab] = useState<Tab>("needs_action");
  const [jobs, setJobs] = useState<PublishingJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [platform, setPlatform] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [scheduleFor, setScheduleFor] = useState<PublishingJob | null>(null);
  const [scheduleAt, setScheduleAt] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    if (DEMO) { setJobs([]); setErr(null); setLoading(false); return; }
    try {
      const filter = STATUS_FILTER[tab];
      setJobs(await publishingApi.list({ ...(filter ? { status: filter } : {}), ...(platform ? { platform } : {}) }));
      setErr(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not load the publishing queue");
    } finally { setLoading(false); }
  }, [tab, platform]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { setSelected([]); }, [tab, platform]);

  const pendingIds = useMemo(() => jobs.filter((j) => j.status === "pending_approval").map((j) => j.id), [jobs]);

  async function act(id: string, fn: () => Promise<unknown>) {
    setBusy(id); setErr(null);
    try { await fn(); await load(); }
    catch (e) { setErr(e instanceof Error ? e.message : "Action failed"); }
    finally { setBusy(null); }
  }

  async function bulkApprove() {
    setBusy("bulk");
    try { await publishingApi.bulkApprove(selected.length ? selected : pendingIds); setSelected([]); await load(); }
    catch (e) { setErr(e instanceof Error ? e.message : "Bulk approval failed"); }
    finally { setBusy(null); }
  }

  async function confirmSchedule() {
    if (!scheduleFor || !scheduleAt) return;
    await act(scheduleFor.id, () => publishingApi.approve(scheduleFor.id, new Date(scheduleAt).toISOString()));
    setScheduleFor(null); setScheduleAt("");
  }

  const count = (s: string) => jobs.filter((j) => j.status === s).length;

  return (
    <div>
      <div className="page-head">
        <div>
          <h1 className="page-title">Publishing</h1>
          <p className="page-subtitle">
            Nothing posts until you approve it. Approving moves a post into the queue and the
            publisher worker delivers it through the platform's official API.
          </p>
        </div>
        <div className="page-head__actions">
          <select className="select" value={platform} onChange={(e) => setPlatform(e.target.value)} aria-label="Filter by platform">
            <option value="">All platforms</option>
            <option value="youtube">YouTube</option>
            <option value="instagram">Instagram</option>
          </select>
          <Button onClick={load}>Refresh</Button>
        </div>
      </div>

      <div className="publish-summary">
        <div className="publish-summary__item">
          <span className="publish-summary__label">Awaiting approval</span>
          <span className="publish-summary__value">{tab === "needs_action" ? jobs.length : count("pending_approval")}</span>
        </div>
        <div className="publish-summary__item">
          <span className="publish-summary__label">Scheduled</span>
          <span className="publish-summary__value">{tab === "scheduled" ? jobs.length : count("scheduled")}</span>
        </div>
        <div className="publish-summary__item">
          <span className="publish-summary__label">Published</span>
          <span className="publish-summary__value">{tab === "published" ? jobs.length : count("published")}</span>
        </div>
        <div className="publish-summary__item">
          <span className="publish-summary__label">Failed</span>
          <span className="publish-summary__value publish-summary__value--bad">{count("failed")}</span>
        </div>
      </div>

      <div className="publish-bar">
        <Tabs<Tab>
          ariaLabel="Publishing status"
          value={tab}
          onChange={setTab}
          tabs={[
            { id: "needs_action", label: "Needs approval" },
            { id: "scheduled", label: "Scheduled" },
            { id: "published", label: "Published" },
            { id: "all", label: "All" },
          ]}
        />
        {jobs.length > 0 && (
          <Button
            variant="primary"
            size="sm"
            onClick={bulkApprove}
            disabled={busy === "bulk" || (selected.length === 0 && pendingIds.length === 0)}
            loading={busy === "bulk"}
          >
            Approve {selected.length ? `${selected.length} selected` : pendingIds.length ? `all ${pendingIds.length}` : ""}
          </Button>
        )}
      </div>

      {DEMO && (
        <div className="mb-4">
          <InlineNote>
            Preview mode: the publishing queue is read from the live backend and needs Supabase plus
            at least one connected platform account.
          </InlineNote>
        </div>
      )}

      <InlineError>{err}</InlineError>

      {loading ? <Card><LoadingBlock label="Loading queue…" /></Card>
        : err && jobs.length === 0 ? <ErrorState message={err} action={<Button onClick={load}>Try again</Button>} />
        : jobs.length === 0 ? (
          <EmptyState
            icon="↑"
            title={tab === "needs_action" ? "Nothing waiting for approval" : "No posts here yet"}
            description="Open a clip and choose Publish to create a post for your connected accounts."
            action={tab === "needs_action" ? undefined : <Button onClick={() => setTab("all")}>Show all posts</Button>}
          />
        ) : (
          <ul className="publish-list">
            {jobs.map((job) => {
              const selectable = job.status === "pending_approval";
              return (
                <li key={job.id} className="publish-row">
                  {selectable ? (
                    <input
                      type="checkbox"
                      className="publish-row__check"
                      checked={selected.includes(job.id)}
                      onChange={(e) => setSelected((s) => e.target.checked ? [...s, job.id] : s.filter((x) => x !== job.id))}
                      aria-label={`Select ${job.title ?? "post"}`}
                    />
                  ) : <span className="publish-row__check" aria-hidden />}

                  <div className="publish-row__thumb">
                    {job.thumbnail_url
                      ? <img src={job.thumbnail_url} alt="" loading="lazy" />
                      : <span aria-hidden>▷</span>}
                  </div>

                  <div className="publish-row__main">
                    <div className="row gap-2 row--wrap">
                      <StatusBadge status={job.status} />
                      <Badge tone="neutral">{job.platform}</Badge>
                      {job.ac_social_accounts?.display_name && (
                        <span className="text-xs text-muted">{job.ac_social_accounts.display_name}</span>
                      )}
                    </div>
                    <h3 className="publish-row__title clamp-2">{job.title ?? job.ac_clips?.title ?? "Untitled post"}</h3>
                    {job.description && <p className="publish-row__desc clamp-2">{job.description}</p>}
                    <div className="publish-row__meta">
                      <span>Privacy: {job.privacy}</span>
                      <span>Attempts: {job.attempt_count}/{job.max_attempts}</span>
                      {job.scheduled_at && <span>Scheduled: {fmt(job.scheduled_at)}</span>}
                      {job.published_at && <span>Published: {fmt(job.published_at)}</span>}
                    </div>
                    {job.last_error_message && (
                      <p className="publish-row__error">
                        {job.last_error_code ? `${job.last_error_code}: ` : ""}{job.last_error_message}
                      </p>
                    )}
                  </div>

                  <div className="publish-row__actions">
                    {job.status === "pending_approval" && (
                      <>
                        <Button size="sm" variant="primary" disabled={busy === job.id} loading={busy === job.id}
                          onClick={() => act(job.id, () => publishingApi.publishNow(job.id))}>
                          Approve &amp; upload
                        </Button>
                        <Button size="sm" onClick={() => {
                          setScheduleFor(job);
                          setScheduleAt(new Date(Date.now() + 3_600_000).toISOString().slice(0, 16));
                        }}>Schedule…</Button>
                      </>
                    )}
                    {job.status === "queued" && (
                      <Button size="sm" variant="primary" disabled={busy === job.id} loading={busy === job.id}
                        onClick={() => act(job.id, () => publishingApi.publishNow(job.id))}>
                        Upload now
                      </Button>
                    )}
                    {["failed", "needs_attention"].includes(job.status) && (
                      <Button size="sm" variant="primary" disabled={busy === job.id}
                        onClick={() => act(job.id, () => publishingApi.retry(job.id))}>Retry</Button>
                    )}
                    {["scheduled", "queued", "publishing"].includes(job.status) && (
                      <Button size="sm" variant="ghost" disabled={busy === job.id}
                        onClick={() => act(job.id, () => publishingApi.cancel(job.id))}>Cancel</Button>
                    )}
                    {job.external_post_url && (
                      <a className="publish-row__link" href={job.external_post_url} target="_blank" rel="noreferrer">
                        {job.platform === "youtube" ? "View Short →" : "View post →"}
                      </a>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}

      <Modal
        open={!!scheduleFor}
        onClose={() => setScheduleFor(null)}
        title="Schedule post"
        description={scheduleFor?.title ?? undefined}
        footer={
          <>
            <Button onClick={() => setScheduleFor(null)}>Cancel</Button>
            <Button variant="primary" onClick={confirmSchedule} disabled={!scheduleAt || !scheduleFor || busy === scheduleFor.id}>
              Approve & schedule
            </Button>
          </>
        }
      >
        <Field label="Publish at" htmlFor="sched-at" required hint="Your local time. The publisher runs on a lease-based worker, so posting happens within a minute of this time.">
          <input id="sched-at" className="input" type="datetime-local" value={scheduleAt} onChange={(e) => setScheduleAt(e.target.value)} />
        </Field>
      </Modal>
    </div>
  );
}
