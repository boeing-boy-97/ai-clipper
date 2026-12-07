import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { socialApi, type SocialAccount } from "../../services/integrations";
import { DEMO } from "../../services/api";
import { Card } from "../../components/layout/Card";
import { Button } from "../../components/forms/Button";
import { StatusBadge, Badge } from "../../components/feedback/StatusBadge";
import { ErrorState, InlineError, InlineNote, LoadingBlock } from "../../components/feedback/States";
import "./SocialAccounts.css";

const PLATFORMS = [
  { id: "youtube", route: "youtube", icon: "▶", label: "YouTube", note: "Publishes Shorts directly to a channel you authorize. Requires the youtube.upload scope.", publishable: true },
  { id: "instagram", route: "instagram", icon: "◎", label: "Instagram", note: "Publishes Reels to an Instagram Business or Creator account linked to a Facebook Page.", publishable: true },
  { id: "google_drive", route: "google-drive", icon: "△", label: "Google Drive", note: "Imports source videos from your Google Drive (read-only drive.readonly scope).", publishable: false },
  { id: "tiktok", route: "tiktok", icon: "♪", label: "TikTok", note: "Not available yet — the Content Posting API requires app approval.", soon: true, publishable: true },
] as const;

export default function SocialAccounts() {
  const [accounts, setAccounts] = useState<SocialAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [params] = useSearchParams();
  const connected = params.get("connected");

  async function load() {
    setLoading(true);
    if (DEMO) { setAccounts([]); setErr(null); setLoading(false); return; }
    try { setAccounts(await socialApi.list()); setErr(null); }
    catch (e) { setErr(e instanceof Error ? e.message : "Could not load accounts"); }
    finally { setLoading(false); }
  }
  useEffect(() => { load(); }, []);

  async function connect(route: "youtube" | "instagram" | "google-drive") {
    setBusy(route); setErr(null);
    try {
      const { authorize_url } = await socialApi.connectUrl(route);
      window.location.href = authorize_url;
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not start authorization");
      setBusy(null);
    }
  }

  async function act(id: string, fn: () => Promise<unknown>, label: string) {
    setBusy(id + label); setErr(null);
    try { await fn(); await load(); }
    catch (e) { setErr(e instanceof Error ? e.message : "Action failed"); }
    finally { setBusy(null); }
  }

  return (
    <div>
      <div className="page-head">
        <div>
          <h1 className="page-title">Social accounts</h1>
          <p className="page-subtitle">
            Accounts are connected through each platform's official OAuth flow. Tokens are
            encrypted at rest and never exposed to the browser again.
          </p>
        </div>
        <div className="page-head__actions">
          <Button onClick={load}>Refresh</Button>
        </div>
      </div>

      {connected && (
        <div className="mb-4">
          <InlineNote>✓ {connected} connected. The account appears below — publishing stays manual until you approve a post.</InlineNote>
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
              return (
                <Card
                  key={p.id}
                  title={<span className="accounts-title"><span className="accounts-icon" aria-hidden>{p.icon}</span>{p.label}</span>}
                  description={p.note}
                  actions={
                    soon ? <Badge tone="warning">Coming soon</Badge>
                      : linked.length ? <Badge tone="success">{linked.length} connected</Badge>
                      : <Badge tone="neutral">Not connected</Badge>
                  }
                >
                  {linked.length > 0 && (
                    <ul className="account-list">
                      {linked.map((a) => (
                        <li key={a.id} className="account">
                          <div className="account__head">
                            {a.avatar_url
                              ? <img src={a.avatar_url} alt="" className="account__avatar" />
                              : <span className="account__avatar account__avatar--empty" aria-hidden>{(a.display_name ?? "?")[0]}</span>}
                            <div className="account__id">
                              <div className="account__name">{a.display_name ?? a.external_account_id}</div>
                              <div className="account__sub">
                                {a.username ?? a.account_type ?? "—"} · {a.scopes.length} scopes
                                {p.publishable ? ` · publishing ${a.publishing_enabled ? "enabled" : "disabled"}` : " · read-only import"}
                              </div>
                            </div>
                            <StatusBadge status={a.status} />
                          </div>

                          {a.status === "needs_reconnect" && a.last_error && (
                            <p className="account__warn">Needs reconnecting: {a.last_error}</p>
                          )}

                          <div className="account__actions">
                            <Button size="sm" disabled={busy === a.id + "verify"} loading={busy === a.id + "verify"}
                              onClick={() => act(a.id, () => socialApi.verify(a.id), "verify")}>Test connection</Button>
                            {p.publishable && (
                              <Button size="sm" variant="secondary" disabled={busy === a.id + "toggle"}
                                onClick={() => act(a.id, () => socialApi.togglePublishing(a.id, !a.publishing_enabled), "toggle")}>
                                {a.publishing_enabled ? "Pause publishing" : "Enable publishing"}
                              </Button>
                            )}
                            <Button size="sm" variant="ghost" disabled={busy === a.id + "refresh"}
                              onClick={() => act(a.id, () => socialApi.refresh(a.id), "refresh")}>Refresh token</Button>
                            <Button size="sm" variant="danger" disabled={busy === a.id + "disconnect"}
                              onClick={() => {
                                if (confirm("Disconnect this account? Scheduled posts for it will be cancelled.")) {
                                  act(a.id, () => socialApi.disconnect(a.id), "disconnect");
                                }
                              }}>Disconnect</Button>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                  {!soon && (
                    <Button
                      variant={linked.length ? "secondary" : "primary"}
                      block
                      className="mt-3"
                      disabled={busy === p.route}
                      loading={busy === p.route}
                      onClick={() => connect(p.route as "youtube" | "instagram" | "google-drive")}
                    >
                      {linked.length ? `Connect another ${p.label} account` : `Connect ${p.label}`}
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
