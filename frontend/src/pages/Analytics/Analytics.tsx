import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { DEMO } from "../../services/api";
import {
  analyticsApi, type MetricRow, type TopPost,
} from "../../services/integrations";
import { Card } from "../../components/layout/Card";
import { Button } from "../../components/forms/Button";
import { Badge } from "../../components/feedback/StatusBadge";
import { EmptyState, ErrorState, InlineError, InlineNote, LoadingBlock } from "../../components/feedback/States";
import "./Analytics.css";

/**
 * Analytics.
 *
 * Numbers come only from `ac_platform_metrics`, which is filled by real calls to the
 * YouTube Data API and the Instagram Graph API (`POST /analytics/sync`). Metrics a platform
 * does not expose are rendered as "not provided" rather than 0, because a fake zero (0 views
 * vs. unknown views) would be worse than an honest gap.
 */

const PLATFORM_LABEL: Record<string, string> = { youtube: "YouTube", instagram: "Instagram" };

/** YouTube uses viewCount; Instagram uses plays/reach. Normalise for comparison only. */
function viewsOf(m: Record<string, number> | null): number | null {
  if (!m) return null;
  const value = m.viewCount ?? m.plays ?? m.views ?? m.reach;
  return typeof value === "number" ? value : null;
}

function engagementOf(m: Record<string, number> | null): number | null {
  if (!m) return null;
  const likes = m.likeCount ?? m.likes ?? 0;
  const comments = m.commentCount ?? m.comments ?? 0;
  const shares = m.shares ?? 0;
  if (m.likeCount === undefined && m.likes === undefined && m.commentCount === undefined && m.comments === undefined) {
    return null;
  }
  return likes + comments + shares;
}

function fmt(n: number | null, suffix = ""): string {
  if (n === null) return "not provided";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M${suffix}`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k${suffix}`;
  return `${n}${suffix}`;
}

function Kpi({ label, value, sub, muted }: { label: string; value: string; sub?: string; muted?: boolean }) {
  return (
    <div className="kpi">
      <span className="kpi__label">{label}</span>
      <span className={`kpi__value ${muted ? "kpi__value--muted" : ""}`}>{value}</span>
      {sub && <span className="kpi__sub">{sub}</span>}
    </div>
  );
}

export default function Analytics() {
  const [posts, setPosts] = useState<MetricRow[]>([]);
  const [top, setTop] = useState<TopPost[]>([]);
  const [comparison, setComparison] = useState<Record<string, { posts: number; likes: number; comments: number; views: number }>>({});
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  async function load() {
    try {
      const [p, t, c] = await Promise.all([
        analyticsApi.posts(), analyticsApi.topPerforming(), analyticsApi.platformComparison(),
      ]);
      setPosts(p); setTop(t); setComparison(c); setErr(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not load analytics");
    } finally { setLoading(false); }
  }

  useEffect(() => { if (!DEMO) load(); else setLoading(false); }, []);

  async function sync() {
    setSyncing(true); setNote(null); setErr(null);
    try {
      const r = await analyticsApi.syncMetrics();
      setNote(
        r.checked === 0
          ? "No published posts to refresh yet."
          : `Checked ${r.checked} post(s): ${r.updated} updated, ${r.failed} failed` +
            (r.errors[0] ? ` — ${r.errors[0].platform}: ${r.errors[0].message}` : "."),
      );
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "The metrics sync failed");
    } finally { setSyncing(false); }
  }

  const totals = useMemo(() => {
    const views = posts.map((p) => viewsOf(p.metrics)).filter((v): v is number => v !== null);
    const engagement = posts.map((p) => engagementOf(p.metrics)).filter((v): v is number => v !== null);
    const latest = posts[0]?.fetched_at ?? null;
    return {
      posts: posts.length,
      views: views.length ? views.reduce((a, b) => a + b, 0) : null,
      engagement: engagement.length ? engagement.reduce((a, b) => a + b, 0) : null,
      latest,
      coverKnown: views.length,
    };
  }, [posts]);

  if (DEMO) {
    return (
      <div className="page-head">
        <div>
          <h1 className="page-title">Analytics</h1>
          <p className="page-subtitle">Published post performance pulled from the platforms.</p>
        </div>
        <InlineNote>Preview mode — analytics needs the live backend and connected accounts.</InlineNote>
      </div>
    );
  }

  if (loading) return <Card><LoadingBlock label="Loading analytics…" /></Card>;
  if (err && posts.length === 0) return <ErrorState message={err} action={<Button onClick={load}>Try again</Button>} />;

  const maxViews = Math.max(1, ...Object.values(comparison).map((c) => c.views));

  return (
    <div className="analytics">
      <div className="page-head">
        <div>
          <h1 className="page-title">Analytics</h1>
          <p className="page-subtitle">
            Performance of published posts, read from the platforms' official APIs.
          </p>
        </div>
        <div className="page-head__actions">
          <Button onClick={load}>Reload</Button>
          <Button variant="primary" onClick={sync} disabled={syncing} loading={syncing}>
            Sync from platforms
          </Button>
        </div>
      </div>

      <InlineError>{err}</InlineError>
      {note && <InlineNote>{note}</InlineNote>}

      <div className="analytics-kpis">
        <Kpi label="Posts tracked" value={String(totals.posts)} sub={totals.latest ? `updated ${new Date(totals.latest).toLocaleString()}` : undefined} />
        <Kpi
          label="Total views / plays"
          value={fmt(totals.views)}
          muted={totals.views === null}
          sub={totals.views === null ? "no metric reported yet" : `across ${totals.coverKnown} post(s)`}
        />
        <Kpi
          label="Total engagement"
          value={fmt(totals.engagement)}
          muted={totals.engagement === null}
          sub="likes + comments + shares"
        />
        <Kpi
          label="Platforms"
          value={Object.keys(comparison).length ? Object.keys(comparison).map((p) => PLATFORM_LABEL[p] ?? p).join(", ") : "none"}
          muted={!Object.keys(comparison).length}
          sub="with reported metrics"
        />
      </div>

      <Card
        title="By platform"
        description="Views and engagement as each platform reports them. Instagram insights require an eligible professional account."
      >
        {Object.keys(comparison).length === 0 ? (
          <EmptyState
            icon="▤"
            title="No metrics yet"
            description="Publish a clip, then use Sync from platforms. Numbers appear once the platform API returns them for a post."
            action={<Link className="btn btn--primary btn--sm" to="/publishing">Go to publishing</Link>}
          />
        ) : (
          <div className="analytics-platforms">
            {Object.entries(comparison).map(([platform, c]) => (
              <div className="platform-row" key={platform}>
                <div className="platform-row__name">
                  {PLATFORM_LABEL[platform] ?? platform}
                  <Badge tone="neutral">{c.posts}</Badge>
                </div>
                <div className="platform-row__bars">
                  <div className="bar-line">
                    <span className="bar-line__label">Views</span>
                    <span className="bar-line__track">
                      <span className="bar-line__fill" style={{ width: `${Math.min(100, (c.views / maxViews) * 100)}%` }} />
                    </span>
                    <span className="bar-line__value">{fmt(c.views)}</span>
                  </div>
                  <div className="bar-line">
                    <span className="bar-line__label">Likes</span>
                    <span className="bar-line__track">
                      <span className="bar-line__fill bar-line__fill--alt" style={{ width: `${Math.min(100, (c.likes / maxViews) * 100)}%` }} />
                    </span>
                    <span className="bar-line__value">{fmt(c.likes)}</span>
                  </div>
                  <div className="bar-line">
                    <span className="bar-line__label">Comments</span>
                    <span className="bar-line__track">
                      <span className="bar-line__fill bar-line__fill--alt" style={{ width: `${Math.min(100, (c.comments / maxViews) * 100)}%` }} />
                    </span>
                    <span className="bar-line__value">{fmt(c.comments)}</span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      <div className="settings-grid">
        <Card title="Top performing" description="Ranked by likes + comments + shares.">
          {top.length === 0 ? (
            <p className="hint">Nothing ranked yet.</p>
          ) : (
            <ol className="top-list">
              {top.slice(0, 5).map((t, i) => (
                <li className="top-row" key={t.id}>
                  <span className="top-row__rank">{i + 1}</span>
                  <span>
                    <span className="top-row__title">
                      {t.ac_publishing_jobs?.title ?? `${PLATFORM_LABEL[t.platform] ?? t.platform} post`}
                    </span>
                    <span className="top-row__meta">
                      {PLATFORM_LABEL[t.platform] ?? t.platform}
                      {t.ac_publishing_jobs?.external_post_url && (
                        <> · <a className="posts-table__link" href={t.ac_publishing_jobs.external_post_url} target="_blank" rel="noreferrer">open post</a></>
                      )}
                    </span>
                  </span>
                  <span className="top-row__stat">
                    {fmt(t.engagement)}<span>engagements</span>
                  </span>
                </li>
              ))}
            </ol>
          )}
        </Card>

        <Card title="Reading these numbers" description="Where each value comes from.">
          <p className="settings-text">
            <strong>YouTube</strong> statistics come from the Data API (<code className="mono">statistics</code>:
            views, likes, comments). Impressions and saves are not exposed there, so they are absent.
          </p>
          <p className="settings-text">
            <strong>Instagram</strong> reports likes and comments on the media object; reach, plays, saves
            and shares come from the insights endpoint and only for eligible professional accounts.
            When insights are refused, the post still counts for what is available and the reason is
            recorded on the publishing job.
          </p>
          <p className="settings-text">
            A number that a platform did not return is shown as <em className="metric-none">not provided</em>.
            It is never estimated.
          </p>
        </Card>
      </div>

      <Card title="All tracked posts" description="Newest metric snapshot first." padded={posts.length === 0}>
        {posts.length === 0 ? (
          <p className="hint">Nothing tracked yet.</p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr><th>Post</th><th>Platform</th><th>Views</th><th>Engagement</th><th>Updated</th></tr>
              </thead>
              <tbody>
                {posts.slice(0, 40).map((p) => (
                  <tr key={p.id}>
                    <td>
                      <div className="posts-table__post">
                        <span className="mono">{p.external_post_id.slice(0, 18)}</span>
                      </div>
                    </td>
                    <td>{PLATFORM_LABEL[p.platform] ?? p.platform}</td>
                    <td className="mono">{fmt(viewsOf(p.metrics))}</td>
                    <td className="mono">{fmt(engagementOf(p.metrics))}</td>
                    <td className="cell-muted">{new Date(p.fetched_at).toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
