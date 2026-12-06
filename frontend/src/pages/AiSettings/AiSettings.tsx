import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { settingsApi, type EffectiveSettings, type UserSettings } from "../../services/integrations";
import { DEMO } from "../../services/api";
import { Card } from "../../components/layout/Card";
import { Button } from "../../components/forms/Button";
import { Field } from "../../components/forms/Field";
import { Badge } from "../../components/feedback/StatusBadge";
import { InlineError, InlineNote } from "../../components/feedback/States";
import "./AiSettings.css";

/**
 * AI settings — which model runs the AI stages, and what that costs.
 *
 * The defaults here are what every new job uses, so this page states plainly which provider
 * will actually serve a request (personal key → platform key → stop) rather than letting the
 * user pick an option that cannot run. A selection with no key behind it is surfaced as
 * unavailable before a job is created, not as a failed job afterwards.
 */

const TRANSCRIPTION_PROVIDERS = [
  { value: "platform", label: "Platform default", note: "Managed by the workspace owner" },
  { value: "groq", label: "Groq Whisper", note: "Fastest, cheapest for long files" },
  { value: "openai", label: "OpenAI Whisper", note: "Most accurate on accented English" },
] as const;

const ANALYSIS_PROVIDERS = [
  { value: "platform", label: "Platform default", note: "Managed by the workspace owner" },
  { value: "gemini", label: "Google Gemini", note: "Long context, strong on virality scoring" },
  { value: "openai", label: "OpenAI", note: "Good hook/title copy" },
] as const;

const CAPTION_STYLES = [
  { value: "clean", label: "Clean", note: "White text, thin outline" },
  { value: "bold_keyword", label: "Bold keyword", note: "Highlights the spoken keyword" },
  { value: "minimal", label: "Minimal", note: "Lower third, no background" },
  { value: "large_social", label: "Large social", note: "Big text for phone screens" },
] as const;

function SourceBadge({ source }: { source: "user" | "platform_owner" | "unavailable" }) {
  if (source === "user") return <Badge tone="success">Your key</Badge>;
  if (source === "platform_owner") return <Badge tone="neutral">Platform key</Badge>;
  return <Badge tone="danger">No key</Badge>;
}

export default function AiSettings() {
  const [eff, setEff] = useState<EffectiveSettings | null>(null);
  const [draft, setDraft] = useState<Partial<UserSettings>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function load() {
    try {
      setEff(await settingsApi.effective());
      setErr(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not load AI settings");
    } finally { setLoading(false); }
  }
  useEffect(() => { if (!DEMO) load(); else setLoading(false); }, []);

  const s = eff?.settings;
  const val = <K extends keyof UserSettings>(k: K): UserSettings[K] | undefined =>
    (draft[k] as UserSettings[K] | undefined) ?? s?.[k];
  const set = <K extends keyof UserSettings>(k: K, v: UserSettings[K]) =>
    setDraft((d) => ({ ...d, [k]: v }));

  const transcriptionProviderMiss = !!eff && !eff.transcription.available;
  const analysisProviderMiss = !!eff && !eff.analysis.available;
  const dirty = Object.keys(draft).length > 0;

  async function save() {
    setSaving(true); setErr(null); setNotice(null);
    try {
      await settingsApi.patch(draft);
      setDraft({});
      setNotice("AI defaults saved. New jobs will use them; jobs already queued keep their own settings.");
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not save AI settings");
    } finally { setSaving(false); }
  }

  if (DEMO) {
    return (
      <div className="page-head">
        <div>
          <h1 className="page-title">AI settings</h1>
          <p className="page-subtitle">Default model routing for transcription and clip analysis.</p>
        </div>
        <span className="hint">Preview mode — model routing needs the live backend.</span>
      </div>
    );
  }

  return (
    <div className="ai-settings">
      <div className="page-head">
        <div>
          <h1 className="page-title">AI settings</h1>
          <p className="page-subtitle">
            Which provider runs each AI stage, and which key pays for it. Changes apply to new
            jobs only.
          </p>
        </div>
        <div className="page-head__actions">
          {dirty && <span className="hint">{Object.keys(draft).length} unsaved change{Object.keys(draft).length > 1 ? "s" : ""}</span>}
          <Button onClick={load} disabled={saving}>Refresh</Button>
          <Button variant="primary" onClick={save} loading={saving} disabled={!dirty}>Save changes</Button>
        </div>
      </div>

      <InlineError>{err}</InlineError>
      {notice && <div className="mb-4"><InlineNote>{notice}</InlineNote></div>}

      {transcriptionProviderMiss && (
        <div className="mb-4">
          <InlineNote tone="warning">
            No usable transcription key. Add a Groq or OpenAI key in{" "}
            <Link to="/integrations">API integrations</Link>, or ask the workspace owner to enable
            bring-your-own-key. Jobs will fail at the transcription stage until one exists.
          </InlineNote>
        </div>
      )}
      {analysisProviderMiss && (
        <div className="mb-4">
          <InlineNote tone="warning">
            No usable analysis key. Add a Gemini or OpenAI key in{" "}
            <Link to="/integrations">API integrations</Link> before creating a job.
          </InlineNote>
        </div>
      )}

      <div className="ai-grid">
        <Card title="Transcription" description="Turns the audio into timestamped text. Runs once per source.">
          {loading || !s ? <p className="hint">Loading…</p> : (
            <div className="ai-stack">
              <Field label="Provider" htmlFor="tr-provider">
                <select id="tr-provider" className="input" value={val("transcription_provider")}
                  onChange={(e) => set("transcription_provider", e.target.value as UserSettings["transcription_provider"])}>
                  {TRANSCRIPTION_PROVIDERS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
                </select>
              </Field>
              <p className="ai-note">
                {TRANSCRIPTION_PROVIDERS.find((p) => p.value === val("transcription_provider"))?.note}
              </p>
              <Field label="Model override" htmlFor="tr-model" hint="Leave empty to use the provider default.">
                <input id="tr-model" className="input" placeholder="whisper-large-v3"
                  value={val("transcription_model") ?? ""}
                  onChange={(e) => set("transcription_model", e.target.value || null)} />
              </Field>
              <div className="ai-resolve">
                <span>Currently served by</span>
                {eff ? <SourceBadge source={eff.transcription.source} /> : "—"}
              </div>
            </div>
          )}
        </Card>

        <Card title="Clip analysis" description="Scores moments for hook strength and picks the cut points.">
          {loading || !s ? <p className="hint">Loading…</p> : (
            <div className="ai-stack">
              <Field label="Provider" htmlFor="an-provider">
                <select id="an-provider" className="input" value={val("analysis_provider")}
                  onChange={(e) => set("analysis_provider", e.target.value as UserSettings["analysis_provider"])}>
                  {ANALYSIS_PROVIDERS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
                </select>
              </Field>
              <p className="ai-note">{ANALYSIS_PROVIDERS.find((p) => p.value === val("analysis_provider"))?.note}</p>
              <Field label="Model override" htmlFor="an-model" hint="Leave empty to use the provider default.">
                <input id="an-model" className="input" placeholder="gemini-2.0-flash"
                  value={val("analysis_model") ?? ""}
                  onChange={(e) => set("analysis_model", e.target.value || null)} />
              </Field>
              <div className="ai-resolve">
                <span>Currently served by</span>
                {eff ? <SourceBadge source={eff.analysis.source} /> : "—"}
              </div>
            </div>
          )}
        </Card>
      </div>

      <Card className="mt-4" title="Selection quality" description="How picky the analysis stage is allowed to be.">
        {loading || !s ? <p className="hint">Loading…</p> : (
          <div className="ai-quality">
            <Field label={`Minimum quality score — ${val("min_quality_score")}/10`} htmlFor="q-score"
              hint="Moments below this score are discarded instead of being rendered as filler clips.">
              <input id="q-score" type="range" min={0} max={10} step={0.5} className="ai-range"
                value={Number(val("min_quality_score") ?? 0)}
                onChange={(e) => set("min_quality_score", Number(e.target.value))} />
            </Field>
            <Field label="Default clips per source" htmlFor="q-count">
              <input id="q-count" type="number" min={1} max={10} className="input"
                value={Number(val("default_clip_count") ?? 3)}
                onChange={(e) => set("default_clip_count", Number(e.target.value))} />
            </Field>
            <Field label="Caption style" htmlFor="q-caption">
              <select id="q-caption" className="input" value={val("caption_style")}
                onChange={(e) => set("caption_style", e.target.value as UserSettings["caption_style"])}>
                {CAPTION_STYLES.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
              </select>
            </Field>
          </div>
        )}
      </Card>

      <Card className="mt-4" title="Keys & cost" description="Personal keys are used first and are billed to you, not the workspace.">
        <ul className="ai-list">
          <li>
            <span>Bring your own key</span>
            <Badge tone={eff?.byok_allowed ? "success" : "neutral"}>
              {eff?.byok_allowed ? "enabled" : "not enabled"}
            </Badge>
          </li>
          <li><span>Manage provider keys</span><Link className="text-sm" to="/integrations">API integrations</Link></li>
          <li><span>Spend this cycle</span><Link className="text-sm" to="/usage">Usage &amp; billing</Link></li>
        </ul>
        {!eff?.byok_allowed && (
          <p className="ai-note mt-4">
            Your workspace pays for AI usage with the platform key. A workspace owner can enable
            personal keys from the Owner panel.
          </p>
        )}
      </Card>
    </div>
  );
}
