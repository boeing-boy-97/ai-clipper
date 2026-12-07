import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api, DEMO } from "../../services/api";
import {
  type Automation, type AutomationMode, automationApi, socialApi, type SocialAccount,
} from "../../services/integrations";
import type { Project, Source } from "../../types";
import { Card } from "../../components/layout/Card";
import { Button } from "../../components/forms/Button";
import { Field } from "../../components/forms/Field";
import { Badge, StatusBadge } from "../../components/feedback/StatusBadge";
import { EmptyState, ErrorState, InlineError, InlineNote, LoadingBlock } from "../../components/feedback/States";
import "./Automations.css";

/**
 * Automations.
 *
 * A workflow is a reusable, pausable definition — not a one-off run. Each execution is a run
 * with a checkpoint trail, so a failure is inspectable and a resume does not redo paid AI work.
 *
 * The three modes encode consent explicitly, because publishing on someone's behalf requires
 * specific permission, not a checkbox buried in settings.
 */

const MODES: { id: AutomationMode; label: string; body: string; warning?: string }[] = [
  {
    id: "manual",
    label: "Manual approval",
    body: "Clips and copy are prepared; you approve every post before it goes out.",
  },
  {
    id: "bulk",
    label: "Bulk approval",
    body: "Clips are pre-approved. You review the batch once, then it publishes.",
  },
  {
    id: "auto",
    label: "Automatic publishing",
    body: "Approved accounts and formats publish without review.",
    warning: "Requires at least one connected account",
  },
];

const MODE_LABEL: Record<AutomationMode, string> = {
  manual: "Manual approval",
  bulk: "Bulk approval",
  auto: "Automatic",
};

export default function Automations() {
  const [items, setItems] = useState<Automation[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [sources, setSources] = useState<Source[]>([]);
  const [accounts, setAccounts] = useState<SocialAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [projectId, setProjectId] = useState("");
  const [sourceId, setSourceId] = useState("");
  const [mode, setMode] = useState<AutomationMode>("manual");
  const [clipCount, setClipCount] = useState(5);
  const [privacy, setPrivacy] = useState<"private" | "unlisted" | "public">("private");
  const [intervalMinutes, setIntervalMinutes] = useState<string>("");
  const [maxPerDay, setMaxPerDay] = useState<number>(3);
  const [targetIds, setTargetIds] = useState<string[]>([]);
  const [editingTargetsFor, setEditingTargetsFor] = useState<string | null>(null);
  const [editTargetDraft, setEditTargetDraft] = useState<string[]>([]);

  const load = useCallback(async () => {
    if (DEMO) { setLoading(false); return; }
    try {
      const [w, p, a] = await Promise.all([
        automationApi.list(),
        api.listProjects(),
        socialApi.list().catch(() => []),
      ]);
      setItems(w);
      setProjects(p);
      setAccounts(
        (a as SocialAccount[]).filter(
          (x) => x.platform !== "google_drive" && x.status === "connected" && x.publishing_enabled,
        ),
      );
      setErr(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not load automations");
    } finally { setLoading(false); }
  }, []);

  useEffect(() => { load(); }, [load]);

  // Sources belong to the selected project; fetch them when it changes.
  useEffect(() => {
    setSourceId("");
    setSources([]);
    if (!projectId || DEMO) return;
    api.getProject(projectId)
      .then((p) => setSources((p.sources ?? []).filter((s) => s.import_status === "ready")))
      .catch(() => setSources([]));
  }, [projectId]);

  async function create() {
    if (!name.trim()) { setErr("Give the automation a name."); return; }
    setBusy("create"); setErr(null); setNote(null);
    try {
      const parsedInterval = Number(intervalMinutes);
      const schedule = Number.isFinite(parsedInterval) && parsedInterval >= 15
        ? {
            intervalMinutes: parsedInterval,
            maxPerDay: Math.max(1, Math.min(50, maxPerDay || 3)),
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
          }
        : null;
      await automationApi.create({
        name: name.trim(),
        project_id: projectId || null,
        source_id: sourceId || null,
        mode,
        settings: { clip_count: clipCount, privacy, aspect_ratio: "9:16", default_hashtags: ["#Shorts"] },
        target_account_ids: targetIds,
        schedule,
      });
      setName(""); setProjectId(""); setSourceId(""); setMode("manual");
      setClipCount(5); setPrivacy("private"); setIntervalMinutes(""); setMaxPerDay(3);
      setTargetIds([]); setCreating(false);
      setNote("Automation created.");
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not create the automation");
    } finally { setBusy(null); }
  }

  async function act(key: string, fn: () => Promise<unknown>, okNote: string) {
    setBusy(key); setErr(null); setNote(null);
    try {
      await fn();
      setNote(okNote);
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "That action failed");
    } finally { setBusy(null); }
  }

  if (DEMO) {
    return (
      <>
        <div className="page-head">
          <div>
            <h1 className="page-title">Automations</h1>
            <p className="page-subtitle">Reusable pipelines with pause, resume and run history.</p>
          </div>
        </div>
        <InlineNote>Preview mode — automations need the live backend.</InlineNote>
      </>
    );
  }

  if (loading) return <Card><LoadingBlock label="Loading automations…" /></Card>;
  if (err && items.length === 0) return <ErrorState message={err} action={<Button onClick={load}>Try again</Button>} />;

  return (
    <div className="automations">
      <div className="page-head">
        <div>
          <h1 className="page-title">Automations</h1>
          <p className="page-subtitle">
            A saved pipeline you can run repeatedly. Every run keeps a checkpoint trail, so a
            failure never repeats transcription or AI analysis you already paid for.
          </p>
        </div>
        <div className="page-head__actions">
          <Button onClick={load}>Refresh</Button>
          <Button variant="primary" onClick={() => setCreating((v) => !v)}>
            {creating ? "Cancel" : "New automation"}
          </Button>
        </div>
      </div>

      <InlineError>{err}</InlineError>
      {note && <InlineNote>{note}</InlineNote>}

      {creating && (
        <Card title="New automation" description="Pick a source and how much autonomy the system has.">
          <div className="settings-form">
            <Field label="Name" htmlFor="auto-name" required>
              <input id="auto-name" className="input" value={name} maxLength={120}
                onChange={(e) => setName(e.target.value)} placeholder="Weekly podcast clips" />
            </Field>
            <Field label="Clips per run" htmlFor="auto-count" hint="1–10.">
              <input id="auto-count" className="input" type="number" min={1} max={10}
                value={clipCount} onChange={(e) => setClipCount(Number(e.target.value))} />
            </Field>
            <Field label="Project" htmlFor="auto-project" hint="The video this automation processes.">
              <select id="auto-project" className="select" value={projectId}
                onChange={(e) => setProjectId(e.target.value)}>
                <option value="">Choose a project…</option>
                {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </Field>
            <Field label="Ready source" htmlFor="auto-source"
              hint={projectId ? (sources.length ? "Only uploaded sources that finished importing are listed." : "No ready source in this project yet.") : "Choose a project first."}>
              <select id="auto-source" className="select" value={sourceId}
                onChange={(e) => setSourceId(e.target.value)} disabled={!sources.length}>
                <option value="">Choose a source…</option>
                {sources.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.original_filename ?? s.provider} — {Math.round(s.duration_seconds ?? 0)}s
                  </option>
                ))}
              </select>
            </Field>

            <Field label="YouTube privacy" htmlFor="auto-privacy">
              <select id="auto-privacy" className="select" value={privacy}
                onChange={(e) => setPrivacy(e.target.value as "private" | "unlisted" | "public")}>
                <option value="private">Private</option>
                <option value="unlisted">Unlisted</option>
                <option value="public">Public</option>
              </select>
            </Field>
            <Field label="Schedule (optional)" htmlFor="auto-interval" hint="Leave manual-only unless you want recurring runs.">
              <select id="auto-interval" className="select" value={intervalMinutes}
                onChange={(e) => setIntervalMinutes(e.target.value)}>
                <option value="">Manual runs only</option>
                <option value="60">Every hour</option>
                <option value="360">Every 6 hours</option>
                <option value="720">Every 12 hours</option>
                <option value="1440">Daily</option>
                <option value="10080">Weekly</option>
              </select>
            </Field>
            {intervalMinutes && (
              <Field label="Max runs per day" htmlFor="auto-maxday" hint="Safety cap against runaway AI spend.">
                <input id="auto-maxday" className="input" type="number" min={1} max={50}
                  value={maxPerDay} onChange={(e) => setMaxPerDay(Number(e.target.value) || 1)} />
              </Field>
            )}

            <div className="settings-form__foot" style={{ gridColumn: "1 / -1" }}>
              <span className="hint">Publishing mode</span>
            </div>
          </div>

          <div className="mode-grid" role="radiogroup" aria-label="Publishing mode">
            {MODES.map((m) => (
              <button
                key={m.id} type="button" role="radio" aria-checked={mode === m.id}
                className={`mode-card ${mode === m.id ? "mode-card--active" : ""}`}
                onClick={() => setMode(m.id)}
              >
                <strong>{m.label}</strong>
                <span>{m.body}</span>
                {m.warning && <span className="mode-card__flag">{m.warning}</span>}
              </button>
            ))}
          </div>

          <div className="mt-4">
            <Field label="Target accounts" htmlFor="auto-accounts"
              hint={accounts.length
                ? "Rendered Shorts hand off to the publishing queue for these connected channels."
                : "Connect a YouTube or Instagram account first in Social accounts."}>
              <div className="stack gap-2" id="auto-accounts">
                {accounts.length === 0 && (
                  <Link className="btn btn--secondary btn--sm" to="/social-accounts">Connect YouTube or Instagram</Link>
                )}
                {accounts.map((a) => (
                  <label key={a.id} className="row gap-2" style={{ cursor: "pointer" }}>
                    <input
                      type="checkbox" className="checkbox"
                      checked={targetIds.includes(a.id)}
                      onChange={(e) => setTargetIds((prev) =>
                        e.target.checked ? [...prev, a.id] : prev.filter((x) => x !== a.id))}
                    />
                    <span className="text-sm">
                      {a.platform} — {a.display_name ?? a.username ?? a.external_account_id}
                    </span>
                  </label>
                ))}
              </div>
            </Field>
          </div>

          <div className="settings-form__foot mt-4">
            <Link className="btn btn--secondary btn--sm" to="/new">Need a source? Create one</Link>
            <Button variant="primary" onClick={create} disabled={busy === "create" || !name.trim()} loading={busy === "create"}>
              Create automation
            </Button>
          </div>
        </Card>
      )}

      {items.length === 0 && !creating ? (
        <EmptyState
          icon="⟳"
          title="No automations yet"
          description="Create one to save a processing pipeline you can run again, pause, or resume after a failure."
          action={<Button variant="primary" onClick={() => setCreating(true)}>New automation</Button>}
        />
      ) : (
        <div className="auto-list">
          {items.map((w) => {
            const run = w.last_run;
            const running = run?.status === "running";
            return (
              <div key={w.id} className={`auto-card ${w.enabled ? "" : "auto-card--paused"}`}>
                <div className="auto-card__head">
                  <div>
                    <div className="auto-card__title">{w.name}</div>
                    <div className="auto-card__sub">
                      {w.project_id ? <Link to={`/projects/${w.project_id}`}>Open project</Link> : "No project attached"} ·{" "}
                      {w.target_account_ids.length} target account(s)
                      {typeof w.settings?.privacy === "string" ? ` · privacy: ${w.settings.privacy}` : ""}
                    </div>
                  </div>
                  <div className="auto-card__badges">
                    <Badge tone={w.enabled ? "success" : "neutral"}>{w.enabled ? "active" : "paused"}</Badge>
                    <Badge tone={w.mode === "auto" ? "warning" : "info"}>{MODE_LABEL[w.mode]}</Badge>
                    {run && <StatusBadge status={run.status} />}
                  </div>
                </div>

                <dl className="auto-card__meta">
                  <div>
                    <dt>Last run</dt>
                    <dd>{run ? new Date(run.started_at).toLocaleString() : "never"}</dd>
                  </div>
                  <div>
                    <dt>Checkpoint</dt>
                    <dd className="run-row__checkpoint">{run?.checkpoint ?? "—"}</dd>
                  </div>
                  <div>
                    <dt>Clips per run</dt>
                    <dd>{String(w.settings?.clip_count ?? 5)}</dd>
                  </div>
                  <div>
                    <dt>Next scheduled</dt>
                    <dd>{w.next_run_at ? new Date(w.next_run_at).toLocaleString() : "Manual only"}</dd>
                  </div>
                </dl>

                {editingTargetsFor === w.id && (
                  <div className="mb-3 stack gap-2">
                    <span className="hint">Select connected channels for this automation:</span>
                    {accounts.length === 0 ? (
                      <Link className="btn btn--secondary btn--sm" to="/social-accounts">Connect YouTube or Instagram first</Link>
                    ) : (
                      accounts.map((a) => (
                        <label key={a.id} className="row gap-2" style={{ cursor: "pointer" }}>
                          <input
                            type="checkbox"
                            className="checkbox"
                            checked={editTargetDraft.includes(a.id)}
                            onChange={(e) => setEditTargetDraft((prev) =>
                              e.target.checked ? [...prev, a.id] : prev.filter((x) => x !== a.id))}
                          />
                          <span className="text-sm">{a.platform} — {a.display_name ?? a.username ?? a.external_account_id}</span>
                        </label>
                      ))
                    )}
                    <div className="row gap-2">
                      <Button
                        size="sm"
                        variant="primary"
                        onClick={async () => {
                          await act(`${w.id}-targets`, () => automationApi.update(w.id, { target_account_ids: editTargetDraft }), "Target channels updated.");
                          setEditingTargetsFor(null);
                        }}
                      >
                        Save channels
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setEditingTargetsFor(null)}>Cancel</Button>
                    </div>
                  </div>
                )}

                <div className="auto-card__actions">
                  <Button
                    size="sm" variant="primary"
                    disabled={running || busy === w.id || !w.enabled}
                    loading={busy === w.id}
                    onClick={() => act(w.id, () => automationApi.run(w.id), `“${w.name}” started.`)}
                  >
                    {running ? "Running…" : "Run now"}
                  </Button>
                  {running && run && (
                    <Button
                      size="sm" variant="secondary"
                      onClick={() => act(`${w.id}-cancel`, () => automationApi.cancelRun(w.id, run.id), "Run cancelled.")}
                    >
                      Cancel run
                    </Button>
                  )}
                  <Button
                    size="sm" variant="secondary"
                    onClick={() => {
                      setEditingTargetsFor(editingTargetsFor === w.id ? null : w.id);
                      setEditTargetDraft(w.target_account_ids);
                    }}
                  >
                    Channels ({w.target_account_ids.length})
                  </Button>
                  <Button
                    size="sm" variant="secondary"
                    onClick={() => act(`${w.id}-toggle`,
                      () => (w.enabled ? automationApi.pause(w.id) : automationApi.resume(w.id)),
                      w.enabled ? "Automation paused." : "Automation resumed.")}
                  >
                    {w.enabled ? "Pause" : "Resume"}
                  </Button>
                  <Button
                    size="sm" variant="secondary"
                    onClick={() => {
                      const next: AutomationMode = w.mode === "manual" ? "bulk" : w.mode === "bulk" ? "auto" : "manual";
                      act(`${w.id}-mode`, () => automationApi.update(w.id, { mode: next }), `Mode set to ${MODE_LABEL[next]}.`);
                    }}
                  >
                    Mode: {MODE_LABEL[w.mode]}
                  </Button>
                  <Button
                    size="sm" variant="danger"
                    onClick={() => {
                      if (!window.confirm(`Delete “${w.name}”? Its run history is removed too.`)) return;
                      act(`${w.id}-delete`, () => automationApi.remove(w.id), "Automation deleted.");
                    }}
                  >
                    Delete
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {items.length > 0 && (
        <Card title="How automation consent works" description="Nothing publishes without permission you granted explicitly.">
          <ul className="policy">
            <li><span>Manual approval</span><Badge tone="success">Default</Badge></li>
            <li><span>Automatic publishing needs a connected target account</span><Badge tone="neutral">Enforced by the API</Badge></li>
            <li><span>A paused automation cannot be started</span><Badge tone="neutral">Enforced by the API</Badge></li>
            <li><span>One run at a time per automation</span><Badge tone="neutral">Prevents double spend</Badge></li>
          </ul>
        </Card>
      )}
    </div>
  );
}
