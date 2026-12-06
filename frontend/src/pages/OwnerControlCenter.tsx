import { useEffect, useState } from "react";
import { apiCall } from "../services/api";
import { integrationsApi } from "../services/integrations";
import { Button, Card, ErrorNote, Field, Pill, input } from "../components/ui";

type OauthApp = {
  provider: string; client_id: string; redirect_uri: string;
  scopes: string[]; enabled: boolean; status: string; last_verified_at: string | null;
};

/**
 * Owner-only. Roles are enforced by the API (ac_profiles.role), never by hiding UI —
 * this page also refuses to render anything useful if the API says you are not an owner.
 */
export default function OwnerControlCenter() {
  const [role, setRole] = useState<string | null>(null);
  const [apps, setApps] = useState<OauthApp[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [draft, setDraft] = useState({ provider: "youtube", client_id: "", client_secret: "", redirect_uri: "" });
  const [busy, setBusy] = useState(false);

  async function load() {
    try {
      const providers = await integrationsApi.providers();
      setRole(providers.role);
      if (providers.role === "owner" || providers.role === "admin") {
        setApps(await apiCall<OauthApp[]>("/integrations/oauth-apps"));
      }
    } catch (e) { setErr(e instanceof Error ? e.message : "Could not load"); }
  }
  useEffect(() => { load(); }, []);

  async function saveApp() {
    setBusy(true); setErr(null);
    try {
      await apiCall(`/integrations/oauth-apps/${draft.provider}`, {
        method: "PUT",
        body: JSON.stringify({
          client_id: draft.client_id,
          client_secret: draft.client_secret,
          redirect_uri: draft.redirect_uri,
          scopes: draft.provider === "youtube"
            ? ["https://www.googleapis.com/auth/youtube.upload", "https://www.googleapis.com/auth/youtube.readonly"]
            : ["instagram_basic", "instagram_content_publish", "pages_show_list", "pages_read_engagement", "business_management"],
          enabled: true,
          status: "development",
        }),
      });
      setDraft({ provider: draft.provider, client_id: "", client_secret: "", redirect_uri: "" });
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not save the OAuth app");
    } finally { setBusy(false); }
  }

  if (role && role !== "owner" && role !== "admin") {
    return (
      <Card>
        <strong>Owner access required</strong>
        <p style={{ color: "var(--muted)", fontSize: 13, marginBottom: 0 }}>
          Your account role is <code>{role}</code>. Ask the platform owner to grant owner access, or set{" "}
          <code>ac_profiles.role = 'owner'</code> for your user in Supabase.
        </p>
      </Card>
    );
  }

  return (
    <div style={{ maxWidth: 820 }}>
      <h1 style={{ margin: 0, fontSize: 30, letterSpacing: "-0.03em" }}>Owner control center</h1>
      <p style={{ color: "var(--muted)", margin: "6px 0 20px" }}>
        Platform-wide OAuth applications. Client secrets are encrypted before they touch the database.
      </p>
      <ErrorNote>{err}</ErrorNote>

      <Card style={{ display: "grid", gap: 12, marginTop: 14 }}>
        <strong style={{ fontSize: 14 }}>Configured OAuth apps</strong>
        {apps.length === 0 ? (
          <p style={{ color: "var(--muted)", fontSize: 13, margin: 0 }}>None yet. Add Google and Meta credentials below.</p>
        ) : (
          apps.map((a) => (
            <div key={a.provider} style={{ border: "1px solid var(--border)", borderRadius: 10, padding: 10, display: "grid", gap: 4 }}>
              <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                <strong style={{ fontSize: 13.5 }}>{a.provider}</strong>
                <Pill tone={a.status === "approved" ? "ok" : a.status === "disabled" ? "bad" : "warn"}>{a.status}</Pill>
              </div>
              <div style={{ fontSize: 11.5, color: "var(--muted)", wordBreak: "break-all" }}>client: {a.client_id}</div>
              <div style={{ fontSize: 11.5, color: "var(--muted)", wordBreak: "break-all" }}>redirect: {a.redirect_uri}</div>
              <div style={{ fontSize: 11.5, color: "var(--muted)" }}>{a.scopes.length} scopes requested</div>
            </div>
          ))
        )}
      </Card>

      <Card style={{ display: "grid", gap: 12, marginTop: 14 }}>
        <strong style={{ fontSize: 14 }}>Add / rotate an OAuth app</strong>
        <Field label="Platform">
          <select style={input} value={draft.provider} onChange={(e) => setDraft({ ...draft, provider: e.target.value })}>
            <option value="youtube">YouTube (Google Cloud)</option>
            <option value="instagram">Instagram (Meta app)</option>
          </select>
        </Field>
        <Field label="Client ID"><input style={input} value={draft.client_id} onChange={(e) => setDraft({ ...draft, client_id: e.target.value })} /></Field>
        <Field label="Client secret"><input style={input} type="password" autoComplete="off" value={draft.client_secret} onChange={(e) => setDraft({ ...draft, client_secret: e.target.value })} /></Field>
        <Field label="Redirect URI" hint={`Must match the platform console exactly, e.g. https://api.yourdomain.com/api/v1/social/${draft.provider}/callback`}>
          <input style={input} value={draft.redirect_uri} onChange={(e) => setDraft({ ...draft, redirect_uri: e.target.value })} />
        </Field>
        <Button onClick={saveApp} disabled={busy || !draft.client_id || !draft.client_secret || !draft.redirect_uri}>
          {busy ? "Saving…" : "Save OAuth app"}
        </Button>
      </Card>

      <Card style={{ marginTop: 14 }}>
        <strong style={{ fontSize: 13.5 }}>Granting BYOK to a customer</strong>
        <p style={{ margin: "6px 0 0", color: "var(--muted)", fontSize: 12.5, lineHeight: 1.6 }}>
          Set <code>byok_allowed = true</code> on that customer's <code>ac_profiles</code> row. Credential priority is:
          the user's own verified key → the platform key → a clear "configure this integration" error. A job records
          which source it used, never the secret.
        </p>
      </Card>
    </div>
  );
}
