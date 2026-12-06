import { useEffect, useState } from "react";
import { integrationsApi, type ProviderInfo } from "../services/integrations";
import { Button, Card, ErrorNote, Field, Pill, input } from "../components/ui";

export default function ApiIntegrations() {
  const [data, setData] = useState<{ role: string; byok_allowed: boolean; providers: ProviderInfo[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);

  async function load() {
    try { setData(await integrationsApi.providers()); setErr(null); }
    catch (e) { setErr(e instanceof Error ? e.message : "Could not load integrations"); }
  }
  useEffect(() => { load(); }, []);

  const isOwner = data?.role === "owner" || data?.role === "admin";

  async function save(provider: string, personal: boolean) {
    const key = (draft[provider] ?? "").trim();
    if (key.length < 20) { setErr("That does not look like a valid API key."); return; }
    setBusy(provider); setErr(null);
    try {
      personal
        ? await integrationsApi.addPersonalKey(provider, key)
        : await integrationsApi.addPlatformKey(provider, key);
      setDraft((d) => ({ ...d, [provider]: "" }));
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not save the key");
    } finally { setBusy(null); }
  }

  return (
    <div style={{ maxWidth: 860 }}>
      <h1 style={{ margin: 0, fontSize: 30, letterSpacing: "-0.03em" }}>API integrations</h1>
      <p style={{ color: "var(--muted)", margin: "6px 0 20px" }}>
        Keys are verified against the provider before they are saved, encrypted with AES-256-GCM,
        and never returned to the browser again — you only ever see a masked hint.
      </p>

      <ErrorNote>{err}</ErrorNote>

      {!data ? (
        <p style={{ color: "var(--muted)" }}>Loading…</p>
      ) : (
        <div style={{ display: "grid", gap: 14, marginTop: 16 }}>
          {data.providers.map((p) => {
            const cred = isOwner ? p.platform_credential : p.user_credential;
            return (
              <Card key={p.provider} style={{ display: "grid", gap: 12 }}>
                <div style={{ display: "flex", justifyContent: "space-between", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
                  <div>
                    <strong style={{ fontSize: 15 }}>{p.label}</strong>
                    <div style={{ color: "var(--muted)", fontSize: 12.5 }}>{p.use}</div>
                  </div>
                  <Pill tone={cred?.status === "valid" ? "ok" : cred ? "bad" : "default"}>
                    {cred?.status === "valid" ? "connected" : cred ? cred.status : "not configured"}
                  </Pill>
                </div>

                {cred && (
                  <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap", fontSize: 12.5, color: "var(--muted)" }}>
                    <code style={{ background: "#0b0d12", padding: "4px 8px", borderRadius: 6 }}>{cred.masked_hint}</code>
                    <span>verified {cred.last_verified_at ? new Date(cred.last_verified_at).toLocaleString() : "never"}</span>
                    <Button kind="ghost" disabled={busy === cred.id}
                      onClick={async () => { setBusy(cred.id); await integrationsApi.verify(cred.id); await load(); setBusy(null); }}>
                      Re-test
                    </Button>
                    <Button kind="danger" onClick={async () => { await integrationsApi.remove(cred.id); await load(); }}>Delete</Button>
                  </div>
                )}

                {(isOwner || data.byok_allowed) && (
                  <div style={{ display: "flex", gap: 8, alignItems: "flex-end", flexWrap: "wrap" }}>
                    <div style={{ flex: 1, minWidth: 220 }}>
                      <Field label={isOwner ? "Platform key" : "Your own key"} hint={isOwner ? "Used for every customer unless they add their own." : "Charged to your provider account."}>
                        <input style={input} type="password" autoComplete="off" placeholder="paste the key…"
                          value={draft[p.provider] ?? ""}
                          onChange={(e) => setDraft((d) => ({ ...d, [p.provider]: e.target.value }))} />
                      </Field>
                    </div>
                    <Button disabled={busy === p.provider} onClick={() => save(p.provider, !isOwner)}>
                      {busy === p.provider ? "Verifying…" : "Save & verify"}
                    </Button>
                  </div>
                )}
                {!isOwner && !data.byok_allowed && (
                  <p style={{ margin: 0, fontSize: 12.5, color: "var(--muted)" }}>
                    This workspace uses the platform's shared credentials. Personal keys are disabled by the owner.
                  </p>
                )}
                <a href={p.doc} target="_blank" rel="noreferrer" style={{ fontSize: 12 }}>Get a {p.label} key →</a>
              </Card>
            );
          })}
          {!isOwner && (
            <Card>
              <strong style={{ fontSize: 14 }}>Owner note</strong>
              <p style={{ margin: "6px 0 0", color: "var(--muted)", fontSize: 13 }}>
                Platform-wide keys and OAuth app configuration live in the Owner Control Center.
                To grant a user BYOK, an owner sets <code>ac_profiles.byok_allowed = true</code> for them.
              </p>
            </Card>
          )}
        </div>
      )}
    </div>
  );
}
