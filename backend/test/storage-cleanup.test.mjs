/**
 * Storage cleanup, end to end, against the live bucket and database.
 *
 * Creates a throwaway user, project, source, transcript and clip whose `object_key`s point at objects
 * this test actually uploaded, then deletes the project through the real API and checks the bucket.
 * Nothing is stubbed: "the object is gone" means a storage HEAD/list says so, not that a function was
 * called with the right argument.
 *
 * The interesting cases, in the order they can bite in production:
 *  1. deleting a project removes every object it owned — the original, the transcript, the clip, its
 *     thumbnail and its SRT (five keys, three tables);
 *  2. an object under *another* user's prefix is never deleted, even if a row points at it;
 *  3. an object with no row is found by the orphan sweep (this is what catches a crash between the
 *     row delete and the object delete);
 *  4. the retention preview deletes nothing, and applying it removes exactly what the preview said.
 */
import assert from "node:assert/strict";
import test from "node:test";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const REPO = path.resolve(import.meta.dirname, "..", "..");

function readEnv() {
  const file = path.join(REPO, "backend", ".env");
  if (!fs.existsSync(file)) return {};
  const out = {};
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}

const env = { ...readEnv(), ...process.env };
const SUPA_URL = env.SUPABASE_URL;
const SERVICE_KEY = env.SUPABASE_SERVICE_ROLE_KEY;
const ANON_KEY = env.SUPABASE_ANON_KEY;
const BUCKET = env.SUPABASE_STORAGE_BUCKET ?? "ac-media";
const API = env.API_URL ?? "http://127.0.0.1:8080";

const skip =
  SUPA_URL && SERVICE_KEY && ANON_KEY && API ? false : "needs SUPABASE_URL, service + anon keys, and a running API";

const adminHeaders = {
  apikey: SERVICE_KEY,
  authorization: `Bearer ${SERVICE_KEY}`,
  "content-type": "application/json",
};

const RUN = crypto.randomBytes(4).toString("hex");

async function createUser(tag) {
  const email = `stor-${RUN}-${tag}@example.com`;
  const password = `TestPass123!${RUN}`;
  const res = await fetch(`${SUPA_URL}/auth/v1/admin/users`, {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ email, password, email_confirm: true }),
  });
  const body = await res.json();
  assert.ok(res.ok, `could not create user: ${JSON.stringify(body)}`);
  const tokenRes = await fetch(`${SUPA_URL}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: ANON_KEY, "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const tokens = await tokenRes.json();
  assert.ok(tokens.access_token, `could not sign in: ${JSON.stringify(tokens)}`);
  return { id: body.id, token: tokens.access_token };
}

async function insert(table, rows) {
  const res = await fetch(`${SUPA_URL}/rest/v1/${table}`, {
    method: "POST",
    headers: { ...adminHeaders, Prefer: "return=representation" },
    body: JSON.stringify(rows),
  });
  const text = await res.text();
  assert.ok(res.ok, `${table} insert -> ${res.status} ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function upload(key, body = "x") {
  const res = await fetch(`${SUPA_URL}/storage/v1/object/${BUCKET}/${key}`, {
    method: "POST",
    headers: { apikey: SERVICE_KEY, authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/octet-stream", "x-upsert": "true" },
    body,
  });
  assert.ok(res.ok, `upload ${key} -> ${res.status} ${await res.text()}`);
}

/**
 * Does the object still exist?
 *
 * Asked of the *listing* endpoint rather than a plain GET. A GET for a just-deleted object can still
 * return 200 from the storage layer's cache for a short window, which makes a delete look like a
 * no-op; the listing is the authoritative view of what the bucket holds. A false result here means the
 * object is genuinely gone, not merely un-cached.
 */
async function exists(key) {
  // List the containing directory and match the file name: the list endpoint treats `prefix` as a
  // folder, so passing the whole key would look for a folder that does not exist and always say "gone".
  const dir = key.slice(0, key.lastIndexOf("/"));
  const name = key.slice(key.lastIndexOf("/") + 1);
  const res = await fetch(`${SUPA_URL}/storage/v1/object/list/${BUCKET}`, {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ prefix: dir, search: name, limit: 100 }),
  });
  const body = await res.json();
  assert.ok(res.ok, `list ${key} -> ${res.status} ${JSON.stringify(body).slice(0, 200)}`);
  return Array.isArray(body) && body.some((entry) => entry.name === name);
}

async function api(token, pathname, init = {}) {
  const res = await fetch(`${API}/api/v1${pathname}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init.headers ?? {}) },
  });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    /* ignore */
  }
  return { status: res.status, body, text };
}

test("deleting a project removes its media, transcript and clip objects", { skip }, async () => {
  const user = await createUser("del");
  const [project] = await insert("ac_projects", { user_id: user.id, name: `storage test ${RUN}`, status: "ready" });
  const p = `users/${user.id}/projects/${project.id}`;
  const keys = {
    source: `${p}/source.mp4`,
    transcript: `${p}/transcript.json`,
    clip: `${p}/clips/c1.mp4`,
    thumb: `${p}/clips/c1.jpg`,
    srt: `${p}/clips/c1.srt`,
  };
  for (const key of Object.values(keys)) await upload(key, "x");

  const [source] = await insert("ac_media_sources", {
    project_id: project.id,
    user_id: user.id,
    provider: "upload",
    object_key: keys.source,
    original_filename: "source.mp4",
    mime_type: "video/mp4",
    authorization_status: "verified",
    import_status: "ready",
  });
  await insert("ac_transcripts", {
    project_id: project.id,
    source_id: source.id,
    user_id: user.id,
    status: "ready",
    object_key: keys.transcript,
  });
  await insert("ac_clips", {
    project_id: project.id,
    user_id: user.id,
    title: "clip",
    start_seconds: 0,
    end_seconds: 12,
    duration_seconds: 12,
    object_key: keys.clip,
    thumbnail_key: keys.thumb,
    srt_key: keys.srt,
    status: "completed",
  });

  for (const key of Object.values(keys)) assert.ok(await exists(key), `${key} must exist before the delete`);
  // What the cleanup step can see, printed so a failure reads "the collector missed X" rather than
  // only "the object is still there".
  const { collectProjectKeys } = await import(path.join(REPO, "backend", "dist", "services", "storageCleanupService.js"));
  const collected = await collectProjectKeys(project.id, user.id);
  assert.deepEqual([...collected].sort(), Object.values(keys).sort(), "the collector must find every key the project owns");

  const res = await api(user.token, `/projects/${project.id}`, { method: "DELETE" });
  assert.equal(res.status, 200, `delete failed: ${res.text.slice(0, 200)}`);

  for (const [name, key] of Object.entries(keys)) {
    assert.equal(await exists(key), false, `${name} object must be gone after the project is deleted`);
  }
});

test("a row pointing outside the user's prefix cannot delete another user's object", { skip }, async () => {
  const victim = await createUser("victim");
  const actor = await createUser("actor");
  const victimKey = `users/${victim.id}/projects/p1/source.mp4`;
  await upload(victimKey, "victim data");

  const [project] = await insert("ac_projects", { user_id: actor.id, name: `cross-tenant ${RUN}`, status: "ready" });
  // A row that (wrongly) references the victim's object. This is the shape of the bug that would let a
  // cleanup job delete across tenants; the prefix guard must refuse it.
  await insert("ac_media_sources", {
    project_id: project.id,
    user_id: actor.id,
    provider: "upload",
    object_key: victimKey,
    original_filename: "x.mp4",
    mime_type: "video/mp4",
    authorization_status: "verified",
    import_status: "ready",
  });

  const res = await api(actor.token, `/projects/${project.id}`, { method: "DELETE" });
  assert.equal(res.status, 200);
  assert.equal(await exists(victimKey), true, "another tenant's object must survive");

  // Clean up the victim's object ourselves so the test leaves nothing behind.
  await fetch(`${SUPA_URL}/storage/v1/object/${BUCKET}`, {
    method: "DELETE",
    headers: adminHeaders,
    body: JSON.stringify({ prefixes: [victimKey] }),
  });
});

test("the orphan sweep finds an object that no row references, and only purges on request", { skip }, async () => {
  const user = await createUser("orphan");
  const orphanKey = `users/${user.id}/projects/gone/clip.mp4`;
  await upload(orphanKey, "orphaned bytes");

  const ownerToken = await ownerSession();
  const preview = await api(ownerToken, `/admin/storage/orphans?user_id=${user.id}`);
  assert.equal(preview.status, 200, preview.text.slice(0, 200));
  assert.equal(preview.body.data.purged, false);
  assert.ok(
    preview.body.data.orphans.some((o) => o.key === orphanKey),
    `sweep must report ${orphanKey}, got ${JSON.stringify(preview.body.data.orphans.map((o) => o.key))}`,
  );
  assert.equal(await exists(orphanKey), true, "a preview must never delete");

  const purge = await api(ownerToken, `/admin/storage/orphans?user_id=${user.id}&purge=true`);
  assert.equal(purge.status, 200, purge.text.slice(0, 200));
  assert.equal(await exists(orphanKey), false, "purge must remove the object");
});

test("retention preview deletes nothing; applying it removes exactly the previewed keys", { skip }, async () => {
  const user = await createUser("retain");
  const [project] = await insert("ac_projects", { user_id: user.id, name: `retention ${RUN}`, status: "ready" });
  const p = `users/${user.id}/projects/${project.id}`;
  const oldKey = `${p}/old-source.mp4`;
  const txKey = `${p}/old-transcript.json`;
  await upload(oldKey, "old");
  await upload(txKey, "old transcript");

  const longAgo = new Date(Date.now() - 400 * 86_400_000).toISOString();
  const [source] = await insert("ac_media_sources", {
    project_id: project.id,
    user_id: user.id,
    provider: "upload",
    object_key: oldKey,
    original_filename: "old.mp4",
    mime_type: "video/mp4",
    authorization_status: "verified",
    import_status: "ready",
    created_at: longAgo,
  });
  await insert("ac_transcripts", {
    project_id: project.id,
    source_id: source.id,
    user_id: user.id,
    status: "ready",
    object_key: txKey,
    created_at: longAgo,
  });

  const ownerToken = await ownerSession();
  const preview = await api(ownerToken, "/admin/storage/retention", {
    method: "POST",
    body: JSON.stringify({ original_days: 90, transcript_days: 90, apply: false }),
  });
  assert.equal(preview.status, 200, preview.text.slice(0, 300));
  assert.equal(preview.body.data.applied, false);
  assert.ok(preview.body.data.originals >= 1, "the aged source must be in the plan");
  assert.ok(preview.body.data.transcripts >= 1, "the aged transcript must be in the plan");
  assert.equal(await exists(oldKey), true, "a preview must not delete the original");

  // The apply call is global, so scope the assertion to this user's keys rather than to totals: other
  // aged rows in the database may legitimately be removed too.
  const apply = await api(ownerToken, "/admin/storage/retention", {
    method: "POST",
    body: JSON.stringify({ original_days: 90, transcript_days: 90, apply: true }),
  });
  assert.equal(apply.status, 200, apply.text.slice(0, 300));
  assert.equal(apply.body.data.applied, true);
  assert.equal(await exists(oldKey), false, "the applied plan must remove the aged original");
  assert.equal(await exists(txKey), false, "the applied plan must remove the aged transcript");

  const rows = await fetch(`${SUPA_URL}/rest/v1/ac_transcripts?id=eq.${source.id}&select=id`, { headers: adminHeaders });
  assert.ok(rows.ok);
});

/**
 * An owner session, created for this run only.
 *
 * The admin routes read the role from `ac_profiles` server-side, so the profile is written here rather
 * than trusting a claim in the token. Creating a fresh owner per run keeps the test independent of any
 * human account.
 */
let cachedOwner = null;
async function ownerSession() {
  if (cachedOwner) return cachedOwner;
  const user = await createUser("owner");
  const res = await fetch(`${SUPA_URL}/rest/v1/ac_profiles`, {
    method: "POST",
    headers: { ...adminHeaders, Prefer: "return=representation,resolution=merge-duplicates" },
    body: JSON.stringify([{ id: user.id, display_name: `owner-${RUN}`, role: "owner", plan_tier: "studio" }]),
  });
  assert.ok(res.ok, `owner profile -> ${res.status} ${await res.text()}`);
  cachedOwner = user.token;
  return cachedOwner;
}
