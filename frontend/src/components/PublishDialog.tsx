import { useEffect, useState } from "react";
import { publishingApi, socialApi, type SocialAccount } from "../services/integrations";
import type { Clip } from "../types";
import { Button, ErrorNote, Field, Pill, input } from "./ui";

/** Creates one publishing job per selected account for one clip. */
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
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<number | null>(null);

  useEffect(() => {
    socialApi.list()
      .then((list) => {
        const usable = list.filter((a) => a.status === "connected" && a.publishing_enabled);
        setAccounts(usable);
        setSelected(usable.map((a) => a.id));
      })
      .catch((e) => setErr(e.message));
  }, []);

  async function submit() {
    setBusy(true); setErr(null);
    try {
      const jobs = await publishingApi.create({
        clip_ids: [clip.id],
        social_account_ids: selected,
        when,
        scheduled_at: when === "schedule" && scheduledAt ? new Date(scheduledAt).toISOString() : undefined,
        privacy,
        metadata: {
          title,
          caption,
          description: caption,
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
    <div style={{ position: "fixed", inset: 0, background: "rgba(4,5,8,.72)", display: "grid", placeItems: "center", padding: 18, zIndex: 50 }}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div style={{ background: "var(--panel)", border: "1px solid var(--border)", borderRadius: 16, padding: 22, width: "100%", maxWidth: 540, maxHeight: "90vh", overflowY: "auto", display: "grid", gap: 14 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <strong style={{ fontSize: 16 }}>Publish “{clip.title}”</strong>
          <button onClick={onClose} style={{ background: "none", border: 0, color: "var(--muted)", cursor: "pointer", fontSize: 18 }}>×</button>
        </div>

        {done !== null ? (
          <div style={{ display: "grid", gap: 12 }}>
            <div style={{ color: "#6ee7b7", fontSize: 14 }}>
              ✓ {done} publishing job{done === 1 ? "" : "s"} created — they are waiting in your publishing queue for approval.
            </div>
            <Button onClick={onClose}>Done</Button>
          </div>
        ) : (
          <>
            <div>
              <div style={{ fontSize: 12.5, color: "var(--muted)", marginBottom: 8 }}>Destinations</div>
              {accounts.length === 0 ? (
                <div style={{ fontSize: 13, color: "#ffd479" }}>
                  No connected accounts. Connect YouTube or Instagram first.
                </div>
              ) : (
                <div style={{ display: "grid", gap: 6 }}>
                  {accounts.map((a) => (
                    <label key={a.id} style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13 }}>
                      <input type="checkbox" checked={selected.includes(a.id)}
                        onChange={(e) => setSelected((s) => e.target.checked ? [...s, a.id] : s.filter((x) => x !== a.id))} />
                      <Pill tone="ok">{a.platform}</Pill>
                      {a.display_name ?? a.external_account_id}
                    </label>
                  ))}
                </div>
              )}
            </div>

            <Field label="Title (YouTube)">
              <input style={input} value={title} maxLength={100} onChange={(e) => setTitle(e.target.value)} />
            </Field>
            <Field label="Caption / description" hint="Instagram uses this as the Reel caption.">
              <textarea style={{ ...input, minHeight: 84, resize: "vertical" }} value={caption} maxLength={2200}
                onChange={(e) => setCaption(e.target.value)} />
            </Field>
            <Field label="Hashtags" hint="Space separated, e.g. #ai #shorts">
              <input style={input} value={hashtags} onChange={(e) => setHashtags(e.target.value)} />
            </Field>

            <div style={{ display: "grid", gap: 12, gridTemplateColumns: "1fr 1fr" }}>
              <Field label="When">
                <select style={input} value={when} onChange={(e) => setWhen(e.target.value as "now" | "schedule")}>
                  <option value="now">As soon as I approve</option>
                  <option value="schedule">At a specific time</option>
                </select>
              </Field>
              <Field label="Privacy">
                <select style={input} value={privacy} onChange={(e) => setPrivacy(e.target.value as typeof privacy)}>
                  <option value="private">Private</option>
                  <option value="unlisted">Unlisted</option>
                  <option value="public">Public</option>
                </select>
              </Field>
            </div>
            {when === "schedule" && (
              <Field label="Publish at">
                <input style={input} type="datetime-local" value={scheduledAt} onChange={(e) => setScheduledAt(e.target.value)} />
              </Field>
            )}

            <ErrorNote>{err}</ErrorNote>
            <Button onClick={submit} disabled={busy || selected.length === 0}>
              {busy ? "Creating…" : `Create ${selected.length} publishing job${selected.length === 1 ? "" : "s"}`}
            </Button>
            <p style={{ margin: 0, fontSize: 11.5, color: "var(--muted)" }}>
              You have the final say: jobs land in the queue as “pending approval”. Nothing is posted until you approve.
            </p>
          </>
        )}
      </div>
    </div>
  );
}
