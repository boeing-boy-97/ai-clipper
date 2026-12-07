import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ApiError, DEMO } from "../../services/api";
import { type AppNotification, notificationsApi } from "../../services/integrations";
import "./NotificationBell.css";

/**
 * Notification centre in the top bar.
 *
 * Polls the API on a slow interval (60s) rather than opening a socket: the pipeline runs for
 * minutes, so seconds of latency cost nothing and a persistent connection would be one more
 * thing to operate. Everything shown here comes from real rows written by the worker,
 * publisher and API — nothing is synthesised in the client.
 */

const KIND_META: Record<string, { tone: string; glyph: string; label: string }> = {
  processing_completed: { tone: "success", glyph: "✓", label: "Clips ready" },
  clips_generated: { tone: "success", glyph: "✓", label: "Clips generated" },
  publish_success: { tone: "success", glyph: "↑", label: "Published" },
  processing_failed: { tone: "danger", glyph: "!", label: "Processing failed" },
  publish_failed: { tone: "danger", glyph: "!", label: "Publish failed" },
  integration_expired: { tone: "danger", glyph: "!", label: "Reconnect needed" },
  processing_retrying: { tone: "warning", glyph: "↻", label: "Retrying" },
  approval_required: { tone: "warning", glyph: "◆", label: "Approval needed" },
  quota_warning: { tone: "warning", glyph: "◆", label: "Quota" },
  schedule_reminder: { tone: "info", glyph: "◷", label: "Scheduled" },
  system: { tone: "info", glyph: "i", label: "System" },
  info: { tone: "info", glyph: "i", label: "Notice" },
};

function relative(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const min = Math.round(diff / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const hours = Math.round(min / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? "yesterday" : `${days}d ago`;
}

export function NotificationBell() {
  const navigate = useNavigate();
  const [items, setItems] = useState<AppNotification[]>([]);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const pollMsRef = useRef(60_000);

  const load = useCallback(async () => {
    if (DEMO) return;
    try {
      setItems(await notificationsApi.list());
      setError(null);
      pollMsRef.current = 60_000;
    } catch (e) {
      // Back off quietly during 503/network outages instead of hammering a degraded API.
      if (e instanceof ApiError && (e.isServiceUnavailable || e.isNetworkError)) {
        pollMsRef.current = Math.min(pollMsRef.current * 2, 300_000);
        setError("Notifications temporarily unavailable — your session is still active.");
      } else {
        setError(e instanceof Error ? e.message : "Could not load notifications");
      }
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    let timer: number | null = null;
    const schedule = () => {
      if (cancelled) return;
      timer = window.setTimeout(async () => {
        await load();
        schedule();
      }, pollMsRef.current);
    };
    void load().then(schedule);
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [load]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const unread = items.filter((n) => !n.read_at).length;

  async function openItem(n: AppNotification) {
    if (!n.read_at) {
      try {
        await notificationsApi.markRead(n.id);
        setItems((prev) => prev.map((x) => (x.id === n.id ? { ...x, read_at: new Date().toISOString() } : x)));
      } catch { /* the deep link is more important than the read receipt */ }
    }
    setOpen(false);
    if (n.link) navigate(n.link);
  }

  async function markAll() {
    if (busy) return;
    setBusy(true);
    try {
      await notificationsApi.markAllRead();
      setItems((prev) => prev.map((x) => ({ ...x, read_at: x.read_at ?? new Date().toISOString() })));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not mark everything read");
    } finally { setBusy(false); }
  }

  if (DEMO) return null;

  return (
    <div className="notif" ref={wrapRef}>
      <button
        type="button"
        className="notif__trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={unread > 0 ? `Notifications, ${unread} unread` : "Notifications"}
        onClick={() => { setOpen((v) => !v); if (!open) load(); }}
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden>
          <path
            d="M18 8a6 6 0 1 0-12 0c0 7-3 8-3 8h18s-3-1-3-8M13.7 21a2 2 0 0 1-3.4 0"
            stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"
          />
        </svg>
        {unread > 0 && <span className="notif__count" aria-hidden>{unread > 9 ? "9+" : unread}</span>}
      </button>

      {open && (
        <div className="notif__panel" role="dialog" aria-label="Notifications">
          <div className="notif__head">
            <strong>Notifications</strong>
            <button type="button" className="notif__link" onClick={markAll} disabled={unread === 0 || busy}>
              Mark all read
            </button>
          </div>

          {error && <p className="notif__error">{error}</p>}

          {items.length === 0 ? (
            <p className="notif__empty">Nothing yet. You will hear from us when a run finishes.</p>
          ) : (
            <ul className="notif__list">
              {items.slice(0, 20).map((n) => {
                const meta = KIND_META[n.kind] ?? KIND_META.info;
                return (
                  <li key={n.id}>
                    <button
                      type="button"
                      className={`notif__item ${n.read_at ? "" : "notif__item--unread"}`}
                      onClick={() => openItem(n)}
                    >
                      <span className={`notif__glyph notif__glyph--${meta.tone}`} aria-hidden>{meta.glyph}</span>
                      <span className="notif__body">
                        <span className="notif__title">{n.title}</span>
                        {n.body && <span className="notif__text">{n.body}</span>}
                        <span className="notif__meta">
                          {meta.label}
                          <span aria-hidden> · </span>
                          {relative(n.created_at)}
                        </span>
                      </span>
                      {!n.read_at && <span className="notif__dot" aria-label="unread" />}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
