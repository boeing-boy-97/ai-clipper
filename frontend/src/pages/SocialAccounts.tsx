import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { socialApi, type SocialAccount } from "../services/integrations";
import { Button, Card, ErrorNote, Pill } from "../components/ui";

const PLATFORMS = [
  { id: "youtube", label: "YouTube", note: "Publishes Shorts to a channel you authorize. Requires the youtube.upload scope.", icon: "▶" },
  { id: "instagram", label: "Instagram", note: "Publishes Reels to an Instagram Business or Creator account linked to a Facebook Page.", icon: "◎" },
  { id: "tiktok", label: "TikTok", note: "Planned — the Content Posting API requires app approval.", icon: "♪" },
] as const;

export default function SocialAccounts() {
  const [accounts, setAccounts] = useState<SocialAccount[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [params] = useSearchParams();
  const connected = params.get("connected");

  async function load() {
    try { setAccounts(await socialApi.list()); setErr(null); }
    catch (e) { setErr(e instanceof Error ? e.message : "Could not load accounts"); }
  }
  useEffect(() => { load(); }, []);

  async function connect(platform: "youtube" | "instagram") {
    setBusy(platform); setErr(null);
    try {
      const { authorize_url } = await socialApi.connectUrl(platform);
      window.location.href = authorize_url;
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not start authorization");
      setBusy(null);
    }
  }

  async function act(id: string, fn: () => Promise<unknown>, label: string) {
    setBusy(id + label);
    try { await fn(); await load(); }
    catch (e) { setErr(e instanceof Error ? e.message : "Action failed"); }
    finally { setBusy(null); }
  }

  return (
    <div>
      <h1 style={{ margin: 0, fontSize: 30, letterSpacing: "-0.03em" }}>Social accounts</h1>
      <p style={{ color: "var(--muted)", margin: "6px 0 20px" }}>
        Connect accounts through each platform's official OAuth flow. We never see your
        password, and tokens are encrypted at rest.
      </p>

      {connected && (
        <Card style={{ borderColor: "rgba(110,231,183,.35)", marginBottom: 16 }}>
          <strong style={{ color: "#6ee7b7" }}>✓ {connected} connected</strong>
          <p style={{ margin: "4px 0 0", color: "var(--muted)", fontSize: 13 }}>
            The account appears below. Publishing stays off until you approve a post.
          </p>
        </Card>
      )}
      <ErrorNote>{err}</ErrorNote>

      <div style={{ display: "grid", gap: 14, gridTemplateColumns: "repeat(auto-fill,minmax(300px,1fr))", marginTop: 18 }}>
        {PLATFORMS.map((p) => {
          const linked = accounts.filter((a) => a.platform === p.id);
          const unavailable = p.id === "tiktok";
          return (
            <Card key={p.id} style={{ display: "grid", gap: 12 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <strong style={{ fontSize: 16 }}>{p.icon} {p.label}</strong>
                {unavailable ? <Pill tone="warn">coming soon</Pill>
                  : linked.length ? <Pill tone="ok">{linked.length} connected</Pill>
                  : <Pill>not connected</Pill>}
              </div>
              <p style={{ margin: 0, color: "var(--muted)", fontSize: 12.5, lineHeight: 1.55 }}>{p.note}</p>

              {linked.map((a) => (
                <div key={a.id} style={{ border: "1px solid var(--border)", borderRadius: 10, padding: 10, display: "grid", gap: 8 }}>
                  <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
                    {a.avatar_url && <img src={a.avatar_url} alt="" style={{ width: 30, height: 30, borderRadius: 999 }} />}
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 13.5, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis" }}>
                        {a.display_name ?? a.external_account_id}
                      </div>
                      <div style={{ fontSize: 11.5, color: "var(--muted)" }}>
                        {a.username ?? a.account_type ?? ""} · {a.scopes.length} scopes
                      </div>
                    </div>
                  </div>
                  {a.status === "needs_reconnect" && (
                    <div style={{ fontSize: 12, color: "#ffd479" }}>Needs reconnecting: {a.last_error}</div>
                  )}
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <Button kind="ghost" disabled={busy === a.id + "verify"}
                      onClick={() => act(a.id, () => socialApi.verify(a.id), "verify")}>Test</Button>
                    <Button kind="ghost" disabled={busy === a.id + "refresh"}
                      onClick={() => act(a.id, () => socialApi.refresh(a.id), "refresh")}>Refresh token</Button>
                    <Button kind="danger" disabled={busy === a.id + "disconnect"}
                      onClick={() => { if (confirm("Disconnect this account? Scheduled posts for it will be cancelled.")) act(a.id, () => socialApi.disconnect(a.id), "disconnect"); }}>
                      Disconnect
                    </Button>
                  </div>
                </div>
              ))}

              {!unavailable && (
                <Button onClick={() => connect(p.id as "youtube" | "instagram")} disabled={busy === p.id}>
                  {busy === p.id ? "Redirecting…" : `Connect ${p.label}`}
                </Button>
              )}
            </Card>
          );
        })}
      </div>
    </div>
  );
}
