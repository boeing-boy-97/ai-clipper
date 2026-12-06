import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { DEMO } from "../../services/api";
import { getSession, signOut } from "../../services/auth";
import { api } from "../../services/api";
import {
  type EffectiveSettings, type Profile, type UserSettings,
  settingsApi, socialApi,
} from "../../services/integrations";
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
      <div className="meter__track" role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100} aria-label={label}>
        <div className={`meter__fill meter__fill--${tone}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

const PROVIDER_LABEL: Record<string, string> = {
  openai: "OpenAI", gemini: "Google Gemini", groq: "Groq", anthropic: "Anthropic",
  platform: "Platform default",
};

function ProviderRow({ name, provider, model }: {
  name: string; provider: EffectiveSettings["analysis"]; model: string | null;
}) {
  const tone = provider.available ? "success" : "warning";
  const sourceText = provider.source === "user"
    ? "your own key"
    : provider.source === "platform_owner"
      ? "the platform key from your owner"
      : "no key configured";
  return (
    <li className="provider-row">
      <div>
        <strong>{name}</strong>
        <p>
          {PROVIDER_LABEL[provider.provider] ?? provider.provider}
          {model ? ` · ${model}` : ""}
        </p>
      </div>
      <span className="provider-row__state">
        <Badge tone={tone}>{sourceText}</Badge>
      </span>
    </li>
  );
}

export default function AccountSettings() {
  const [usage, setUsage] = useState<Usage | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [effective, setEffective] = useState<EffectiveSettings | null>(null);
  const [settings, setSettings] = useState<UserSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);

  const [email, setEmail] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileNote, setProfileNote] = useState<string | null>(null);

  const [draft, setDraft] = useState<Partial<UserSettings>>({});
  const [savingDefaults, setSavingDefaults] = useState(false);
  const [defaultsNote, setDefaultsNote] = useState<string | null>(null);
  const [defaultsError, setDefaultsError] = useState<string | null>(null);

  const [accounts, setAccounts] = useState<{ id: string; platform: string; display_name: string | null; status: string }[]>([]);

  useEffect(() => {
    (async () => {
      try {
        const s = await getSession();
        setEmail(s?.user.email ?? null);
        if (DEMO) {
          setUsage({ plan_tier: "free", clips_used: 0, clips_quota: 20, minutes_used: 0, minutes_quota: 120 });
          const demoName = s?.user.email?.split("@")[0] ?? "";
          setName(demoName);
          return;
        }
        // Load everything in parallel; a failure in one card must not blank the page.
        const [u, p, e, accts] = await Promise.all([
          api.usage().catch(() => null),
          settingsApi.profile().catch(() => null),
          settingsApi.effective().catch(() => null),
          socialApi.list().catch(() => []),
        ]);
        setUsage(u);
        setProfile(p);
        setEffective(e);
        setSettings(e?.settings ?? null);
        setAccounts(accts as typeof accounts);
        setName(p?.display_name ?? s?.user.email?.split("@")[0] ?? "");
      } catch (e) {
        setErr(e instanceof Error ? e.message : "Could not load your account");
      } finally { setLoading(false); }
    })();
  }, []);

  async function saveProfile() {
    setSavingProfile(true); setErr(null); setProfileNote(null);
    try {
      if (DEMO) { setProfileNote("Preview mode keeps this locally."); return; }
      const updated = await settingsApi.updateProfile(name.trim());
      setProfile(updated);
      setProfileNote("Saved.");
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not save your profile");
    } finally { setSavingProfile(false); }
  }

  const dirty = useMemo(() => Object.keys(draft).length > 0, [draft]);

  async function saveDefaults() {
    if (!dirty) return;
    setSavingDefaults(true); setDefaultsError(null); setDefaultsNote(null);
    try {
      const updated = await settingsApi.patch(draft);
      setSettings(updated);
      setDraft({});
      setDefaultsNote("Defaults saved. New jobs use them immediately.");
      const fresh = await settingsApi.effective().catch(() => null);
      if (fresh) setEffective(fresh);
    } catch (e) {
      setDefaultsError(e instanceof Error ? e.message : "Could not save your defaults");
    } finally { setSavingDefaults(false); }
  }

  const value = <K extends keyof UserSettings>(key: K): UserSettings[K] | undefined =>
    (draft[key] !== undefined ? (draft[key] as UserSettings[K]) : settings?.[key]);
  const set = <K extends keyof UserSettings>(key: K, v: UserSettings[K]) =>
    setDraft((d) => ({ ...d, [key]: v }));

  if (loading) return <Card><LoadingBlock label="Loading account…" /></Card>;

  const reconnects = accounts.filter((a) => a.status === "needs_reconnect");

  return (
    <div className="settings">
      <div className="page-head">
        <div>
          <h1 className="page-title">Account settings</h1>
          <p className="page-subtitle">Your profile, processing defaults, notifications and data controls.</p>
        </div>
      </div>

      <InlineError>{err}</InlineError>

      <Card
        title="Profile"
        description="This name is shown in the app. Your email is managed by your identity provider."
        actions={<Badge tone="neutral">{profile?.plan_tier ?? usage?.plan_tier ?? "free"} plan</Badge>}
      >
        {DEMO ? (
          <p className="hint">Preview mode — connect the backend to save your profile.</p>
        ) : (
          <div className="settings-form">
            <Field label="Display name" htmlFor="acc-name" hint="Shown in the sidebar and activity feed.">
              <input
                id="acc-name" className="input" value={name} maxLength={60}
                onChange={(e) => { setName(e.target.value); setProfileNote(null); }}
              />
            </Field>
            <Field label="Email" htmlFor="acc-email" hint="Change your email through the identity provider.">
              <input id="acc-email" className="input" value={email ?? ""} readOnly disabled />
            </Field>
            <div className="settings-form__foot">
              {profileNote && <InlineNote>{profileNote}</InlineNote>}
              <Button
                variant="primary"
                disabled={!name.trim() || savingProfile || name.trim() === (profile?.display_name ?? "")}
                onClick={saveProfile}
              >
                {savingProfile ? "Saving…" : "Save changes"}
              </Button>
            </div>
          </div>
        )}
      </Card>

      <Card
        title="Processing defaults"
        description="Applied to every new job. You can still override these per project when you start a run."
        className="mt-4"
        actions={
          <Button variant="primary" size="sm" disabled={!dirty || savingDefaults || DEMO} onClick={saveDefaults}>
            {savingDefaults ? "Saving…" : dirty ? "Save defaults" : "Saved"}
          </Button>
        }
      >
        {DEMO ? (
          <p className="hint">Preview mode — defaults need the live backend.</p>
        ) : !settings ? (
          <p className="hint">Defaults are unavailable right now.</p>
        ) : (
          <div className="settings-form">
            <InlineError>{defaultsError}</InlineError>
            <Field label="Clips per run" htmlFor="acc-count" hint="1–10. Higher values cost more AI tokens.">
              <input
                id="acc-count" className="input" type="number" min={1} max={10}
                value={value("default_clip_count") ?? 5}
                onChange={(e) => set("default_clip_count", Number(e.target.value))}
              />
            </Field>
            <Field label="Aspect ratio" htmlFor="acc-aspect" hint="Vertical is required by Shorts and Reels.">
              <select
                id="acc-aspect" className="input"
                value={value("default_aspect_ratio") ?? "9:16"}
                onChange={(e) => set("default_aspect_ratio", e.target.value as UserSettings["default_aspect_ratio"])}
              >
                <option value="9:16">9:16 vertical</option>
                <option value="1:1">1:1 square</option>
                <option value="16:9">16:9 landscape</option>
              </select>
            </Field>
            <Field label="Minimum clip length (s)" htmlFor="acc-min" hint="Shorter clips cut mid-sentence.">
              <input
                id="acc-min" className="input" type="number" min={10} max={120}
                value={value("default_min_duration") ?? 30}
                onChange={(e) => set("default_min_duration", Number(e.target.value))}
              />
            </Field>
            <Field label="Maximum clip length (s)" htmlFor="acc-max" hint="YouTube Shorts allows up to 180s.">
              <input
                id="acc-max" className="input" type="number" min={20} max={180}
                value={value("default_max_duration") ?? 60}
                onChange={(e) => set("default_max_duration", Number(e.target.value))}
              />
            </Field>
            <Field label="Minimum quality score" htmlFor="acc-score" hint="Candidates below this are dropped (0–10).">
              <input
                id="acc-score" className="input" type="number" min={0} max={10} step={0.5}
                value={value("min_quality_score") ?? 6}
                onChange={(e) => set("min_quality_score", Number(e.target.value))}
              />
            </Field>
            <Field label="Content type" htmlFor="acc-content" hint="Guides how the model scores moments.">
              <select
                id="acc-content" className="input"
                value={value("default_content_type") ?? "podcast"}
                onChange={(e) => set("default_content_type", e.target.value)}
              >
                {["podcast", "interview", "tutorial", "education", "commentary"].map((t) => (
                  <option key={t} value={t}>{t}</option>
                ))}
              </select>
            </Field>
            <Field label="Default privacy" htmlFor="acc-privacy" hint="Applied when a post is created.">
              <select
                id="acc-privacy" className="input"
                value={value("default_privacy") ?? "private"}
                onChange={(e) => set("default_privacy", e.target.value as UserSettings["default_privacy"])}
              >
                <option value="private">Private</option>
                <option value="unlisted">Unlisted</option>
                <option value="public">Public</option>
              </select>
            </Field>
            <Field label="Publishing mode" htmlFor="acc-mode" hint="Manual approval is the safe default.">
              <select
                id="acc-mode" className="input"
                value={value("default_publishing_mode") ?? "manual_approval"}
                onChange={(e) => set("default_publishing_mode", e.target.value as UserSettings["default_publishing_mode"])}
              >
                <option value="manual_approval">Manual approval</option>
                <option value="schedule_approved">Schedule after approval</option>
                <option value="auto_publish">Publish automatically</option>
              </select>
            </Field>
            <Field label="Caption style" htmlFor="acc-style" hint="Burned in at render time.">
              <select
                id="acc-style" className="input"
                value={value("caption_style") ?? "bold_keyword"}
                onChange={(e) => set("caption_style", e.target.value as UserSettings["caption_style"])}
              >
                <option value="clean">Clean</option>
                <option value="bold_keyword">Bold keyword</option>
                <option value="minimal">Minimal</option>
                <option value="large_social">Large social</option>
              </select>
            </Field>
            <Field label="Caption text colour" htmlFor="acc-caption-color" hint="Hex value used when burning captions.">
              <input
                id="acc-caption-color" className="input" type="color"
                value={value("caption_color") ?? "#FFFFFF"}
                onChange={(e) => set("caption_color", e.target.value.toUpperCase())}
              />
            </Field>
            {defaultsNote && <InlineNote>{defaultsNote}</InlineNote>}
          </div>
        )}
      </Card>

      <Card
        title="AI providers"
        description="Which key will actually run your next transcription and analysis."
        className="mt-4"
        actions={<Link className="btn btn--secondary btn--sm" to="/integrations">Manage keys</Link>}
      >
        {DEMO ? (
          <p className="hint">Preview mode — provider status needs the live backend.</p>
        ) : !effective ? (
          <p className="hint">Provider status is unavailable right now.</p>
        ) : (
          <ul className="settings-list">
            <ProviderRow name="Transcription" provider={effective.transcription} model={effective.transcription.model} />
            <ProviderRow name="Moment analysis" provider={effective.analysis} model={effective.analysis.model} />
            <li>
              <div>
                <strong>Bring your own key</strong>
                <p>
                  {effective.byok_allowed
                    ? "You can add personal provider keys; they are used before the platform key."
                    : "An owner controls which provider keys this workspace uses."}
                </p>
              </div>
              <Badge tone={effective.byok_allowed ? "success" : "neutral"}>
                {effective.byok_allowed ? "allowed" : "platform only"}
              </Badge>
            </li>
          </ul>
        )}
      </Card>

      <Card title="Notifications" className="mt-4" description="What we tell you about, and when.">
        {DEMO || !settings ? (
          <p className="hint">Notification preferences need the live backend.</p>
        ) : (
          <ul className="settings-list">
            {([
              ["notify_on_complete", "Clips are ready", "A run finished and your clips can be reviewed."],
              ["notify_on_failure", "A run failed", "Processing stopped and needs attention."],
              ["notify_on_approval_required", "A post needs approval", "A clip is ready to publish and is waiting for you."],
            ] as const).map(([key, title, desc]) => (
              <li key={key}>
                <div>
                  <strong>{title}</strong>
                  <p>{desc}</p>
                </div>
                <label className="switch">
                  <input
                    type="checkbox"
                    checked={Boolean(value(key))}
                    onChange={(e) => set(key, e.target.checked as never)}
                  />
                  <span className="switch__track" aria-hidden><span className="switch__thumb" /></span>
                  <span className="sr-only">{title}</span>
                </label>
              </li>
            ))}
          </ul>
        )}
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
                <p>
                  OAuth tokens are encrypted at rest and can be revoked at any time.
                  {reconnects.length > 0 && ` ${reconnects.length} account(s) need reconnecting.`}
                </p>
              </div>
              <Link className="btn btn--secondary btn--sm" to="/social-accounts">
                {reconnects.length > 0 ? "Fix" : "Review"}
              </Link>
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
