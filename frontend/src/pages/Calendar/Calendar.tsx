import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { publishingApi, type PublishingJob } from "../../services/integrations";
import { DEMO } from "../../services/api";
import { InlineNote } from "../../components/feedback/States";
import { Card } from "../../components/layout/Card";
import { Button } from "../../components/forms/Button";
import { StatusBadge } from "../../components/feedback/StatusBadge";
import { EmptyState, ErrorState, LoadingBlock } from "../../components/feedback/States";
import "./Calendar.css";

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const dayKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

export default function Calendar() {
  const [jobs, setJobs] = useState<PublishingJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [offset, setOffset] = useState(0);
  const [activeDay, setActiveDay] = useState<string | null>(null);

  async function load() {
    setLoading(true);
    if (DEMO) { setJobs([]); setErr(null); setLoading(false); return; }
    try {
      const all = await publishingApi.list();
      setJobs(all.filter((j) => j.scheduled_at || j.published_at));
      setErr(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not load the calendar");
    } finally { setLoading(false); }
  }
  useEffect(() => { load(); }, []);

  const today = new Date();
  const month = new Date(today.getFullYear(), today.getMonth() + offset, 1);
  const daysInMonth = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const firstWeekday = (new Date(month.getFullYear(), month.getMonth(), 1).getDay() + 6) % 7;
  const todayKey = dayKey(today);

  const byDay = useMemo(() => {
    const map = new Map<string, PublishingJob[]>();
    for (const j of jobs) {
      const key = (j.scheduled_at ?? j.published_at ?? "").slice(0, 10);
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(j);
    }
    return map;
  }, [jobs]);

  const upcoming = useMemo(
    () => jobs
      .filter((j) => j.status === "scheduled" || j.status === "pending_approval")
      .sort((a, b) => (a.scheduled_at ?? "").localeCompare(b.scheduled_at ?? ""))
      .slice(0, 5),
    [jobs],
  );

  const activeJobs = activeDay ? byDay.get(activeDay) ?? [] : [];

  return (
    <div>
      <div className="page-head">
        <div>
          <h1 className="page-title">Content calendar</h1>
          <p className="page-subtitle">Scheduled and published posts by day. Times are shown in your local timezone.</p>
        </div>
        <div className="page-head__actions">
          <div className="cal-nav">
            <Button size="sm" onClick={() => setOffset((m) => m - 1)} aria-label="Previous month">←</Button>
            <strong className="cal-nav__label">{month.toLocaleString(undefined, { month: "long", year: "numeric" })}</strong>
            <Button size="sm" onClick={() => setOffset((m) => m + 1)} aria-label="Next month">→</Button>
          </div>
          {offset !== 0 && <Button size="sm" variant="ghost" onClick={() => setOffset(0)}>Today</Button>}
          <Button size="sm" onClick={load}>Refresh</Button>
        </div>
      </div>

      {DEMO && (
        <div className="mb-4">
          <InlineNote>
            Preview mode: scheduled and published posts load from the live backend.
          </InlineNote>
        </div>
      )}

      {err && jobs.length === 0 ? <ErrorState message={err} action={<Button onClick={load}>Try again</Button>} />
        : loading ? <Card><LoadingBlock label="Loading calendar…" /></Card>
        : (
          <div className="cal-layout">
            <Card padded={false} className="cal-card">
              <div className="cal-grid cal-grid--head">
                {WEEKDAYS.map((d) => <div key={d} className="cal-weekday">{d}</div>)}
              </div>
              <div className="cal-grid">
                {Array.from({ length: firstWeekday }).map((_, i) => <div key={`pad-${i}`} className="cal-cell cal-cell--pad" />)}
                {Array.from({ length: daysInMonth }).map((_, i) => {
                  const day = i + 1;
                  const key = dayKey(new Date(month.getFullYear(), month.getMonth(), day));
                  const items = byDay.get(key) ?? [];
                  const isToday = key === todayKey;
                  return (
                    <button
                      key={key}
                      className={`cal-cell ${isToday ? "cal-cell--today" : ""} ${activeDay === key ? "cal-cell--selected" : ""}`}
                      onClick={() => setActiveDay(activeDay === key ? null : key)}
                      type="button"
                    >
                      <span className="cal-cell__num">{day}</span>
                      <span className="cal-cell__items">
                        {items.slice(0, 3).map((j) => (
                          <span key={j.id} className={`cal-pill cal-pill--${j.status === "published" ? "ok" : "warn"}`}>
                            {j.platform}
                          </span>
                        ))}
                        {items.length > 3 && <span className="cal-cell__more">+{items.length - 3}</span>}
                      </span>
                    </button>
                  );
                })}
              </div>
            </Card>

            <div className="cal-side">
              <Card title={activeDay ? new Date(activeDay).toLocaleDateString(undefined, { dateStyle: "full" }) : "Upcoming"} padded={!activeDay}>
                {activeDay ? (
                  activeJobs.length === 0 ? (
                    <EmptyState title="Nothing on this day" description="Pick another day, or schedule a post from the publishing queue." />
                  ) : (
                    <ul className="cal-list">
                      {activeJobs.map((j) => (
                        <li key={j.id} className="cal-list__item">
                          <div className="row row--between gap-2">
                            <StatusBadge status={j.status} />
                            <span className="text-xs text-muted">
                              {new Date(j.scheduled_at ?? j.published_at ?? Date.now()).toLocaleTimeString(undefined, { timeStyle: "short" })}
                            </span>
                          </div>
                          <div className="cal-list__title clamp-2">{j.title ?? j.ac_clips?.title ?? "Untitled post"}</div>
                          <div className="text-xs text-muted">{j.platform}{j.ac_social_accounts?.display_name ? ` · ${j.ac_social_accounts.display_name}` : ""}</div>
                        </li>
                      ))}
                    </ul>
                  )
                ) : upcoming.length === 0 ? (
                  <EmptyState title="No upcoming posts" description="Approve or schedule a post and it will appear here."
                    action={<Link className="btn btn--secondary btn--md" to="/publishing">Open publishing</Link>} />
                ) : (
                  <ul className="cal-list">
                    {upcoming.map((j) => (
                      <li key={j.id} className="cal-list__item">
                        <div className="row row--between gap-2">
                          <StatusBadge status={j.status} />
                          <span className="text-xs text-muted">
                            {j.scheduled_at ? new Date(j.scheduled_at).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "not scheduled"}
                          </span>
                        </div>
                        <div className="cal-list__title clamp-2">{j.title ?? j.ac_clips?.title ?? "Untitled post"}</div>
                        <div className="text-xs text-muted">{j.platform}</div>
                      </li>
                    ))}
                  </ul>
                )}
              </Card>

              <Card title="Legend">
                <ul className="cal-legend">
                  <li><StatusBadge status="published" label="Published" /> live on the platform</li>
                  <li><StatusBadge status="scheduled" label="Scheduled" /> waiting for its time slot</li>
                  <li><StatusBadge status="pending_approval" label="Pending" /> not approved yet</li>
                </ul>
              </Card>
            </div>
          </div>
        )}
    </div>
  );
}
