import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { integrationsApi, socialApi, type PipelineStatus, type SocialAccount } from "../../services/integrations";
import { DEMO } from "../../services/api";
import { Card } from "../../components/layout/Card";
import { Button } from "../../components/forms/Button";
import { StatusBadge, Badge } from "../../components/feedback/StatusBadge";
import { ErrorState, InlineError, InlineNote, LoadingBlock } from "../../components/feedback/States";
import "./SocialAccounts.css";

const PLATFORMS = [
  { id: "youtube", route: "youtube", icon: "▶", label: "YouTube", note: "Publishes Shorts directly to a channel you authorize via YouTube Data API v3 (youtube.upload & youtube.readonly scopes).", publishable: true },
  { id: "instagram", route: "instagram", icon: "◎", label: "Instagram", note: "Publishes Reels to an Instagram Business or Creator account linked to a Facebook Page.", publishable: true },
  { id: "google_drive", route: "google-drive", icon: "△", label: "Google Drive", note: "Imports source videos from your Google Drive (read-only drive.readonly scope).", publishable: false },
  { id: "tiktok", route: "tiktok", icon: "♪", label: "TikTok", note: "Not available yet — the Content Posting API requires app approval.", soon: true, publishable: true },
] as const;

type OauthKey = "youtube" | "instagram" | "google_drive";

function formatExpiry(iso?: string | null): string | null {
  if (!iso) return null;
  const ms = new Date(iso).getTime();
  if (Number.isNaN(ms)) return null;
  if (ms <= Date.now()) return "access token expired (auto-refreshes on use)";
  const mins = Math.round((ms - Date.now()) / 60_000);
  if (mins < 60) return `token expires in ${mins}m`;
  const hrs = Math.round(mins / 60);
  if (hrs < 48) return `token expires in ${hrs}h`;
  return `token expires ${new Date(iso).toLocaleDateString()}`;
}

export default function SocialAccounts() {
  const [accounts, setAccounts] = useState<SocialAccount[]>([]);
  const [pipelineStatus, setPipelineStatus] = useState<PipelineStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [params] = useSearchParams();
  const connected = params.get("connected");
  const oauthError = params.get("oauth_error");
  const oauthMessage = params.get("oauth_message");
  const oauthPlatform = params.get("platform");

  const isOwner = pipelineStatus?.role === "owner" || pipelineStatus?.role === "admin";

  async function load() {
    setLoading(true);
    if (DEMO) { setAccounts([]); setPipelineStatus(null); setErr(null); setLoading(false); return; }
    try {
      const [list, st] = await Promise.all([
        socialApi.list(),
        integrationsApi.status().catch(() => null),
      ]);
      setAccounts(list);
      setPipelineStatus(st);
      setErr(null);
    }
    catch (e) { setErr(e instanceof Error ? e.message : "Could not load accounts"); }
    finally { setLoading(false); }
  }
  useEffect(() => { load(); }, []);

  async function connect(route: "youtube" | "instagram" | "google-drive") {
    setBusy(route); setErr(null); setNotice(null);
    try {
      const { authorize_url } = await socialApi.connectUrl(route);
      window.location.href = authorize_url;
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not start authorization");
      setBusy(null);
    }
  }

  async function act(id: string, fn: () => Promise<unknown>, label: string, successText?: string) {
    setBusy(id + label); setErr(null); setNotice(null);
    try {
      await fn();
      if (successText) setNotice(successText);
      await load();
    }
    catch (e) { setErr(e instanceof Error ? e.message : "Action failed"); }
    finally { setBusy(null); }
  }

  return (
    <div>
      <div className="page-head">
        <div>
          <h1 className="page-title">Social accounts</h1>
          <p className="page-subtitle">
            Accounts are connected through each platform&apos;s official OAuth flow. Tokens are
            encrypted with AES-256-GCM at rest and never exposed to the browser again.
          </p>
        </div>
        <div className="page-head__actions">
          <Button onClick={load}>Refresh</Button>
        </div>
      </div>

      {connected && (
        <div className="mb-4">
          <InlineNote>✓ {connected} connected. The account appears below — publishing requires your explicit approval before upload.</InlineNote>
        </div>
      )}
      {oauthError && (
        <div className="mb-4">
          <InlineError>
            {oauthPlatform ? `${oauthPlatform} authorization failed: ` : "Authorization failed: "}
            {oauthMessage || oauthError}
          </InlineError>
        </div>
      )}
      {notice && (
        <div className="mb-4">
          <InlineNote>{notice}</InlineNote>
        </div>
      )}
      {DEMO && (
        <div className="mb-4">
          <InlineNote>
            Preview mode: OAuth connections need the live backend with Google and Meta app
            credentials configured by the workspace owner.
          </InlineNote>
        </div>
      )}
      <InlineError>{err}</InlineError>

      {loading ? <Card><LoadingBlock label="Loading accounts…" /></Card>
        : err && accounts.length === 0 ? <ErrorState message={err} action={<Button onClick={load}>Try again</Button>} />
        : (
          <div className="accounts-grid">
            {PLATFORMS.map((p) => {
              const linked = accounts.filter((a) => a.platform === p.id);
              const soon = "soon" in p && p.soon;
              const oauthConfigured = !soon && pipelineStatus
                ? Boolean(pipelineStatus.oauth[p.id as OauthKey])
                : true;
              const callbackUrl = !soon
                ? pipelineStatus?.oauth_callback_urls?.[p.id as OauthKey]
                : undefined;

              return (
                <Card
                  key={p.id}
                  title={<span className="accounts-title"><span className="accounts-icon" aria-hidden>{p.icon}</span>{p.label}</span>}
                  description={p.note}
                  actions={
                    soon ? <Badge tone="warning">Coming soon</Badge>
                      : !oauthConfigured ? <Badge tone="danger">OAuth app missing</Badge>
                      : linked.length ? <Badge tone="success">{linked.length} connected</Badge>
                      : <Badge tone="neutral">Not connected</Badge>
                  }
                >
                  {!soon && !oauthConfigured && (
                    <div className="mb-3">
                      <p className="hint" style={{ margin: 0 }}>
                        {p.label} OAuth credentials are not configured yet.{" "}
                        {isOwner ? (
                          <>
                            Add them in the <Link to="/owner">Owner panel →</Link> or set server env vars on Render.
                          </>
                        ) : (
                          "Ask the workspace owner to add OAuth credentials in the Owner panel."
                        )}
                      </p>
                      {callbackUrl && isOwner && (
                        <p className="hint mt-1" style={{ margin: "4px 0 0" }}>
                          Redirect URI: <code className="mono">{callbackUrl}</code>
                        </p>
                      )}
                    </div>
                  )}

                  {linked.length > 0 && (
                    <ul className="account-list">
                      {linked.map((a) => {
                        const needsReconnect = a.status === "needs_reconnect" || a.status === "error";
                        const expiryText = formatExpiry(a.token_expires_at);
                        return (
                          <li key={a.id} className="account">
                            <div className="account__head">
                              {a.avatar_url
                                ? <img src={a.avatar_url} alt="" className="account__avatar" />
                                : <span className="account__avatar account__avatar--empty" aria-hidden>{(a.display_name ?? "?")[0]}</span>}
                              <div className="account__id">
                                <div className="account__name">{a.display_name ?? a.external_account_id}</div>
                                <div className="account__sub">
                                  {a.username ?? a.account_type ?? "—"} · ID <code className="mono">{a.external_account_id}</code> · {a.scopes.length} scope{a.scopes.length === 1 ? "" : "s"}
                                  {p.publishable ? ` · publishing ${a.publishing_enabled ? "enabled" : "paused"}` : " · read-only import"}
                                </div>
                                {(expiryText || a.last_verified_at) && (
                                  <div className="account__sub">
                                    {a.last_verified_at ? `verified ${new Date(a.last_verified_at).toLocaleString()}` : null}
                                    {a.last_verified_at && expiryText ? " · " : null}
                                    {expiryText}
                                  </div>
                                )}
                              </div>
                              <StatusBadge status={a.status} />
                            </div>

                            {needsReconnect && (
                              <p className="account__warn">
                                Needs reconnecting{a.last_error ? `: ${a.last_error}` : " — token expired or revoked."}
                              </p>
                            )}

                            <div className="account__actions">
                              {needsReconnect && oauthConfigured && (
                                <Button size="sm" variant="primary" disabled={busy === p.route} loading={busy === p.route}
                                  onClick={() => connect(p.route as "youtube" | "instagram" | "google-drive")}>
                                  Reconnect {p.label}
                                </Button>
                              )}
                              <Button size="sm" disabled={busy === a.id + "verify"} loading={busy === a.id + "verify"}
                                onClick={() => act(a.id, async () => {
                                  const r = await socialApi.verify(a.id);
                                  if (!r.ok) throw new Error(r.error || "Connection check failed");
                                }, "verify", `${p.label} channel verified.`)}>Test connection</Button>
                              {p.publishable && (
                                <Button size="sm" variant="secondary" disabled={busy === a.id + "toggle"}
                                  onClick={() => act(a.id, () => socialApi.togglePublishing(a.id, !a.publishing_enabled), "toggle",
                                    a.publishing_enabled ? "Publishing paused for this account." : "Publishing enabled for this account.")}>
                                  {a.publishing_enabled ? "Pause publishing" : "Enable publishing"}
                                </Button>
                              )}
                              <Button size="sm" variant="ghost" disabled={busy === a.id + "refresh"} loading={busy === a.id + "refresh"}
                                onClick={() => act(a.id, () => socialApi.refresh(a.id), "refresh", `${p.label} OAuth token refreshed.`)}>Refresh token</Button>
                              <Button size="sm" variant="danger" disabled={busy === a.id + "disconnect"} loading={busy === a.id + "disconnect"}
                                onClick={() => {
                                  if (confirm("Disconnect this account? Pending scheduled posts for it will be cancelled and its token revoked.")) {
                                    act(a.id, () => socialApi.disconnect(a.id), "disconnect", `${p.label} account disconnected.`);
                                  }
                                }}>Disconnect</Button>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                  {!soon && (
                    <Button
                      variant={linked.length ? "secondary" : "primary"}
                      block
                      className="mt-3"
                      disabled={busy === p.route || !oauthConfigured}
                      loading={busy === p.route}
                      onClick={() => connect(p.route as "youtube" | "instagram" | "google-drive")}
                    >
                      {!oauthConfigured
                        ? `Configure ${p.label} OAuth first`
                        : linked.length
                          ? `Connect another ${p.label} account`
                          : `Connect ${p.label}`}
                    </Button>
                  )}
                </Card>
              );
            })}
          </div>
        )}
    </div>
  );
}
