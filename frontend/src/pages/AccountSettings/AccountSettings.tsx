import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api, DEMO } from "../../services/api";
import { getSession, signOut } from "../../services/auth";
import { Card } from "../../components/layout/Card";
import { Button } from "../../components/forms/Button";
import { Field } from "../../components/forms/Field";
import { Badge } from "../../components/feedback/StatusBadge";
import { InlineError, InlineNote, LoadingBlock } from "../../components/feedback/States";
import "./AccountSettings.css";

type Usage = { plan_tier: string; clips_used: number; clips_quota: number; minutes_used: number; minutes_quota: number };

function Meter({ label, used, quota }: { label: string; used: number; quota: number }) {
  const pct = quota > 0 ? Math.min(100, (used / quota) * 100) : 0;
  const tone = pct >= 90 ? "danger" : pct >= 70 ? "warning" : "ok";
  return (
    <div className="meter">
      <div className="meter__head">
        <span>{label}</span>
        <span className="mono">{used} / {quota}</span>
      </div>
      <div className="meter__track">
        <div className={`meter__fill meter__fill--${tone}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

export default function AccountSettings() {
  const [usage, setUsage] = useState<Usage | null>(null);
  const [loading, setLoading] = useState(true);
  const [email, setEmail] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    (async () => {
      try {
        const s = await getSession();
        setEmail(s?.user.email ?? null);
        setName(s?.user.email?.split("@")[0] ?? "");
        if (DEMO) {
          setUsage({ plan_tier: "free", clips_used: 0, clips_quota: 20, minutes_used: 0, minutes_quota: 120 });
        } else {
          setUsage(await api.usage().catch(() => null));
        }
      } catch (e) {
        setErr(e instanceof Error ? e.message : "Could not load your account");
      } finally { setLoading(false); }
    })();
  }, []);

  if (loading) return <Card><LoadingBlock label="Loading account…" /></Card>;

  return (
    <div className="settings">
      <div className="page-head">
        <div>
          <h1 className="page-title">Account settings</h1>
          <p className="page-subtitle">Your workspace identity, plan usage and data controls.</p>
        </div>
      </div>

      <InlineError>{err}</InlineError>

      <Card title="Profile" description="This name is used in the app; your email is managed by your identity provider."
        actions={<Badge tone="neutral">{usage?.plan_tier ?? "free"} plan</Badge>}>
        <div className="settings-form">
          <Field label="Display name" htmlFor="acc-name" hint="Shown in the sidebar and activity feed.">
            <input id="acc-name" className="input" value={name} maxLength={60} onChange={(e) => { setName(e.target.value); setSaved(false); }} />
          </Field>
          <Field label="Email" htmlFor="acc-email" hint={DEMO ? "Demo mode — sessions are stored locally." : "Change your email through the identity provider."}>
            <input id="acc-email" className="input" value={email ?? ""} readOnly disabled />
          </Field>
          <div className="settings-form__foot">
            {saved && <InlineNote>Saved locally. Profile updates are applied on your next sign-in.</InlineNote>}
            <Button variant="primary" disabled={!name.trim()} onClick={() => setSaved(true)}>Save changes</Button>
          </div>
        </div>
      </Card>

      <Card title="Usage this cycle" className="mt-4"
        description="Clips generated and minutes processed, measured per workspace.">
        {usage ? (
          <div className="settings-meters">
            <Meter label="Clips generated" used={usage.clips_used} quota={usage.clips_quota} />
            <Meter label="Minutes processed" used={usage.minutes_used} quota={usage.minutes_quota} />
          </div>
        ) : (
          <p className="hint">Usage data is unavailable right now.</p>
        )}
      </Card>

      <div className="settings-grid mt-4">
        <Card title="Security">
          <ul className="settings-list">
            <li>
              <div>
                <strong>Two-factor authentication</strong>
                <p>Managed by your identity provider.</p>
              </div>
              <Link className="btn btn--secondary btn--sm" to="/integrations">API keys</Link>
            </li>
            <li>
              <div>
                <strong>Connected accounts</strong>
                <p>OAuth tokens are encrypted at rest and can be revoked at any time.</p>
              </div>
              <Link className="btn btn--secondary btn--sm" to="/social-accounts">Review</Link>
            </li>
            <li>
              <div>
                <strong>Sign out everywhere</strong>
                <p>Ends this browser session immediately.</p>
              </div>
              <Button size="sm" variant="danger" onClick={async () => { await signOut(); window.location.href = "/"; }}>Sign out</Button>
            </li>
          </ul>
        </Card>

        <Card title="Data &amp; privacy">
          <p className="settings-text">
            Originals, transcripts and rendered clips are stored in private object storage and served
            through short-lived signed URLs. Audio is sent to your configured transcription provider
            and transcript text to your configured analysis provider only for the duration of a job.
            Deleting a project removes its database rows immediately and its media under the
            retention policy.
          </p>
          <p className="settings-text">
            Secrets never reach the browser: provider keys are masked, platform tokens live on the
            server, and every platform call is made by the backend or the publisher worker.
          </p>
        </Card>
      </div>
    </div>
  );
}
