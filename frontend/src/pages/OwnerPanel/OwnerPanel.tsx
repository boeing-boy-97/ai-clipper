import { useEffect, useState } from "react";
import { apiCall, DEMO } from "../../services/api";
import { integrationsApi } from "../../services/integrations";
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
  const [busy, setBusy] = useState(false);
  const [touched, setTouched] = useState(false);

  async function load() {
    if (DEMO) { setRole("owner"); setApps([]); setErr(null); setLoading(false); return; }
    try {
      const providers = await integrationsApi.providers();
      setRole(providers.role);
      if (providers.role === "owner" || providers.role === "admin") {
        setApps(await apiCall<OauthApp[]>("/integrations/oauth-apps"));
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
              onChange={(e) => setDraft({ ...draft, provider: e.target.value })}>
              <option value="youtube">YouTube (Google Cloud)</option>
              <option value="instagram">Instagram (Meta app)</option>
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
            hint={`Must match the platform console exactly, e.g. https://api.yourdomain.com/api/v1/social/${draft.provider}/callback`}>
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
