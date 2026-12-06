#!/usr/bin/env node
/**
 * Internal service-token management.
 *
 * The API accepts tokens from two places: the `WORKER_TOKEN` / `WORKER_TOKEN_NEXT` environment pair,
 * and named rows in `ac_service_tokens` (hashed, scoped, revocable). This CLI manages the second.
 *
 *   node scripts/rotate-worker-token.mjs issue  --name publisher-prod --scopes publishing:tick --days 90
 *   node scripts/rotate-worker-token.mjs list
 *   node scripts/rotate-worker-token.mjs revoke --name publisher-prod
 *   node scripts/rotate-worker-token.mjs prune-expired
 *
 * ## Rotation without downtime
 *
 * Two strategies, pick by operational taste:
 *
 * **A. Env pair** (no database involvement, works before the table is populated)
 *    1. `openssl rand -hex 32` → set `WORKER_TOKEN_NEXT` on the API, restart the API.
 *       Old and new are both accepted; nothing is broken.
 *    2. Roll the workers so they send the new value.
 *    3. Set `WORKER_TOKEN` to the new value, remove `WORKER_TOKEN_NEXT`, restart the API.
 *    4. The old secret no longer authenticates anywhere.
 *
 * **B. Named tokens** (this CLI — per-caller identity and revocation)
 *    1. `issue --name publisher-prod` → prints the secret **once**. Put it in the caller's env.
 *    2. Restart that caller. It now authenticates with the named token.
 *    3. `revoke --name publisher-prod-old` removes the previous one immediately, no restart needed,
 *       because revocation is a database flag read on every request.
 *
 * Strategy B is what makes "we think this token leaked" a one-line action instead of a coordinated
 * deploy of every service.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// Minimal .env reader so the script works without extra dependencies.
function loadEnv() {
  const file = path.join(process.cwd(), "backend", ".env");
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    const value = m[2].replace(/^["']|["']$/g, "");
    if (!process.env[m[1]]) process.env[m[1]] = value;
  }
}
loadEnv();

const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SERVICE_KEY) {
  console.error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set (backend/.env is read automatically).");
  process.exit(1);
}

const SCOPES = ["publishing:tick", "automation:tick", "automation:handoff", "metrics:sync"];

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith("--")) {
      const key = argv[i].slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) { out[key] = next; i += 1; }
      else out[key] = true;
    } else out._.push(argv[i]);
  }
  return out;
}

async function rest(method, query, body) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${query}`, {
    method,
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      "content-type": "application/json",
      Prefer: "return=representation",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${query} -> ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : [];
}

const sha256 = (v) => crypto.createHash("sha256").update(v).digest("hex");

async function issue(args) {
  const name = args.name;
  if (!name || typeof name !== "string") throw new Error("--name is required");
  const scopes = String(args.scopes ?? SCOPES.join(",")).split(",").map((s) => s.trim()).filter(Boolean);
  const bad = scopes.filter((s) => !SCOPES.includes(s));
  if (bad.length) throw new Error(`unknown scope(s): ${bad.join(", ")}. Valid: ${SCOPES.join(", ")}`);
  const days = Number(args.days ?? 0);

  const existing = await rest("GET", `ac_service_tokens?name=eq.${encodeURIComponent(name)}&select=id`);
  const secret = crypto.randomBytes(32).toString("hex");
  const fields = {
    token_hash: sha256(secret),
    scopes,
    expires_at: days > 0 ? new Date(Date.now() + days * 86_400_000).toISOString() : null,
    revoked_at: null,
  };

  let created;
  if (existing.length) {
    // Re-issuing under an existing name *is* rotation, so the row is rewritten in place: the old
    // hash stops matching on the next request (no restart, no second live secret under one name).
    // It used to revoke-then-insert, which collided with the unique name constraint and left the
    // name permanently un-issuable.
    [created] = await rest("PATCH", `ac_service_tokens?name=eq.${encodeURIComponent(name)}`, fields);
    console.log(`rotated the existing "${name}" token (previous secret is now invalid)`);
  } else {
    [created] = await rest("POST", "ac_service_tokens", { name, ...fields });
  }
  // last_used_at belongs to the credential that was just replaced, so reset it with the rotation.
  await rest("PATCH", `ac_service_tokens?name=eq.${encodeURIComponent(name)}`, { last_used_at: null });

  console.log(`\nissued "${name}" (id ${created.id})`);
  console.log(`scopes:    ${scopes.join(", ")}`);
  console.log(`expires:   ${fields.expires_at ?? "never"}`);
  console.log(`\n  ${secret}\n`);
  console.log("This value is shown once and stored only as a SHA-256 hash.");
  console.log("Put it in the caller's WORKER_TOKEN, restart that caller, then confirm with:  list");
}

async function list() {
  const rows = await rest(
    "GET",
    "ac_service_tokens?select=name,scopes,expires_at,revoked_at,last_used_at,created_at&order=created_at.desc",
  );
  if (!rows.length) { console.log("no named service tokens"); return; }
  const now = Date.now();
  console.log(`${"name".padEnd(24)} ${"state".padEnd(10)} ${"last used".padEnd(22)} scopes`);
  for (const r of rows) {
    const state = r.revoked_at ? "revoked"
      : r.expires_at && new Date(r.expires_at).getTime() <= now ? "expired" : "active";
    const used = r.last_used_at ? new Date(r.last_used_at).toISOString().slice(0, 19) : "never";
    console.log(`${r.name.padEnd(24)} ${state.padEnd(10)} ${used.padEnd(22)} ${(r.scopes ?? []).join(",")}`);
  }
}

async function revoke(args) {
  const name = args.name;
  if (!name) throw new Error("--name is required");
  const rows = await rest(
    "PATCH",
    `ac_service_tokens?name=eq.${encodeURIComponent(name)}&revoked_at=is.null&select=name,revoked_at`,
    { revoked_at: new Date().toISOString() },
  );
  if (!rows.length) { console.log(`no active token named "${name}"`); return; }
  console.log(`revoked "${name}". Requests using it are refused on the next call — no restart needed.`);
}

async function prune() {
  const rows = await rest(
    "DELETE",
    `ac_service_tokens?expires_at=lt.${new Date().toISOString()}&select=name`,
  );
  console.log(rows.length ? `deleted ${rows.length} expired token row(s)` : "nothing to prune");
}

const args = parseArgs(process.argv.slice(2));
const command = args._[0];

try {
  if (command === "issue") await issue(args);
  else if (command === "list") await list();
  else if (command === "revoke") await revoke(args);
  else if (command === "prune-expired") await prune();
  else {
    console.log("usage:");
    console.log("  node scripts/rotate-worker-token.mjs issue --name <name> [--scopes a,b] [--days 90]");
    console.log("  node scripts/rotate-worker-token.mjs list");
    console.log("  node scripts/rotate-worker-token.mjs revoke --name <name>");
    console.log("  node scripts/rotate-worker-token.mjs prune-expired");
    process.exit(command ? 1 : 0);
  }
} catch (e) {
  console.error("error:", e.message);
  process.exit(1);
}
