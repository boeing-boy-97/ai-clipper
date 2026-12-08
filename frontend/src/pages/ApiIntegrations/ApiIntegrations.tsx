import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import {
  developerApi,
  integrationsApi,
  type Credential,
  type DeveloperApiKey,
  type DeveloperWebhook,
  type PipelineStatus,
  type ProviderInfo,
  type WebhookEventName,
} from "../../services/integrations";
import { DEMO } from "../../services/api";
import { Card } from "../../components/layout/Card";
import { Button } from "../../components/forms/Button";
import { Field } from "../../components/forms/Field";
import { Badge, StatusBadge } from "../../components/feedback/StatusBadge";
import { ErrorState, InlineError, InlineNote, LoadingBlock } from "../../components/feedback/States";
import "./ApiIntegrations.css";

type Data = { role: string; byok_allowed: boolean; providers: ProviderInfo[] };

export default function ApiIntegrations() {
  const [data, setData] = useState<Data | null>(null);
  const [status, setStatus] = useState<PipelineStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [apiKeys, setApiKeys] = useState<DeveloperApiKey[]>([]);
  const [webhooks, setWebhooks] = useState<DeveloperWebhook[]>([]);
  const [newKeyName, setNewKeyName] = useState("");
  const [newKeyReadOnly, setNewKeyReadOnly] = useState(false);
  const [createdKeyOnce, setCreatedKeyOnce] = useState<string | null>(null);
  const [newHookName, setNewHookName] = useState("");
  const [newHookUrl, setNewHookUrl] = useState("");
  const [createdSecretOnce, setCreatedSecretOnce] = useState<string | null>(null);

  async function load() {
    if (DEMO) { setData({ role: "user", byok_allowed: false, providers: [] }); setStatus(null); setErr(null); setLoading(false); return; }
    try {
      const [prov, st, keys, hooks] = await Promise.all([
        integrationsApi.providers(),
        integrationsApi.status().catch(() => null),
        developerApi.listApiKeys().catch(() => []),
        developerApi.listWebhooks().catch(() => []),
      ]);
      setData(prov);
      setStatus(st);
      setApiKeys(keys);
      setWebhooks(hooks);
      setErr(null);
    }
    catch (e) { setErr(e instanceof Error ? e.message : "Could not load integrations"); }
    finally { setLoading(false); }
  }
  useEffect(() => { load(); }, []);

  const isOwner = data?.role === "owner" || data?.role === "admin";

  async function save(provider: string, personal: boolean) {
    const key = (draft[provider] ?? "").trim();
    setTouched((t) => ({ ...t, [provider]: true }));
    if (key.length < 20) return;
    setBusy(provider); setErr(null); setNotice(null);
    try {
      personal
        ? await integrationsApi.addPersonalKey(provider, key)
        : await integrationsApi.addPlatformKey(provider, key);
      setDraft((d) => ({ ...d, [provider]: "" }));
      setTouched((t) => ({ ...t, [provider]: false }));
      setNotice(`${provider} key saved and verified.`);
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not save the key");
    } finally { setBusy(null); }
  }

  async function verify(cred: Credential) {
    setBusy(cred.id); setErr(null); setNotice(null);
    try {
      const r = await integrationsApi.verify(cred.id);
      setNotice(r.ok ? `${cred.provider} credential verified.` : `${cred.provider} verification failed${r.errorCode ? ` (${r.errorCode})` : ""}.`);
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Verification failed");
    } finally { setBusy(null); }
  }

  async function remove(cred: Credential) {
    if (!confirm(`Delete the ${cred.provider} credential? Jobs will fall back to the next credential source.`)) return;
    setBusy(cred.id); setErr(null);
    try { await integrationsApi.remove(cred.id); await load(); }
    catch (e) { setErr(e instanceof Error ? e.message : "Could not delete the credential"); }
    finally { setBusy(null); }
  }

  async function handleCreateApiKey() {
    const name = newKeyName.trim();
    if (!name) return;
    setBusy("create-api-key"); setErr(null); setCreatedKeyOnce(null);
    try {
      const created = await developerApi.createApiKey({
        name,
        scopes: newKeyReadOnly ? ["read"] : ["read", "write"],
      });
      setNewKeyName("");
      if (created.api_key) setCreatedKeyOnce(created.api_key);
      setNotice(`API key "${created.name}" created. Copy it now — it will never be shown again.`);
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not create API key");
    } finally { setBusy(null); }
  }

  async function handleRevokeApiKey(key: DeveloperApiKey) {
    if (!confirm(`Revoke API key "${key.name}" (${key.key_prefix}…)? Existing automation calls using it will immediately receive HTTP 401.`)) return;
    setBusy(key.id); setErr(null);
    try {
      await developerApi.revokeApiKey(key.id);
      setNotice(`Revoked API key "${key.name}".`);
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not revoke API key");
    } finally { setBusy(null); }
  }

  async function handleCreateWebhook() {
    const name = newHookName.trim();
    const url = newHookUrl.trim();
    if (!name || !url) return;
    setBusy("create-webhook"); setErr(null); setCreatedSecretOnce(null);
    try {
      const events: WebhookEventName[] = ["job.completed", "job.failed", "clip.rendered", "publish.completed"];
      const created = await developerApi.createWebhook({ name, url, events });
      setNewHookName(""); setNewHookUrl("");
      if (created.signing_secret) setCreatedSecretOnce(created.signing_secret);
      setNotice(`Webhook "${created.name}" registered. Copy its HMAC signing secret now.`);
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not register webhook");
    } finally { setBusy(null); }
  }

  async function handleTestWebhook(hook: DeveloperWebhook) {
    setBusy(hook.id); setErr(null); setNotice(null);
    try {
      const r = await developerApi.testWebhook(hook.id);
      setNotice(
        r.ok
          ? `Test webhook delivered to "${hook.name}" (HTTP ${r.status_code}, ${r.duration_ms}ms).`
          : `Test webhook to "${hook.name}" failed: ${r.error ?? `HTTP ${r.status_code}`}`,
      );
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not send test webhook");
    } finally { setBusy(null); }
  }

  async function handleToggleWebhook(hook: DeveloperWebhook) {
    setBusy(hook.id); setErr(null);
    try {
      await developerApi.updateWebhook(hook.id, { enabled: !hook.enabled });
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not update webhook");
    } finally { setBusy(null); }
  }

  async function handleDeleteWebhook(hook: DeveloperWebhook) {
    if (!confirm(`Delete webhook "${hook.name}"?`)) return;
    setBusy(hook.id); setErr(null);
    try {
      await developerApi.deleteWebhook(hook.id);
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not delete webhook");
    } finally { setBusy(null); }
  }

  return (
    <div className="integrations">
      <div className="page-head">
        <div>
          <h1 className="page-title">AI settings &amp; API integrations</h1>
          <p className="page-subtitle">
            Provider keys are verified against the provider before they are stored, encrypted with
            AES-256-GCM, and never returned to the browser — you only ever see a masked hint.
          </p>
        </div>
        <div className="page-head__actions">
          <Button onClick={load}>Refresh</Button>
        </div>
      </div>

      {DEMO && (
        <div className="mb-4">
          <InlineNote>
            Preview mode: provider credentials are managed by the live backend. Keys are verified,
            encrypted at rest and never returned to the browser.
          </InlineNote>
        </div>
      )}
      <InlineError>{err}</InlineError>
      {notice && <div className="mb-4"><InlineNote>{notice}</InlineNote></div>}

      {loading ? <Card><LoadingBlock label="Loading providers…" /></Card>
        : DEMO ? (
          <Card title="No providers to show in preview mode">
            <p className="text-sm text-secondary" style={{ margin: 0 }}>
              Run the app against the backend to add, test and rotate OpenAI, Gemini, Groq and
              Anthropic keys.
            </p>
          </Card>
        ) : !data ? <ErrorState message={err ?? "Could not load integrations"} action={<Button onClick={load}>Try again</Button>} />
        : (
          <>
            {status && (
              <Card
                className="mb-4"
                title="End-to-end pipeline checklist"
                description="Live configuration checks returned by the backend API (no secrets exposed)."
              >
                <ol className="priority">
                  <li>
                    <span className="priority__n">1</span>
                    <span>
                      <strong>Storage:</strong> <code className="mono">{status.storage_driver}</code> ({status.storage_bucket}){" "}
                      <Badge tone="success">configured</Badge>
                    </span>
                  </li>
                  <li>
                    <span className="priority__n">2</span>
                    <span>
                      <strong>AI Transcription (Groq or OpenAI):</strong>{" "}
                      <Badge tone={status.ai.groq || status.ai.openai ? "success" : "danger"}>
                        {status.ai.groq ? "Groq ready" : status.ai.openai ? "OpenAI ready" : "missing key"}
                      </Badge>
                    </span>
                  </li>
                  <li>
                    <span className="priority__n">3</span>
                    <span>
                      <strong>AI Moment Detection &amp; Copy (Gemini):</strong>{" "}
                      <Badge tone={status.ai.gemini ? "success" : "warning"}>
                        {status.ai.gemini ? "Gemini ready" : "missing (heuristic fallback)"}
                      </Badge>
                    </span>
                  </li>
                  <li>
                    <span className="priority__n">4</span>
                    <span>
                      <strong>YouTube URL Import:</strong>{" "}
                      <Badge tone={status.youtube_download_enabled ? "success" : "warning"}>
                        {status.youtube_download_enabled ? "enabled" : "disabled (set YOUTUBE_DOWNLOAD_ENABLED=true)"}
                      </Badge>
                    </span>
                  </li>
                  <li>
                    <span className="priority__n">5</span>
                    <span>
                      <strong>YouTube OAuth App:</strong>{" "}
                      <Badge tone={status.oauth.youtube ? "success" : "danger"}>
                        {status.oauth.youtube ? "configured" : "missing — add in Owner panel or Render env"}
                      </Badge>{" "}
                      {isOwner && !status.oauth.youtube && <Link to="/owner">Configure →</Link>}
                    </span>
                  </li>
                  <li>
                    <span className="priority__n">6</span>
                    <span>
                      <strong>Connected YouTube channel:</strong>{" "}
                      <Badge tone={status.connected_accounts.youtube > 0 ? "success" : "neutral"}>
                        {status.connected_accounts.youtube > 0
                          ? `${status.connected_accounts.youtube} connected`
                          : "none yet"}
                      </Badge>{" "}
                      <Link to="/social-accounts">Manage →</Link>
                    </span>
                  </li>
                  <li>
                    <span className="priority__n">7</span>
                    <span>
                      <strong>FFmpeg Media Worker:</strong>{" "}
                      <Badge
                        tone={
                          status.worker.status === "online" || (status.worker.online === true)
                            ? "success"
                            : status.worker.status === "degraded"
                              ? "warning"
                              : status.worker.seen
                                ? "danger"
                                : "warning"
                        }
                      >
                        {status.worker.status === "online"
                          ? `online (${status.worker.active_workers ?? 1}) · heartbeat ${new Date(status.worker.last_heartbeat_at!).toLocaleString()}`
                          : status.worker.status === "degraded"
                            ? `degraded${status.worker.last_error ? ` — ${status.worker.last_error}` : " — check FFmpeg/DB/storage"}`
                            : status.worker.seen
                              ? `offline · last heartbeat ${new Date(status.worker.last_heartbeat_at!).toLocaleString()}`
                              : "no heartbeat yet — deploy ai-clipper-worker"}
                      </Badge>{" "}
                      {isOwner && <Link to="/owner">Monitor →</Link>}
                    </span>
                  </li>
                </ol>
              </Card>
            )}

            <Card className="mb-4" title="Credential priority" description="How the pipeline picks a provider key for each job.">
              <ol className="priority">
                <li><span className="priority__n">1</span> A verified key the user added themselves (BYOK), if enabled for the workspace.</li>
                <li><span className="priority__n">2</span> The platform-owner key configured below.</li>
                <li><span className="priority__n">3</span> Stop with a clear “configure this integration” error — no silent fallback.</li>
              </ol>
            </Card>

            <div className="providers">
              {data.providers.map((p) => {
                const cred = isOwner ? p.platform_credential : p.user_credential;
                const value = draft[p.provider] ?? "";
                const invalid = touched[p.provider] && value.trim().length > 0 && value.trim().length < 20;
                return (
                  <Card
                    key={p.provider}
                    title={p.label}
                    description={p.use}
                    actions={<StatusBadge status={cred?.status ?? "disabled"} label={cred ? cred.status : "not configured"} />}
                  >
                    {cred ? (
                      <div className="cred">
                        <div className="cred__masked mono">{cred.masked_hint}</div>
                        <div className="cred__meta">
                          <span>Scope: {cred.scope === "platform_owner" ? "platform-wide" : "personal"}</span>
                          <span>Enabled: {cred.enabled ? "yes" : "no"}</span>
                          <span>Verified: {cred.last_verified_at ? new Date(cred.last_verified_at).toLocaleString() : "never"}</span>
                        </div>
                        {cred.last_error_code && <p className="cred__err">Last error: {cred.last_error_code}</p>}
                        <div className="row gap-2 row--wrap">
                          <Button size="sm" onClick={() => verify(cred)} loading={busy === cred.id}>Re-test key</Button>
                          <Button size="sm" variant="danger" onClick={() => remove(cred)} disabled={busy === cred.id}>Delete key</Button>
                        </div>
                      </div>
                    ) : (
                      <InlineNote tone="warning">
                        No key configured. Jobs that need {p.label} will fail with a configuration error
                        until one is added.
                      </InlineNote>
                    )}

                    {(isOwner || data.byok_allowed) ? (
                      <div className="cred__form">
                        <Field
                          label={isOwner ? "Platform key" : "Your own key"}
                          htmlFor={`key-${p.provider}`}
                          required
                          error={invalid ? "Keys are 20 characters or longer." : null}
                          hint={isOwner ? "Used for every customer unless they add their own." : "Billed to your own provider account."}
                        >
                          <input
                            id={`key-${p.provider}`}
                            className="input"
                            type="password"
                            autoComplete="off"
                            placeholder="Paste the key…"
                            value={value}
                            onChange={(e) => setDraft((d) => ({ ...d, [p.provider]: e.target.value }))}
                          />
                        </Field>
                        <Button variant="primary" disabled={busy === p.provider || value.trim().length < 20}
                          loading={busy === p.provider} onClick={() => save(p.provider, !isOwner)}>
                          Save & verify
                        </Button>
                      </div>
                    ) : (
                      <p className="hint">This workspace uses the platform's shared credentials. Personal keys are disabled by the owner.</p>
                    )}

                    <a className="cred__doc" href={p.doc} target="_blank" rel="noreferrer">Get a {p.label} key →</a>
                  </Card>
                );
              })}
            </div>

            <Card
              className="mt-4"
              title="Developer REST API keys"
              description="Scoped cf_live_* keys for external automation (Zapier, n8n, scripts). Only SHA-256 hashes are stored."
            >
              {createdKeyOnce && (
                <div className="mb-4">
                  <InlineNote tone="warning">
                    <strong>Copy your new API key now (shown once):</strong>{" "}
                    <code className="mono">{createdKeyOnce}</code>{" "}
                    <Button size="sm" onClick={() => void navigator.clipboard?.writeText(createdKeyOnce)}>
                      Copy
                    </Button>
                  </InlineNote>
                </div>
              )}
              <div className="row gap-2 row--wrap mb-4">
                <input
                  className="input"
                  style={{ minWidth: 220, flex: 1 }}
                  placeholder="Key label (e.g. n8n automation)"
                  value={newKeyName}
                  maxLength={80}
                  onChange={(e) => setNewKeyName(e.target.value)}
                />
                <label className="row gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={newKeyReadOnly}
                    onChange={(e) => setNewKeyReadOnly(e.target.checked)}
                  />
                  <span>Read-only</span>
                </label>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!newKeyName.trim() || busy === "create-api-key"}
                  loading={busy === "create-api-key"}
                  onClick={handleCreateApiKey}
                >
                  Create API key
                </Button>
              </div>
              {apiKeys.length === 0 ? (
                <p className="hint">No API keys created yet. Send keys via <code>x-api-key</code> or <code>Authorization: Bearer cf_live_…</code>.</p>
              ) : (
                <ul className="priority">
                  {apiKeys.map((k) => (
                    <li key={k.id} className="row row--between row--wrap gap-2">
                      <span>
                        <strong>{k.name}</strong> · <code className="mono">{k.key_prefix}…</code>{" "}
                        <Badge tone={k.revoked_at ? "neutral" : "success"}>
                          {k.revoked_at ? "revoked" : k.scopes.join(", ")}
                        </Badge>{" "}
                        <span className="hint">
                          {k.last_used_at ? `last used ${new Date(k.last_used_at).toLocaleString()}` : "never used"}
                        </span>
                      </span>
                      {!k.revoked_at && (
                        <Button size="sm" variant="danger" loading={busy === k.id} onClick={() => handleRevokeApiKey(k)}>
                          Revoke
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </Card>

            <Card
              className="mt-4"
              title="Outbound webhooks"
              description="HMAC-SHA256 signed HTTPS callbacks on job.completed, job.failed, clip.rendered, and publish.completed."
            >
              {createdSecretOnce && (
                <div className="mb-4">
                  <InlineNote tone="warning">
                    <strong>Webhook signing secret (shown once):</strong>{" "}
                    <code className="mono">{createdSecretOnce}</code>{" "}
                    <Button size="sm" onClick={() => void navigator.clipboard?.writeText(createdSecretOnce)}>
                      Copy
                    </Button>
                  </InlineNote>
                </div>
              )}
              <div className="row gap-2 row--wrap mb-4">
                <input
                  className="input"
                  style={{ minWidth: 160 }}
                  placeholder="Webhook name"
                  value={newHookName}
                  maxLength={80}
                  onChange={(e) => setNewHookName(e.target.value)}
                />
                <input
                  className="input"
                  style={{ minWidth: 260, flex: 1 }}
                  placeholder="https://your-service.example.com/webhooks/clipforge"
                  value={newHookUrl}
                  onChange={(e) => setNewHookUrl(e.target.value)}
                />
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!newHookName.trim() || !newHookUrl.trim() || busy === "create-webhook"}
                  loading={busy === "create-webhook"}
                  onClick={handleCreateWebhook}
                >
                  Add webhook
                </Button>
              </div>
              {webhooks.length === 0 ? (
                <p className="hint">No webhooks configured yet. Verify <code>x-clipforge-signature</code> (<code>t=unix,v1=hmac_sha256</code>).</p>
              ) : (
                <ul className="priority">
                  {webhooks.map((h) => (
                    <li key={h.id} className="row row--between row--wrap gap-2">
                      <span>
                        <strong>{h.name}</strong> · <code className="mono">{h.url}</code>{" "}
                        <Badge tone={h.enabled ? (h.failure_count > 0 ? "warning" : "success") : "neutral"}>
                          {h.enabled ? (h.last_status_code ? `HTTP ${h.last_status_code}` : "active") : "paused"}
                        </Badge>
                      </span>
                      <div className="row gap-2">
                        <Button size="sm" loading={busy === h.id} onClick={() => handleTestWebhook(h)}>Test ping</Button>
                        <Button size="sm" variant="secondary" disabled={busy === h.id} onClick={() => handleToggleWebhook(h)}>
                          {h.enabled ? "Pause" : "Resume"}
                        </Button>
                        <Button size="sm" variant="danger" disabled={busy === h.id} onClick={() => handleDeleteWebhook(h)}>
                          Delete
                        </Button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </Card>

            <Card
              className="mt-4"
              title="Connect an AI Agent (MCP Server)"
              description="Use ClipForgeAI inside Claude Desktop, ChatGPT, Cursor, or n8n via Streamable-HTTP or local Stdio Model Context Protocol (JSON-RPC 2.0)."
              actions={
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    const rawBase = (import.meta.env.VITE_API_BASE_URL as string | undefined)?.trim().replace(/\/+$/, "") || window.location.origin;
                    const mcpOrigin = rawBase.replace(/\/api\/v1$/i, "");
                    const snippet = JSON.stringify(
                      {
                        mcpServers: {
                          clipforgeai: {
                            url: `${mcpOrigin}/mcp`,
                            headers: { Authorization: "Bearer YOUR_CF_LIVE_API_KEY" },
                          },
                        },
                      },
                      null,
                      2,
                    );
                    void navigator.clipboard?.writeText(snippet);
                  }}
                >
                  Copy MCP JSON
                </Button>
              }
            >
              <p className="text-sm text-secondary" style={{ marginTop: 0 }}>
                Endpoint:{" "}
                <code className="mono">
                  {((import.meta.env.VITE_API_BASE_URL as string | undefined)?.trim().replace(/\/+$/, "").replace(/\/api\/v1$/i, "") || "") + "/mcp"}
                </code>{" "}
                · Authenticate with any scoped <code className="mono">cf_live_*</code> API key created above (read-only keys work for read tools!).
              </p>
              <p className="hint" style={{ marginBottom: 8 }}>
                <strong>16 agent tools exposed:</strong>{" "}
                <code>list_projects</code>, <code>create_project</code>, <code>get_project</code>, <code>list_jobs</code>, <code>get_job</code>,{" "}
                <code>retry_job</code>, <code>cancel_job</code>, <code>list_clips</code>, <code>get_clip</code>,{" "}
                <code>export_clip_captions</code>, <code>translate_clip_captions</code>, <code>auto_trim_clip_silences</code>,{" "}
                <code>generate_studio_titles</code>, <code>generate_studio_chapters</code>,{" "}
                <code>generate_studio_description</code>, <code>schedule_week_batch</code>.
              </p>
              <pre
                className="mono"
                style={{
                  fontSize: "12px",
                  padding: "12px",
                  borderRadius: "8px",
                  background: "var(--surface-alt, #f6f3ec)",
                  border: "1px solid var(--border)",
                  overflowX: "auto",
                  margin: 0,
                }}
              >{`{
  "mcpServers": {
    "clipforgeai": {
      "url": "${((import.meta.env.VITE_API_BASE_URL as string | undefined)?.trim().replace(/\/+$/, "").replace(/\/api\/v1$/i, "") || "https://your-api-host")}/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_CF_LIVE_API_KEY"
      }
    }
  }
}`}</pre>
              <p className="hint" style={{ marginTop: 10, marginBottom: 0 }}>
                <strong>Local Stdio MCP (Claude Code / Cursor):</strong>{" "}
                <code className="mono">claude mcp add clipforgeai -- python3 cli/mcp_stdio.py</code>
              </p>
            </Card>

            {!isOwner && (
              <Card title="Owner note" className="mt-4">
                <p className="text-sm text-secondary" style={{ margin: 0 }}>
                  Platform-wide keys and OAuth app configuration live in the owner control center.
                  To allow personal keys for a customer, an owner sets{" "}
                  <code className="mono">ac_profiles.byok_allowed = true</code> for them.
                </p>
              </Card>
            )}
          </>
        )}
    </div>
  );
}
