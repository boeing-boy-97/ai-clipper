import { useEffect, useState } from "react";
import { publishingApi, socialApi, type SocialAccount } from "../services/integrations";
import type { Clip } from "../types";
import { Modal } from "./modals/Modal";
import { Button } from "./forms/Button";
import { Field } from "./forms/Field";
import { Badge } from "./feedback/StatusBadge";
import { InlineError, InlineNote } from "./feedback/States";
import "./PublishDialog.css";

/**
 * Creates one publishing job per selected account for one clip.
 * Jobs land as `pending_approval` — nothing is posted until a human approves.
 */
export function PublishDialog({ clip, onClose, onCreated }: {
  clip: Clip; onClose: () => void; onCreated?: () => void;
}) {
  const [accounts, setAccounts] = useState<SocialAccount[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [when, setWhen] = useState<"now" | "schedule">("now");
  const [scheduledAt, setScheduledAt] = useState("");
  const [privacy, setPrivacy] = useState<"private" | "unlisted" | "public">("private");
  const [title, setTitle] = useState(clip.title);
  const [caption, setCaption] = useState(clip.caption_text ?? "");
  const [hashtags, setHashtags] = useState("");
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<number | null>(null);
  const [suggesting, setSuggesting] = useState(false);
  const [suggestError, setSuggestError] = useState<string | null>(null);
  const [suggestNote, setSuggestNote] = useState<string | null>(null);
  const [usedAI, setUsedAI] = useState<boolean | null>(null);
  const [platforms, setPlatforms] = useState<("youtube" | "instagram" | "tiktok")[]>(["youtube", "instagram"]);

  useEffect(() => {
    socialApi.list()
      .then((list) => {
        const usable = list.filter((a) => a.status === "connected" && a.publishing_enabled);
        setAccounts(usable);
        setSelected(usable.map((a) => a.id));
      })
      .catch((e) => setErr(e instanceof Error ? e.message : "Could not load accounts"))
      .finally(() => setLoading(false));
  }, []);

  /** Ask the backend for platform-shaped copy for the accounts actually selected. */
  async function suggest(regenerate = false) {
    setSuggesting(true); setSuggestError(null); setSuggestNote(null);
    try {
      const wanted = Array.from(new Set(
        accounts.filter((a) => selected.includes(a.id)).map((a) => a.platform as "youtube" | "instagram" | "tiktok"),
      ));
      const targets = wanted.filter((p) => ["youtube", "instagram", "tiktok"].includes(p));
      const r = await publishingApi.suggestMetadata(clip.id, targets.length ? targets : ["youtube", "instagram"], regenerate);
      setPlatforms(targets.length ? targets : ["youtube", "instagram"]);
      setUsedAI(r.source === "ai");
      setSuggestNote(
        r.source === "ai"
          ? "Suggested copy loaded — review it before publishing."
          : "No AI key is configured, so this is your clip's own title and transcript. Edit it before publishing.",
      );
      // Prefer YouTube copy for the title, Instagram/TikTok for the caption.
      const t = r.youtube?.title ?? r.instagram?.caption ?? r.tiktok?.caption ?? title;
      const c = r.youtube?.description || r.instagram?.caption || r.tiktok?.caption || caption;
      const tags = [...(r.youtube?.hashtags ?? []), ...(r.instagram?.hashtags ?? []), ...(r.tiktok?.hashtags ?? [])];
      setTitle(t.slice(0, 100));
      setCaption(c.slice(0, 2200));
      setHashtags(Array.from(new Set(tags)).join(" "));
    } catch (e) {
      setSuggestError(e instanceof Error ? e.message : "Could not generate suggestions");
    } finally { setSuggesting(false); }
  }

  const scheduleInvalid = when === "schedule" && !scheduledAt;
  const canSubmit = selected.length > 0 && !busy && !scheduleInvalid && title.trim().length > 0;

  async function submit() {
    setBusy(true); setErr(null);
    try {
      const jobs = await publishingApi.create({
        clip_ids: [clip.id],
        social_account_ids: selected,
        when,
        scheduled_at: when === "schedule" ? new Date(scheduledAt).toISOString() : undefined,
        privacy,
        metadata: {
          title,
          caption,
          description: platforms.includes("instagram") && !platforms.includes("youtube") ? "" : caption,
          hashtags: hashtags.split(/[\s,]+/).filter(Boolean),
        },
      });
      setDone(jobs.length);
      onCreated?.();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not create the publishing job");
    } finally { setBusy(false); }
  }

  return (
    <Modal
      open
      onClose={onClose}
      title={done !== null ? "Publishing jobs created" : "Publish clip"}
      description={done !== null ? undefined : clip.title}
      width={560}
      footer={done !== null ? (
        <Button variant="primary" onClick={onClose}>Done</Button>
      ) : (
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={submit} disabled={!canSubmit} loading={busy}>
            {busy ? "Creating…" : `Queue ${selected.length} post${selected.length === 1 ? "" : "s"}`}
          </Button>
        </>
      )}
    >
      {done !== null ? (
        <div className="publish-done">
          <Badge tone="success">Queued</Badge>
          <p>
            {done} publishing job{done === 1 ? "" : "s"} created. They are waiting in your
            publishing queue for approval — nothing is posted automatically.
          </p>
        </div>
      ) : (
        <div className="publish-form">
          <div>
            <p className="label">Destinations</p>
            {loading ? (
              <p className="hint">Loading connected accounts…</p>
            ) : accounts.length === 0 ? (
              <InlineNote tone="warning">
                No connected, publishing-enabled accounts. Connect YouTube or Instagram in
                Social accounts, then enable publishing for that account.
              </InlineNote>
            ) : (
              <ul className="publish-accounts">
                {accounts.map((a) => (
                  <li key={a.id}>
                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        checked={selected.includes(a.id)}
                        onChange={(e) => setSelected((s) => e.target.checked ? [...s, a.id] : s.filter((x) => x !== a.id))}
                      />
                      <span>
                        <Badge tone="info">{a.platform}</Badge>{" "}
                        {a.display_name ?? a.external_account_id}
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="publish-suggest">
            <div>
              <strong>Copy</strong>
              <p>Generate platform-shaped copy for the accounts you selected, then edit it.</p>
            </div>
            <div className="publish-suggest__actions">
              {usedAI !== null && (
                <Badge tone={usedAI ? "success" : "warning"}>{usedAI ? "AI written" : "From your clip"}</Badge>
              )}
              <Button size="sm" variant="secondary" onClick={() => suggest(false)} disabled={suggesting} loading={suggesting}>
                {suggesting ? "Writing…" : "Suggest copy"}
              </Button>
            </div>
          </div>
          {suggestNote && <InlineNote>{suggestNote}</InlineNote>}
          {suggestError && <InlineError>{suggestError}</InlineError>}

          <Field label="Title" htmlFor="pub-title" required hint="YouTube title; Instagram uses the caption.">
            <input id="pub-title" className="input" value={title} maxLength={100} onChange={(e) => setTitle(e.target.value)} />
          </Field>

          <Field label="Caption / description" htmlFor="pub-caption" hint={`${caption.length}/2200`}>
            <textarea id="pub-caption" className="textarea" value={caption} maxLength={2200}
              onChange={(e) => setCaption(e.target.value)} />
          </Field>

          <Field label="Hashtags" htmlFor="pub-tags" hint="Space separated, e.g. #podcast #shorts">
            <input id="pub-tags" className="input" value={hashtags} onChange={(e) => setHashtags(e.target.value)} />
          </Field>

          <div className="publish-grid">
            <Field label="When" htmlFor="pub-when">
              <select id="pub-when" className="select" value={when} onChange={(e) => setWhen(e.target.value as "now" | "schedule")}>
                <option value="now">As soon as I approve</option>
                <option value="schedule">At a specific time</option>
              </select>
            </Field>
            <Field label="Privacy" htmlFor="pub-privacy">
              <select id="pub-privacy" className="select" value={privacy} onChange={(e) => setPrivacy(e.target.value as typeof privacy)}>
                <option value="private">Private</option>
                <option value="unlisted">Unlisted</option>
                <option value="public">Public</option>
              </select>
            </Field>
          </div>

          {when === "schedule" && (
            <Field label="Publish at" htmlFor="pub-at" required error={scheduleInvalid ? "Choose a date and time." : null}>
              <input id="pub-at" className="input" type="datetime-local" value={scheduledAt}
                onChange={(e) => setScheduledAt(e.target.value)} />
            </Field>
          )}

          <InlineError>{err}</InlineError>

          <p className="hint">
            You have the final say: jobs land in the queue as “pending approval”. Nothing is
            posted until you approve it.
          </p>
        </div>
      )}
    </Modal>
  );
}
