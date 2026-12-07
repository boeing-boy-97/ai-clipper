import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { publishingApi, socialApi, type PublishingJob, type SocialAccount } from "../services/integrations";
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
  const [createdJobs, setCreatedJobs] = useState<PublishingJob[] | null>(null);
  const [uploadNow, setUploadNow] = useState(false);
  const [publishedUrls, setPublishedUrls] = useState<string[]>([]);
  const [suggesting, setSuggesting] = useState(false);
  const [suggestError, setSuggestError] = useState<string | null>(null);
  const [suggestNote, setSuggestNote] = useState<string | null>(null);
  const [usedAI, setUsedAI] = useState<boolean | null>(null);

  useEffect(() => {
    socialApi.list()
      .then((list) => {
        const usable = list.filter(
          (a) => a.platform !== "google_drive" && a.status === "connected" && a.publishing_enabled,
        );
        setAccounts(usable);
        setSelected(usable.map((a) => a.id));
        if (clip.aspect_ratio === "9:16" && usable.some((a) => a.platform === "youtube")) {
          setHashtags((prev) => (prev.trim() ? prev : "#Shorts"));
        }
      })
      .catch((e) => setErr(e instanceof Error ? e.message : "Could not load accounts"))
      .finally(() => setLoading(false));
  }, [clip.aspect_ratio]);

  /** Ask the backend for platform-shaped copy for the accounts actually selected. */
  async function suggest(regenerate = false) {
    setSuggesting(true); setSuggestError(null); setSuggestNote(null);
    try {
      const wanted = Array.from(new Set(
        accounts.filter((a) => selected.includes(a.id)).map((a) => a.platform as "youtube" | "instagram" | "tiktok"),
      ));
      const targets = wanted.filter((p) => ["youtube", "instagram", "tiktok"].includes(p));
      const r = await publishingApi.suggestMetadata(clip.id, targets.length ? targets : ["youtube", "instagram"], regenerate);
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
      if (clip.aspect_ratio === "9:16" && targets.includes("youtube") && !tags.some((x) => x.toLowerCase() === "#shorts")) {
        tags.push("#Shorts");
      }
      setTitle(t.slice(0, 100));
      setCaption(c.slice(0, 2200));
      setHashtags(Array.from(new Set(tags)).join(" "));
    } catch (e) {
      setSuggestError(e instanceof Error ? e.message : "Could not generate suggestions");
    } finally { setSuggesting(false); }
  }

  const scheduleInvalid = when === "schedule" && !scheduledAt;
  const canSubmit = selected.length > 0 && !busy && !scheduleInvalid && title.trim().length > 0;
  const selectedPlatforms = accounts.filter((a) => selected.includes(a.id)).map((a) => a.platform);
  const includesYoutube = selectedPlatforms.includes("youtube");

  async function submit() {
    setBusy(true); setErr(null);
    try {
      const cleanDescription = caption.trim() || title.trim();
      const parsedHashtags = hashtags.split(/[\s,]+/).filter(Boolean);
      const jobs = await publishingApi.create({
        clip_ids: [clip.id],
        social_account_ids: selected,
        when,
        scheduled_at: when === "schedule" ? new Date(scheduledAt).toISOString() : undefined,
        privacy,
        metadata: {
          title: title.trim(),
          caption: cleanDescription,
          description: cleanDescription,
          hashtags: parsedHashtags,
        },
      });
      const liveUrls: string[] = [];
      if (when === "now" && uploadNow && jobs.length > 0) {
        const errors: string[] = [];
        for (const j of jobs) {
          try {
            const res = await publishingApi.publishNow(j.id);
            if (res.job?.external_post_url) liveUrls.push(res.job.external_post_url);
            else if (res.job?.last_error_message) errors.push(`${j.platform}: ${res.job.last_error_message}`);
          } catch (e) {
            errors.push(`${j.platform}: ${e instanceof Error ? e.message : "Upload queued"}`);
          }
        }
        if (errors.length) setErr(errors.join(" · "));
      }
      setPublishedUrls(liveUrls);
      setCreatedJobs(jobs);
      onCreated?.();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not create the publishing job");
    } finally { setBusy(false); }
  }

  const done = createdJobs !== null ? createdJobs.length : null;

  return (
    <Modal
      open
      onClose={onClose}
      title={done !== null ? (publishedUrls.length > 0 ? "Published!" : "Publishing jobs created") : "Publish clip"}
      description={done !== null ? undefined : clip.title}
      width={560}
      footer={done !== null ? (
        <>
          <Link className="btn btn--secondary btn--md" to="/publishing" onClick={onClose}>Open queue</Link>
          <Button variant="primary" onClick={onClose}>Done</Button>
        </>
      ) : (
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={submit} disabled={!canSubmit} loading={busy}>
            {busy
              ? (uploadNow && when === "now" ? "Uploading…" : "Creating…")
              : (uploadNow && when === "now"
                ? `Approve & upload ${selected.length} post${selected.length === 1 ? "" : "s"}`
                : `Queue ${selected.length} post${selected.length === 1 ? "" : "s"}`)}
          </Button>
        </>
      )}
    >
      {done !== null ? (
        <div className="publish-done">
          <Badge tone="success">{publishedUrls.length > 0 ? "Live" : "Queued"}</Badge>
          {publishedUrls.length > 0 ? (
            <div className="stack gap-2">
              <p>Uploaded directly through the platform API:</p>
              {publishedUrls.map((u) => (
                <a key={u} href={u} target="_blank" rel="noreferrer" className="text-sm">{u} →</a>
              ))}
            </div>
          ) : (
            <p>
              {done} publishing job{done === 1 ? "" : "s"} created.{" "}
              {when === "schedule"
                ? "Scheduled posts will publish automatically at the chosen time."
                : uploadNow
                  ? "Check the publishing queue for upload status or error details."
                  : "They are waiting in your publishing queue for approval — nothing is posted automatically."}
            </p>
          )}
          <InlineError>{err}</InlineError>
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

          {when === "now" && accounts.length > 0 && (
            <label className="checkbox-row">
              <input type="checkbox" checked={uploadNow} onChange={(e) => setUploadNow(e.target.checked)} />
              <span>
                Approve and upload immediately{includesYoutube && clip.aspect_ratio === "9:16" ? " as a YouTube Short" : ""} (skip waiting in the approval tab).
              </span>
            </label>
          )}

          <InlineError>{err}</InlineError>

          <p className="hint">
            {uploadNow && when === "now"
              ? "Your clip will be uploaded right away using the connected channel's official OAuth token."
              : "You have the final say: jobs land in the queue as “pending approval”. Nothing is posted until you approve it."}
          </p>
        </div>
      )}
    </Modal>
  );
}
