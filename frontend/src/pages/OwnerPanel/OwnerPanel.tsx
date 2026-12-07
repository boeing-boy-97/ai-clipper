import { useEffect, useState } from "react";
import { apiCall, DEMO } from "../../services/api";
import {
  type AdminAuditRow, type AdminHealth, type AdminJob, type AdminPublishingRow, type AdminUser,
  adminApi, integrationsApi,
} from "../../services/integrations";
import { Card } from "../../components/layout/Card";
import { Button } from "../../components/forms/Button";
import { Field } from "../../components/forms/Field";
import { StatusBadge, Badge } from "../../components/feedback/StatusBadge";
import { EmptyState, ErrorState, InlineError, InlineNote, LoadingBlock } from "../../components/feedback/States";
import "./OwnerPanel.css";

type OauthApp = {
  provider: string; client_id: string; redirect_uri: string;
  scopes: string[]; enabled: boolean; status: string; last_verified_at: string | null;
};

const SCOPES: Record<string, string[]> = {
  youtube: ["https://www.googleapis.com/auth/youtube.upload", "https://www.googleapis.com/auth/youtube.readonly"],
  instagram: ["instagram_basic", "instagram_content_publish", "pages_show_list", "pages_read_engagement", "business_management"],
  google_drive: ["https://www.googleapis.com/auth/drive.readonly"],
};

const CALLBACK_SEGMENT: Record<string, string> = {
  youtube: "youtube",
  instagram: "instagram",
  google_drive: "google-drive",
};

/**
 * Owner-only. Roles are enforced by the API (ac_profiles.role) — hiding UI is never the
 * control; this page also refuses to render privileged data if the API says you are not an owner.
 */
export default function OwnerPanel() {
  const [role, setRole] = useState<string | null>(null);
  const [apps, setApps] = useState<OauthApp[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [draft, setDraft] = useState({ provider: "youtube", client_id: "", client_secret: "", redirect_uri: "" });
  const [apiPublicUrl, setApiPublicUrl] = useState("");
  const [tickBusy, setTickBusy] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [touched, setTouched] = useState(false);

  // ── operations data (users / jobs / health / audit) ──
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [jobs, setJobs] = useState<AdminJob[]>([]);
  const [publishing, setPublishing] = useState<AdminPublishingRow[]>([]);
  const [health, setHealth] = useState<AdminHealth | null>(null);
  const [auditRows, setAuditRows] = useState<AdminAuditRow[]>([]);
  const [opsError, setOpsError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [busyUser, setBusyUser] = useState<string | null>(null);
  const [busyJob, setBusyJob] = useState<string | null>(null);

  async function loadOps(q?: string) {
    setOpsError(null);
    const [u, j, p, h, a] = await Promise.all([
      adminApi.users({ q: q || undefined, limit: 25 }).catch((e) => e),
      adminApi.jobs({ limit: 25 }).catch((e) => e),
      adminApi.publishing().catch((e) => e),
      adminApi.health().catch((e) => e),
      adminApi.auditLogs(25).catch((e) => e),
    ]);
    const problems: string[] = [];
    const take = <T,>(v: T | Error, apply: (x: T) => void, label: string) => {
      if (v instanceof Error) problems.push(`${label}: ${v.message}`);
      else apply(v as T);
    };
    take<AdminUser[]>(u, setUsers, "users");
    take<AdminJob[]>(j, setJobs, "jobs");
    take<AdminPublishingRow[]>(p, setPublishing, "publishing");
    take<AdminHealth>(h, setHealth, "health");
    take<AdminAuditRow[]>(a, setAuditRows, "audit log");
    if (problems.length) setOpsError(problems.join(" · "));
  }

  async function load() {
    if (DEMO) { setRole("owner"); setApps([]); setErr(null); setLoading(false); return; }
    try {
      const providers = await integrationsApi.providers();
      setRole(providers.role);
      if (providers.role === "owner" || providers.role === "admin") {
        const [oauthApps, st] = await Promise.all([
          apiCall<OauthApp[]>("/integrations/oauth-apps"),
          integrationsApi.status().catch(() => null),
        ]);
        setApps(oauthApps);
        if (st?.api_public_url) {
          setApiPublicUrl(st.api_public_url);
          setDraft((prev) =>
            prev.redirect_uri
              ? prev
              : { ...prev, redirect_uri: `${st.api_public_url}/api/v1/social/${CALLBACK_SEGMENT[prev.provider] ?? prev.provider}/callback` },
          );
        }
        await loadOps();
      }
      setErr(null);
    } catch (e) { setErr(e instanceof Error ? e.message : "Could not load the control center"); }
    finally { setLoading(false); }
  }
  useEffect(() => { load(); }, []);

  const invalid = touched && (!draft.client_id.trim() || !draft.client_secret.trim() || !draft.redirect_uri.trim());

  async function saveApp() {
    setTouched(true);
    if (!draft.client_id.trim() || !draft.client_secret.trim() || !draft.redirect_uri.trim()) return;
    setBusy(true); setErr(null); setNotice(null);
    try {
      await apiCall(`/integrations/oauth-apps/${draft.provider}`, {
        method: "PUT",
        body: JSON.stringify({
          client_id: draft.client_id.trim(),
          client_secret: draft.client_secret,
          redirect_uri: draft.redirect_uri.trim(),
          scopes: SCOPES[draft.provider] ?? [],
          enabled: true,
          status: "development",
        }),
      });
      setDraft({ provider: draft.provider, client_id: "", client_secret: "", redirect_uri: "" });
      setTouched(false);
      setNotice(`${draft.provider} OAuth app saved. The client secret is encrypted at rest.`);
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not save the OAuth app");
    } finally { setBusy(false); }
  }

  if (loading) return <Card><LoadingBlock label="Checking permissions…" /></Card>;
  if (err && !role) return <ErrorState message={err} action={<Button onClick={load}>Try again</Button>} />;

  if (role && role !== "owner" && role !== "admin") {
    return (
      <div className="owner-denied">
        <Card title="Owner access required">
          <p className="text-sm text-secondary" style={{ margin: 0 }}>
            Your account role is <code className="mono">{role}</code>. Ask the platform owner to grant
            owner access, or set <code className="mono">ac_profiles.role = 'owner'</code> for your user.
          </p>
        </Card>
      </div>
    );
  }

  return (
    <div className="owner">
      <div className="page-head">
        <div>
          <h1 className="page-title">Owner control center</h1>
          <p className="page-subtitle">
            Platform-wide OAuth applications, publishing policy and workspace limits. Client secrets
            are encrypted before they touch the database.
          </p>
        </div>
        <div className="page-head__actions">
          <Badge tone="info">role: {role}</Badge>
          <Button onClick={load}>Refresh</Button>
        </div>
      </div>

      {DEMO && (
        <div className="mb-4">
          <InlineNote>
            Preview mode: OAuth app configuration writes to the live backend. Role checks are
            enforced by the API, not by this page.
          </InlineNote>
        </div>
      )}
      <InlineError>{err}</InlineError>
      {notice && <div className="mb-4"><InlineNote>{notice}</InlineNote></div>}

      <Card title="Configured OAuth apps" description="One app per platform, shared by every customer workspace." padded={!apps.length ? true : false}>
        {apps.length === 0 ? (
          <EmptyState
            icon="⚙"
            title="No OAuth apps configured"
            description="Add the Google (YouTube) and Meta (Instagram) app credentials below to enable account connections."
          />
        ) : (
          <ul className="oauth-list">
            {apps.map((a) => (
              <li key={a.provider} className="oauth-row">
                <div className="oauth-row__head">
                  <strong className="oauth-row__name">{a.provider}</strong>
                  <StatusBadge status={a.status === "approved" ? "valid" : a.status === "disabled" ? "disabled" : "pending"} label={a.status} />
                </div>
                <dl className="oauth-row__meta">
                  <div><dt>Client ID</dt><dd className="mono">{a.client_id}</dd></div>
                  <div><dt>Redirect URI</dt><dd className="mono">{a.redirect_uri}</dd></div>
                  <div><dt>Scopes</dt><dd>{a.scopes.length} requested</dd></div>
                  <div><dt>Last verified</dt><dd>{a.last_verified_at ? new Date(a.last_verified_at).toLocaleString() : "never"}</dd></div>
                </dl>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card className="mt-4" title="Add or rotate an OAuth app" description="Rotating replaces the stored secret immediately; existing connections keep working until the platform rejects the old token.">
        <div className="oauth-form">
          <Field label="Platform" htmlFor="oa-provider">
            <select id="oa-provider" className="select" value={draft.provider}
              onChange={(e) => {
                const next = e.target.value;
                setDraft({
                  ...draft,
                  provider: next,
                  redirect_uri: apiPublicUrl
                    ? `${apiPublicUrl}/api/v1/social/${CALLBACK_SEGMENT[next] ?? next}/callback`
                    : draft.redirect_uri,
                });
              }}>
              <option value="youtube">YouTube (Google Cloud — Shorts upload)</option>
              <option value="google_drive">Google Drive (Google Cloud — read-only import)</option>
              <option value="instagram">Instagram (Meta app — Reels upload)</option>
            </select>
          </Field>
          <Field label="Client ID" htmlFor="oa-client" required>
            <input id="oa-client" className="input" autoComplete="off" value={draft.client_id}
              onChange={(e) => setDraft({ ...draft, client_id: e.target.value })} />
          </Field>
          <Field label="Client secret" htmlFor="oa-secret" required hint="Stored encrypted; it is never displayed again.">
            <input id="oa-secret" className="input" type="password" autoComplete="off" value={draft.client_secret}
              onChange={(e) => setDraft({ ...draft, client_secret: e.target.value })} />
          </Field>
          <Field label="Redirect URI" htmlFor="oa-redirect" required
            error={invalid && !draft.redirect_uri.trim() ? "Redirect URI is required." : null}
            hint={`Copy this exact URL into your OAuth provider console: ${apiPublicUrl || "https://your-api.onrender.com"}/api/v1/social/${CALLBACK_SEGMENT[draft.provider] ?? draft.provider}/callback`}>
            <input id="oa-redirect" className="input" autoComplete="off" value={draft.redirect_uri}
              onChange={(e) => setDraft({ ...draft, redirect_uri: e.target.value })} />
          </Field>
          <div className="oauth-form__foot">
            <InlineError>{invalid ? "Fill in every field before saving." : null}</InlineError>
            <Button variant="primary" onClick={saveApp} disabled={busy} loading={busy}>
              {busy ? "Saving…" : "Save OAuth app"}
            </Button>
          </div>
        </div>
      </Card>

      <Card
        className="mt-4"
        title="System health"
        description="Measured at request time — no cached or estimated values."
        actions={
          <div className="row gap-2 row--wrap">
            <Button
              size="sm"
              loading={tickBusy === "pub"}
              disabled={tickBusy !== null}
              onClick={async () => {
                setTickBusy("pub"); setOpsError(null); setNotice(null);
                try {
                  const r = await adminApi.runPublishingTick();
                  setNotice(`Publishing tick complete: released ${r.released}, uploaded/claimed ${r.claimed}, recovered ${r.recovered}.`);
                  await loadOps(search);
                } catch (e) {
                  setOpsError(e instanceof Error ? e.message : "Publishing tick failed");
                } finally { setTickBusy(null); }
              }}
            >
              Run publishing tick
            </Button>
            <Button
              size="sm"
              loading={tickBusy === "auto"}
              disabled={tickBusy !== null}
              onClick={async () => {
                setTickBusy("auto"); setOpsError(null); setNotice(null);
                try {
                  const r = await adminApi.runAutomationTick();
                  setNotice(`Automation tick complete: ${r.due} due, ${r.started.length} started, ${r.skipped.length} skipped.`);
                  await loadOps(search);
                } catch (e) {
                  setOpsError(e instanceof Error ? e.message : "Automation tick failed");
                } finally { setTickBusy(null); }
              }}
            >
              Run due automations
            </Button>
            <Button size="sm" onClick={() => loadOps(search)}>Refresh</Button>
          </div>
        }
      >
        <InlineError>{opsError}</InlineError>
        {!health ? (
          <p className="hint">Health data unavailable.</p>
        ) : (
          <>
            <div className="health-grid">
              <div className="health-cell">
                <span className="health-cell__label">FFmpeg Worker</span>
                <span className="health-cell__value">
                  <Badge
                    tone={
                      health.worker_status === "online"
                        ? "success"
                        : health.worker_status === "degraded"
                          ? "warning"
                          : "danger"
                    }
                  >
                    {health.worker_status === "online"
                      ? `Online (${health.active_workers ?? 1})`
                      : health.worker_status === "degraded"
                        ? `Degraded (${health.degraded_workers ?? 1})`
                        : "Offline"}
                  </Badge>
                </span>
              </div>
              <div className="health-cell">
                <span className="health-cell__label">Last heartbeat</span>
                <span className="health-cell__value">
                  {health.last_worker_heartbeat_at
                    ? new Date(health.last_worker_heartbeat_at).toLocaleString()
                    : "none yet"}
                </span>
              </div>
              <div className="health-cell">
                <span className="health-cell__label">Queue status</span>
                <span className="health-cell__value">
                  Postgres (<code className="mono">{health.queue_channel ?? "ac:jobs:new"}</code>)
                  {health.redis_configured
                    ? health.redis_connected ? " · Redis live" : " · Redis polling fallback"
                    : " · DB poll"}
                </span>
              </div>
              <div className="health-cell">
                <span className="health-cell__label">Database latency</span>
                <span className={`health-cell__value ${health.database_latency_ms > 800 ? "is-warn" : ""}`}>
                  {health.database_latency_ms} ms
                </span>
              </div>
              <div className="health-cell">
                <span className="health-cell__label">Queued jobs</span>
                <span className={`health-cell__value ${health.queued_jobs > 0 && health.worker_status !== "online" ? "is-warn" : ""}`}>
                  {health.queued_jobs}
                  {health.oldest_queued_seconds && health.oldest_queued_seconds >= 60
                    ? ` (oldest ${Math.floor(health.oldest_queued_seconds / 60)}m)`
                    : ""}
                </span>
              </div>
              <div className="health-cell">
                <span className="health-cell__label">Active jobs</span>
                <span className="health-cell__value">{health.processing_jobs}</span>
              </div>
              <div className="health-cell">
                <span className="health-cell__label">Completed jobs</span>
                <span className="health-cell__value">{health.completed_jobs ?? 0}</span>
              </div>
              <div className="health-cell">
                <span className="health-cell__label">Failed jobs</span>
                <span className={`health-cell__value ${(health.failed_jobs ?? 0) > 0 ? "is-warn" : ""}`}>
                  {health.failed_jobs ?? 0}
                </span>
              </div>
              <div className="health-cell">
                <span className="health-cell__label">Publishes due</span>
                <span className="health-cell__value">{health.due_publishing}</span>
              </div>
              <div className="health-cell">
                <span className="health-cell__label">Last job</span>
                <span className="health-cell__value">
                  {health.last_job_at ? new Date(health.last_job_at).toLocaleString() : "none yet"}
                </span>
              </div>
            </div>

            {health.last_worker_error && health.worker_status !== "online" && (
              <p className="hint mt-3" style={{ color: "var(--danger)" }}>
                Last worker error: {health.last_worker_error}
              </p>
            )}

            {health.workers && health.workers.length > 0 ? (
              <div className="mt-4" style={{ overflowX: "auto" }}>
                <table className="data-table" style={{ width: "100%", fontSize: "0.82rem" }}>
                  <thead>
                    <tr>
                      <th>Worker ID</th>
                      <th>Status</th>
                      <th>State</th>
                      <th>Current Job</th>
                      <th>FFmpeg</th>
                      <th>Queue</th>
                      <th>Storage</th>
                      <th>Done / Failed</th>
                      <th>Last Heartbeat</th>
                    </tr>
                  </thead>
                  <tbody>
                    {health.workers.map((w) => (
                      <tr key={w.worker_id}>
                        <td className="mono">{w.worker_id}</td>
                        <td>
                          <Badge tone={w.status === "online" ? "success" : w.status === "degraded" ? "warning" : "danger"}>
                            {w.status}
                          </Badge>
                        </td>
                        <td>{w.processing_status}</td>
                        <td className="mono">{w.current_job_id ? w.current_job_id.slice(0, 8) : "—"}</td>
                        <td>{w.ffmpeg_available ? "OK" : "Missing"}</td>
                        <td>{w.queue_connected ? "OK" : "Error"}</td>
                        <td>{w.storage_ready ? "OK" : "Error"}</td>
                        <td>{w.jobs_completed} / {w.jobs_failed}</td>
                        <td>{new Date(w.last_heartbeat_at).toLocaleString()}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="hint mt-3">
                No worker heartbeat recorded yet. Deploy the <code className="mono">ai-clipper-worker</code> Docker
                Background Worker on Render pointing to the same Supabase project to begin processing queued jobs.
              </p>
            )}
          </>
        )}
      </Card>

      <Card
        className="mt-4"
        title="Customers"
        description="Roles, plans, quotas and suspension. Changes take effect on the customer's next request."
        actions={
          <div className="owner-search">
            <input
              className="input" placeholder="Search display name" value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") loadOps(search); }}
              aria-label="Search customers"
            />
            <Button size="sm" onClick={() => loadOps(search)}>Search</Button>
          </div>
        }
      >
        {users.length === 0 ? (
          <p className="hint">No customers match.</p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Customer</th><th>Role</th><th>Plan</th><th>Projects</th>
                  <th>Failed jobs</th><th>Status</th><th aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {users.map((u) => (
                  <tr key={u.id}>
                    <td>
                      <div className="cell-strong">{u.display_name ?? "Unnamed"}</div>
                      <div className="cell-mono">{u.id.slice(0, 8)}</div>
                    </td>
                    <td>
                      <select
                        className="input input--sm" value={u.role} disabled={busyUser === u.id}
                        aria-label={`Role for ${u.display_name ?? u.id}`}
                        onChange={async (e) => {
                          setBusyUser(u.id);
                          try {
                            const updated = await adminApi.updateUser(u.id, { role: e.target.value as AdminUser["role"] });
                            setUsers((prev) => prev.map((x) => (x.id === u.id ? { ...x, role: updated.role } : x)));
                          } catch (err) {
                            setOpsError(err instanceof Error ? err.message : "Could not change the role");
                          } finally { setBusyUser(null); }
                        }}
                      >
                        <option value="user">user</option>
                        <option value="admin">admin</option>
                        <option value="owner">owner</option>
                      </select>
                    </td>
                    <td>
                      <select
                        className="input input--sm" value={u.plan_tier} disabled={busyUser === u.id}
                        aria-label={`Plan for ${u.display_name ?? u.id}`}
                        onChange={async (e) => {
                          setBusyUser(u.id);
                          try {
                            const updated = await adminApi.updateUser(u.id, { plan_tier: e.target.value });
                            setUsers((prev) => prev.map((x) => (x.id === u.id ? { ...x, plan_tier: updated.plan_tier } : x)));
                          } catch (err) {
                            setOpsError(err instanceof Error ? err.message : "Could not change the plan");
                          } finally { setBusyUser(null); }
                        }}
                      >
                        {["free", "starter", "pro", "team", "enterprise"].map((t) => (
                          <option key={t} value={t}>{t}</option>
                        ))}
                      </select>
                    </td>
                    <td className="mono">{u.projects}</td>
                    <td className="mono">{u.failed_jobs}</td>
                    <td>
                      <StatusBadge
                        status={u.suspended_at ? "failed" : "active"}
                        label={u.suspended_at ? "suspended" : "active"}
                      />
                    </td>
                    <td className="cell-actions">
                      <Button
                        size="sm" variant={u.suspended_at ? "secondary" : "danger"}
                        disabled={busyUser === u.id}
                        onClick={async () => {
                          setBusyUser(u.id);
                          try {
                            const reason = u.suspended_at ? undefined : window.prompt("Reason for suspension (shown to the customer):") ?? undefined;
                            if (!u.suspended_at && reason === undefined) { setBusyUser(null); return; }
                            const updated = await adminApi.suspend(u.id, !u.suspended_at, reason);
                            setUsers((prev) => prev.map((x) => (x.id === u.id
                              ? { ...x, suspended_at: updated.suspended_at, suspended_reason: updated.suspended_reason }
                              : x)));
                          } catch (err) {
                            setOpsError(err instanceof Error ? err.message : "Could not change suspension");
                          } finally { setBusyUser(null); }
                        }}
                      >
                        {u.suspended_at ? "Restore" : "Suspend"}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card
        className="mt-4"
        title="Recent jobs"
        description="Every job across all customers. Requeue puts a failed job back on the queue without touching its source."
      >
        {jobs.length === 0 ? (
          <p className="hint">No jobs yet.</p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr><th>Job</th><th>Kind</th><th>Status</th><th>Stage</th><th>Attempts</th><th>Created</th><th aria-label="Actions" /></tr>
              </thead>
              <tbody>
                {jobs.map((j) => (
                  <tr key={j.id}>
                    <td className="cell-mono">{j.id.slice(0, 8)}</td>
                    <td>{j.kind}</td>
                    <td><StatusBadge status={j.status} /></td>
                    <td className="cell-muted">{j.stage ?? "—"}</td>
                    <td className="mono">{j.attempts}/{j.max_attempts}</td>
                    <td className="cell-muted">{new Date(j.created_at).toLocaleString()}</td>
                    <td className="cell-actions">
                      {["failed", "cancelled", "stalled"].includes(j.status) && (
                        <Button
                          size="sm" variant="secondary" disabled={busyJob === j.id}
                          onClick={async () => {
                            setBusyJob(j.id);
                            try {
                              await adminApi.requeueJob(j.id);
                              await loadOps(search);
                            } catch (err) {
                              setOpsError(err instanceof Error ? err.message : "Could not requeue the job");
                            } finally { setBusyJob(null); }
                          }}
                        >
                          Requeue
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <div className="owner-grid mt-4">
        <Card title="Publishing queue" description="Scheduled and failed posts across all customers.">
          {publishing.length === 0 ? (
            <p className="hint">Nothing in the queue.</p>
          ) : (
            <ul className="policy">
              {publishing.slice(0, 8).map((p) => (
                <li key={p.id}>
                  <span>
                    <code className="mono">{p.platform}</code>{" "}
                    <span className="cell-muted">{p.scheduled_at ? new Date(p.scheduled_at).toLocaleString() : "no schedule"}</span>
                  </span>
                  <StatusBadge status={p.status} />
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card title="Audit log" description="The 25 most recent privileged actions.">
          {auditRows.length === 0 ? (
            <p className="hint">No audit entries yet.</p>
          ) : (
            <ul className="policy">
              {auditRows.map((a) => (
                <li key={a.id}>
                  <span className="mono">{a.action}</span>
                  <span className="cell-muted">{new Date(a.created_at).toLocaleTimeString()}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      <div className="owner-grid mt-4">
        <Card title="Publishing policy">
          <ul className="policy">
            <li><span>Manual approval</span><Badge tone="success">Default</Badge></li>
            <li><span>Auto-publish</span><Badge tone="neutral">Opt-in per account</Badge></li>
            <li><span>Platforms</span><Badge tone="neutral">YouTube · Instagram</Badge></li>
            <li><span>Browser automation</span><Badge tone="neutral">Never used</Badge></li>
          </ul>
        </Card>
        <Card title="Granting BYOK to a customer">
          <p className="text-sm text-secondary" style={{ margin: 0, lineHeight: 1.6 }}>
            Set <code className="mono">byok_allowed = true</code> on that customer's{" "}
            <code className="mono">ac_profiles</code> row. Credential priority is: the user's own
            verified key → the platform key → a clear configuration error. A job records which
            source it used, never the secret.
          </p>
        </Card>
      </div>
    </div>
  );
}
