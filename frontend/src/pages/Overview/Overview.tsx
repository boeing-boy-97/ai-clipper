import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { analyticsApi, notificationsApi } from "../../services/integrations";
import { DEMO } from "../../services/api";
import { Card } from "../../components/layout/Card";
import { Button } from "../../components/forms/Button";
import { StatusBadge, Badge } from "../../components/feedback/StatusBadge";
import { ErrorState, LoadingBlock, InlineNote } from "../../components/feedback/States";
import "./Overview.css";

type OverviewData = Awaited<ReturnType<typeof analyticsApi.overview>>;
type Notification = Awaited<ReturnType<typeof notificationsApi.list>>[number];

export default function Overview() {
  const [stats, setStats] = useState<OverviewData | null>(null);
  const [notes, setNotes] = useState<Notification[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [syncNote, setSyncNote] = useState<string | null>(null);
  const navigate = useNavigate();

  async function load() {
    setLoading(true);
    if (DEMO) {
      setStats({
        clips_generated: 0, posts_published: 0, posts_scheduled: 0, posts_failed: 0,
        accounts_connected: 0, accounts_needing_reconnect: 0, minutes_processed: 0, estimated_cost_usd: 0,
      });
      setNotes([]); setErr(null); setLoading(false);
      return;
    }
    try {
      const [o, n] = await Promise.all([analyticsApi.overview(), notificationsApi.list()]);
      setStats(o); setNotes(n); setErr(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not load the overview");
    } finally { setLoading(false); }
  }
  useEffect(() => { load(); }, []);

  /**
   * Pulls fresh platform numbers (views, likes, reach) before re-reading the overview.
   * Fails softly: a metrics API outage must not block the page from loading.
   */
  async function syncMetrics() {
    setSyncing(true); setSyncNote(null);
    try {
      const r = await analyticsApi.syncMetrics();
      setSyncNote(
        r.failed > 0
          ? `Updated ${r.updated} post(s); ${r.failed} could not be read (${r.errors[0]?.message ?? "platform error"}).`
          : `Updated ${r.updated} post(s) from the platforms.`,
      );
      await load();
    } catch (e) {
      setSyncNote(e instanceof Error ? e.message : "The metrics sync failed");
    } finally { setSyncing(false); }
  }

  return (
    <div>
      <div className="page-head">
        <div>
          <h1 className="page-title">Overview</h1>
          <p className="page-subtitle">Pipeline, publishing and integration health in one place.</p>
        </div>
        <div className="page-head__actions">
          <Button onClick={load} disabled={loading}>Refresh</Button>
          <Button onClick={syncMetrics} disabled={syncing || DEMO} loading={syncing}>Sync metrics</Button>
          <Button variant="primary" onClick={() => navigate("/new")}>Create automation</Button>
        </div>
      </div>

      {syncNote && <div className="mb-4"><InlineNote>{syncNote}</InlineNote></div>}

      {DEMO && (
        <div className="mb-4">
          <InlineNote>
            Preview mode: analytics, notifications and publishing require the live backend. Clip
            creation and editing below run against the local demo workspace.
          </InlineNote>
        </div>
      )}

      {err && !stats ? (
        <ErrorState message={err} action={<Button onClick={load}>Try again</Button>} />
      ) : loading && !stats ? (
        <Card><LoadingBlock label="Loading workspace status…" /></Card>
      ) : (
        <>
          <div className="grid grid--stats">
            <Stat label="Clips generated" value={stats?.clips_generated} />
            <Stat label="Posts published" value={stats?.posts_published} tone="success" />
            <Stat label="Scheduled" value={stats?.posts_scheduled} />
            <Stat label="Needs attention" value={stats?.posts_failed} tone={stats?.posts_failed ? "danger" : undefined} />
            <Stat label="Accounts connected" value={stats?.accounts_connected} />
            <Stat label="Minutes processed" value={stats?.minutes_processed} />
          </div>

          {!!stats?.accounts_needing_reconnect && (
            <div className="mt-4">
              <InlineNote tone="warning">
                {stats.accounts_needing_reconnect} connected account(s) need reconnecting. Scheduled posts for them
                are paused until you reconnect. <Link to="/social-accounts">Manage accounts</Link>
              </InlineNote>
            </div>
          )}

          <div className="overview__split">
            <Card title="Recent activity" description="Pipeline and publishing events." padded={false}
              actions={<Link to="/publishing" className="text-sm">Publishing queue</Link>}>
              {notes.length === 0 ? (
                <div className="overview__empty">No activity yet. Create an automation to get started.</div>
              ) : (
                <ul className="activity">
                  {notes.slice(0, 7).map((n) => (
                    <li key={n.id} className="activity__item">
                      <span className={`activity__dot activity__dot--${n.severity}`} aria-hidden />
                      <div className="grow">
                        <div className="activity__title">{n.title}</div>
                        {n.body && <div className="activity__body clamp-2">{n.body}</div>}
                      </div>
                      <time className="activity__time">{new Date(n.created_at).toLocaleString()}</time>
                    </li>
                  ))}
                </ul>
              )}
            </Card>

            <div className="stack gap-4">
              <Card title="Integration health">
                <ul className="health">
                  <li className="health__row">
                    <span>YouTube</span>
                    <Badge tone={stats?.accounts_connected ? "success" : "neutral"}>
                      {stats?.accounts_connected ? "connected" : "not connected"}
                    </Badge>
                  </li>
                  <li className="health__row">
                    <span>AI providers</span>
                    <Link to="/integrations" className="text-sm">Configure</Link>
                  </li>
                  <li className="health__row">
                    <span>Reconnects required</span>
                    <Badge tone={stats?.accounts_needing_reconnect ? "warning" : "success"}>
                      {stats?.accounts_needing_reconnect ?? 0}
                    </Badge>
                  </li>
                </ul>
              </Card>

              <Card title="Cost control">
                <p className="text-sm text-secondary">
                  {stats?.minutes_processed ?? 0} minutes processed · estimated provider cost{" "}
                  <strong>${stats?.estimated_cost_usd?.toFixed(4) ?? "0.0000"}</strong>
                </p>
                <p className="hint mt-2">
                  Audio is transcribed in chunks and transcripts are analysed in windows, so a long recording
                  never re-sends the full file.
                </p>
              </Card>
            </div>
          </div>

          <div className="mt-4">
            <Card title="Latest posts" padded={false}
              actions={<Link to="/publishing" className="text-sm">View all</Link>}>
              {notes.filter((n) => n.title.toLowerCase().includes("publish")).length === 0 ? (
                <div className="overview__empty">Nothing published yet.</div>
              ) : (
                <ul className="activity">
                  {notes.filter((n) => n.title.toLowerCase().includes("publish")).slice(0, 4).map((n) => (
                    <li key={n.id} className="activity__item">
                      <StatusBadge status={n.severity === "success" ? "published" : "failed"} />
                      <div className="grow"><div className="activity__title">{n.title}</div></div>
                      {n.link && <a href={n.link} target="_blank" rel="noreferrer" className="text-sm">Open</a>}
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          </div>
        </>
      )}
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value?: number; tone?: "success" | "danger" }) {
  return (
    <div className={`stat-card ${tone ? `stat-card--${tone}` : ""}`}>
      <div className="stat-card__label">{label}</div>
      <div className="stat-card__value">{value ?? "—"}</div>
    </div>
  );
}
