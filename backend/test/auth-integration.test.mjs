/**
 * Automated tests for Firebase + Supabase authentication, provisioning,
 * environment validation, Projects & Notifications authorization, and RLS policy integrity.
 *
 * All external network services (Google X.509 cert endpoint, Supabase Auth Admin / PostgREST)
 * are mocked with real RSA-2048 keys and in-memory stores — zero live credentials required.
 */
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import express from "express";

import {
  extractSupabaseProjectRef,
  inspectSupabaseConfig,
  sanitizeEnvValue,
} from "../dist/config/env.js";
import {
  FirebaseVerificationUnavailableError,
  firebaseUidToUuid,
  isFirebaseTokenIssuer,
  verifyFirebaseIdToken,
} from "../dist/config/firebaseAuth.js";
import {
  SupabaseDependencyError,
  classifySupabaseError,
  createAdminFetch,
  createFirebaseUserResolver,
  mapSupabaseErrorToHttp,
} from "../dist/config/supabase.js";
import {
  createAuthenticateMiddleware,
  extractBearerToken,
} from "../dist/middleware/authenticate.js";
import { errorHandler } from "../dist/middleware/errorHandler.js";
import { createProjectSchema } from "../dist/validators/schemas.js";
import { notFound, serviceUnavailable } from "../dist/utils/errors.js";

const TEST_PROJECT_ID = "test-clipper-project";

// Generate two real RSA-2048 key pairs for authentic RS256 signing & rotation tests.
const keyA = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const keyB = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const pubPemA = keyA.publicKey.export({ type: "spki", format: "pem" }).toString();
const pubPemB = keyB.publicKey.export({ type: "spki", format: "pem" }).toString();

function b64url(obj) {
  return Buffer.from(JSON.stringify(obj)).toString("base64url");
}

function signFirebaseJwt(payloadOverrides = {}, opts = {}) {
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const header = { alg: opts.alg ?? "RS256", kid: opts.kid ?? "kid-a", typ: "JWT" };
  const payload = {
    aud: TEST_PROJECT_ID,
    iss: `https://securetoken.google.com/${TEST_PROJECT_ID}`,
    sub: "firebase-uid-123",
    iat: now - 60,
    auth_time: now - 60,
    exp: now + 3600,
    email: "creator@example.com",
    email_verified: true,
    name: "Test Creator",
    ...payloadOverrides,
  };
  const signingInput = `${b64url(header)}.${b64url(payload)}`;
  const privateKey = opts.privateKey ?? keyA.privateKey;
  const sig = crypto.sign("RSA-SHA256", Buffer.from(signingInput), privateKey).toString("base64url");
  return `${signingInput}.${sig}`;
}

function makeFakeSupabaseJwt(payload) {
  return `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url(payload)}.fakesignature1234567890`;
}

function createInMemoryProvisioningStore(seed = {}) {
  const mappings = new Map(Object.entries(seed.mappings ?? {})); // firebase_uid -> row
  const users = new Map(Object.entries(seed.users ?? {})); // user_id -> { id, email }
  const profiles = new Set(seed.profiles ?? []);
  const settings = new Set(seed.settings ?? []);
  const calls = {
    findIdentityMapping: 0,
    saveIdentityMapping: 0,
    getAuthUserById: 0,
    createAuthUser: 0,
    listAuthUsers: 0,
    ensureProfileAndSettings: 0,
  };

  const store = {
    async findIdentityMapping(uid) {
      calls.findIdentityMapping += 1;
      if (seed.mappingTableMissing) {
        return { row: null, error: { code: "42P01", message: 'relation "public.ac_firebase_identities" does not exist' } };
      }
      if (seed.failOnFindMapping) return { row: null, error: seed.failOnFindMapping };
      return { row: mappings.get(uid) ?? null, error: null };
    },
    async saveIdentityMapping(row) {
      calls.saveIdentityMapping += 1;
      if (seed.mappingTableMissing) {
        return { error: { code: "42P01", message: 'relation "public.ac_firebase_identities" does not exist' } };
      }
      mappings.set(row.firebase_uid, row);
      return { error: null };
    },
    async getAuthUserById(id) {
      calls.getAuthUserById += 1;
      if (seed.failOnGetById) return { user: null, error: seed.failOnGetById };
      const u = users.get(id);
      if (!u) return { user: null, error: { status: 404, code: "user_not_found", message: "User not found" } };
      return { user: u, error: null };
    },
    async createAuthUser(input) {
      calls.createAuthUser += 1;
      if (seed.createDelayMs) {
        await new Promise((r) => setTimeout(r, seed.createDelayMs));
      }
      if (seed.failOnCreate) return { user: null, error: seed.failOnCreate };
      if (users.has(input.id)) {
        return { user: null, error: { status: 422, code: "user_already_exists", message: "User already exists" } };
      }
      if (input.email) {
        for (const existing of users.values()) {
          if (existing.email?.toLowerCase() === input.email.toLowerCase()) {
            return {
              user: null,
              error: { status: 422, code: "email_exists", message: "A user with this email address has already been registered" },
            };
          }
        }
      }
      const created = { id: input.id, email: input.email ?? null };
      users.set(created.id, created);
      return { user: created, error: null };
    },
    async listAuthUsers(page, perPage) {
      calls.listAuthUsers += 1;
      if (seed.failOnListUsers) return { users: [], error: seed.failOnListUsers };
      const all = Array.from(users.values());
      const start = (page - 1) * perPage;
      return { users: all.slice(start, start + perPage), error: null };
    },
    async ensureProfileAndSettings(userId) {
      calls.ensureProfileAndSettings += 1;
      if (seed.failOnProfile) return { error: seed.failOnProfile };
      profiles.add(userId);
      settings.add(userId);
      return { error: null };
    },
  };

  return { store, mappings, users, profiles, settings, calls };
}

// ── 1. Firebase token verification & key rotation ────────────────────────────
test("1. Firebase RS256 token verification succeeds and handles rotated signing keys", async () => {
  const tokenA = signFirebaseJwt({ sub: "uid-alice", email: "alice@example.com" }, { kid: "kid-a", privateKey: keyA.privateKey });
  assert.equal(isFirebaseTokenIssuer(tokenA, TEST_PROJECT_ID), true);

  let certFetches = 0;
  const claimsA = await verifyFirebaseIdToken(tokenA, {
    projectId: TEST_PROJECT_ID,
    getCerts: async () => {
      certFetches += 1;
      return { "kid-a": pubPemA };
    },
  });
  assert.deepEqual(claimsA, {
    uid: "uid-alice",
    email: "alice@example.com",
    emailVerified: true,
    name: "Test Creator",
    picture: undefined,
  });
  assert.equal(certFetches, 1);

  // Token signed by newly rotated key B forces one refresh
  const tokenB = signFirebaseJwt({ sub: "uid-bob", email: "bob@example.com" }, { kid: "kid-b", privateKey: keyB.privateKey });
  const forcedCalls = [];
  const claimsB = await verifyFirebaseIdToken(tokenB, {
    projectId: TEST_PROJECT_ID,
    getCerts: async (force) => {
      forcedCalls.push(force);
      return force ? { "kid-a": pubPemA, "kid-b": pubPemB } : { "kid-a": pubPemA };
    },
  });
  assert.equal(claimsB?.uid, "uid-bob");
  assert.deepEqual(forcedCalls, [false, true]);
});

// ── 2. Invalid token rejection ───────────────────────────────────────────────
test("2. Invalid Firebase tokens (wrong alg, aud, iss, tampered sig, unknown kid, malformed) are rejected", async () => {
  const getCerts = async () => ({ "kid-a": pubPemA });
  const opts = { projectId: TEST_PROJECT_ID, getCerts };

  assert.equal(await verifyFirebaseIdToken("not-a-jwt", opts), null);
  assert.equal(await verifyFirebaseIdToken(signFirebaseJwt({}, { alg: "HS256" }), opts), null);
  assert.equal(await verifyFirebaseIdToken(signFirebaseJwt({ aud: "wrong-project" }), opts), null);
  assert.equal(await verifyFirebaseIdToken(signFirebaseJwt({ iss: "https://evil.example.com" }), opts), null);
  assert.equal(await verifyFirebaseIdToken(signFirebaseJwt({ sub: "" }), opts), null);
  assert.equal(await verifyFirebaseIdToken(signFirebaseJwt({}, { kid: "unknown-kid" }), opts), null);
  assert.equal(
    await verifyFirebaseIdToken(signFirebaseJwt({}, { kid: "kid-a", privateKey: keyB.privateKey }), opts),
    null,
  );

  const valid = signFirebaseJwt();
  const [h, p, s] = valid.split(".");
  const tamperedPayload = b64url({
    aud: TEST_PROJECT_ID,
    iss: `https://securetoken.google.com/${TEST_PROJECT_ID}`,
    sub: "attacker-uid",
    iat: Math.floor(Date.now() / 1000) - 10,
    auth_time: Math.floor(Date.now() / 1000) - 10,
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  assert.equal(await verifyFirebaseIdToken(`${h}.${tamperedPayload}.${s}`, opts), null);

  assert.equal(extractBearerToken(undefined), "");
  assert.equal(extractBearerToken("Bearer   "), "");
  assert.equal(extractBearerToken("Basic abc"), "");
  assert.equal(extractBearerToken("Bearer  tok.123.xyz  "), "tok.123.xyz");
});

// ── 3. Expired token & transient cert fetch outage ───────────────────────────
test("11. Expired Firebase token returns null (401), while cert-fetch outage throws 503-class error", async () => {
  const now = Math.floor(Date.now() / 1000);
  const expired = signFirebaseJwt({ exp: now - 10, iat: now - 3700, auth_time: now - 3700 }, { now });
  const res = await verifyFirebaseIdToken(expired, {
    projectId: TEST_PROJECT_ID,
    nowSeconds: now,
    getCerts: async () => ({ "kid-a": pubPemA }),
  });
  assert.equal(res, null);

  const fresh = signFirebaseJwt({}, { now });
  await assert.rejects(
    () =>
      verifyFirebaseIdToken(fresh, {
        projectId: TEST_PROJECT_ID,
        nowSeconds: now,
        getCerts: async () => {
          throw new FirebaseVerificationUnavailableError("network timeout");
        },
      }),
    FirebaseVerificationUnavailableError,
  );
});

// ── 4. New user provisioning ─────────────────────────────────────────────────
test("4. New Firebase user is provisioned once, mapped persistently, and cached", async () => {
  const envStore = createInMemoryProvisioningStore();
  const resolver = createFirebaseUserResolver(envStore.store);
  const claims = { uid: "fb-new-1", email: "new@example.com", emailVerified: true, name: "New User" };

  const expectedUuid = firebaseUidToUuid(claims.uid);
  const first = await resolver.resolve(claims);
  assert.equal(first.id, expectedUuid);
  assert.equal(first.email, "new@example.com");
  assert.equal(envStore.users.size, 1);
  assert.equal(envStore.mappings.get("fb-new-1")?.user_id, expectedUuid);
  assert.equal(envStore.profiles.has(expectedUuid), true);
  assert.equal(envStore.settings.has(expectedUuid), true);
  assert.equal(envStore.calls.createAuthUser, 1);

  // Second request hits in-memory cache (0 extra DB/Auth calls)
  const second = await resolver.resolve(claims);
  assert.equal(second.id, expectedUuid);
  assert.equal(envStore.calls.findIdentityMapping, 1);
  assert.equal(envStore.calls.createAuthUser, 1);
});

// ── 5. Existing user lookup (mapping hit, legacy UUID, & un-migrated DB fallback)
test("3. Existing user lookup resolves O(1) via ac_firebase_identities and preserves legacy UUIDv4 accounts", async () => {
  const legacyId = "11111111-2222-4333-8444-555555555555";
  const envStore = createInMemoryProvisioningStore({
    users: { [legacyId]: { id: legacyId, email: "legacy@example.com" } },
  });
  const resolver = createFirebaseUserResolver(envStore.store);
  const claims = { uid: "fb-legacy-uid", email: "legacy@example.com", emailVerified: true };

  // First login after migrating to Firebase links verified email to existing legacy UUIDv4
  const resolved = await resolver.resolve(claims);
  assert.equal(resolved.id, legacyId);
  assert.equal(envStore.users.size, 1, "must NOT create a duplicate user");
  assert.equal(envStore.mappings.get("fb-legacy-uid")?.user_id, legacyId);

  // After a server restart (empty in-memory cache), resolves in O(1) via mapping table without listUsers()
  resolver.clearCache();
  const listCallsBefore = envStore.calls.listAuthUsers;
  const createCallsBefore = envStore.calls.createAuthUser;
  const afterRestart = await resolver.resolve(claims);
  assert.equal(afterRestart.id, legacyId);
  assert.equal(envStore.calls.listAuthUsers, listCallsBefore);
  assert.equal(envStore.calls.createAuthUser, createCallsBefore);

  // Un-migrated database (42P01 missing ac_firebase_identities) falls back gracefully
  const unmigrated = createInMemoryProvisioningStore({ mappingTableMissing: true });
  const unmigratedResolver = createFirebaseUserResolver(unmigrated.store);
  const u = await unmigratedResolver.resolve({ uid: "fb-nomig", email: "nomig@example.com", emailVerified: true });
  assert.equal(u.id, firebaseUidToUuid("fb-nomig"));
  assert.equal(unmigrated.users.size, 1);
});

// ── 6. Duplicate user prevention (in-process & cross-instance races + unverified email guard)
test("5. Concurrent provisioning requests & cross-instance races never create duplicate users", async () => {
  const envStore = createInMemoryProvisioningStore({ createDelayMs: 25 });
  const resolver = createFirebaseUserResolver(envStore.store);
  const claims = { uid: "fb-race-user", email: "race@example.com", emailVerified: true };

  // 15 parallel requests in one Node process share a single provisioning call
  const results = await Promise.all(Array.from({ length: 15 }, () => resolver.resolve(claims)));
  const uniqueIds = new Set(results.map((r) => r.id));
  assert.equal(uniqueIds.size, 1);
  assert.equal(envStore.calls.createAuthUser, 1);
  assert.equal(envStore.users.size, 1);

  // Cross-instance race: two independent resolvers hit the same shared store simultaneously
  const shared = createInMemoryProvisioningStore({ createDelayMs: 15 });
  const replicaA = createFirebaseUserResolver(shared.store);
  const replicaB = createFirebaseUserResolver(shared.store);
  const [resA, resB] = await Promise.all([replicaA.resolve(claims), replicaB.resolve(claims)]);
  assert.equal(resA.id, resB.id);
  assert.equal(shared.users.size, 1);

  // Unverified email conflict refuses takeover with HTTP 409
  const existingId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const takeoverStore = createInMemoryProvisioningStore({
    users: { [existingId]: { id: existingId, email: "victim@example.com" } },
  });
  const takeoverResolver = createFirebaseUserResolver(takeoverStore.store);
  await assert.rejects(
    () => takeoverResolver.resolve({ uid: "fb-attacker", email: "victim@example.com", emailVerified: false }),
    (err) => err && err.status === 409,
  );
});

// ── 7. Invalid Supabase API key handling, env diagnostics, and sb_secret_ fetch wrapper
test("6. Invalid Supabase API key short-circuits cleanly (no createUser/listUsers cascade, no secret leak)", async () => {
  const badKeyErr = { status: 401, message: "Invalid API key" };
  const envStore = createInMemoryProvisioningStore({ failOnGetById: badKeyErr });
  const resolver = createFirebaseUserResolver(envStore.store);

  await assert.rejects(
    () => resolver.resolve({ uid: "fb-1", email: "a@example.com", emailVerified: true }),
    (err) => err instanceof SupabaseDependencyError && err.reason === "invalid_api_key",
  );
  assert.equal(envStore.calls.getAuthUserById, 1);
  assert.equal(envStore.calls.createAuthUser, 0, "must NOT attempt createUser after Invalid API key");
  assert.equal(envStore.calls.listAuthUsers, 0, "must NOT scan listUsers after Invalid API key");

  assert.equal(classifySupabaseError(badKeyErr), "invalid_api_key");
  assert.equal(classifySupabaseError({ message: "Invalid Compact JWS" }), "invalid_api_key");
  const httpErr = mapSupabaseErrorToHttp(badKeyErr, "test");
  assert.equal(httpErr.status, 503);

  // Env sanitization & diagnostics catch every real-world Supabase API key misconfiguration
  assert.deepEqual(sanitizeEnvValue('  "https://vvglctljptwqbmktwyai.supabase.co/" \n'), {
    value: "https://vvglctljptwqbmktwyai.supabase.co/",
    cleaned: true,
  });
  assert.equal(
    extractSupabaseProjectRef("https://vvglctljptwqbmktwyai.supabase.co"),
    "vvglctljptwqbmktwyai",
  );

  const futureExp = Math.floor(Date.now() / 1000) + 86400 * 365;
  const goodSvcJwt = makeFakeSupabaseJwt({ role: "service_role", ref: "vvglctljptwqbmktwyai", exp: futureExp });
  const anonJwt = makeFakeSupabaseJwt({ role: "anon", ref: "vvglctljptwqbmktwyai", exp: futureExp });
  const otherProjJwt = makeFakeSupabaseJwt({ role: "service_role", ref: "uqycjatjlalhwtxzomme", exp: futureExp });
  const expiredJwt = makeFakeSupabaseJwt({ role: "service_role", ref: "vvglctljptwqbmktwyai", exp: 1600000000 });

  assert.equal(
    inspectSupabaseConfig("https://vvglctljptwqbmktwyai.supabase.co/", `"${goodSvcJwt}"`).configured,
    true,
  );
  assert.equal(
    inspectSupabaseConfig("https://vvglctljptwqbmktwyai.supabase.co", `"${goodSvcJwt}"`).sanitizedKey,
    true,
  );

  const anonDiag = inspectSupabaseConfig("https://vvglctljptwqbmktwyai.supabase.co", anonJwt);
  assert.equal(anonDiag.configured, false);
  assert.match(anonDiag.errors[0], /role "anon"/i);
  assert.equal(anonDiag.errors.join(" ").includes(anonJwt), false, "must never echo key value");

  const mismatchDiag = inspectSupabaseConfig("https://vvglctljptwqbmktwyai.supabase.co", otherProjJwt);
  assert.equal(mismatchDiag.projectRefMismatch, true);
  assert.match(mismatchDiag.errors[0], /uqycjatjlalhwtxzomme.*vvglctljptwqbmktwyai/);

  const pubDiag = inspectSupabaseConfig("https://vvglctljptwqbmktwyai.supabase.co", "sb_publishable_abc123");
  assert.equal(pubDiag.configured, false);
  assert.match(pubDiag.errors[0], /publishable/i);

  const maskedDiag = inspectSupabaseConfig("https://vvglctljptwqbmktwyai.supabase.co", "sb_secret_rKgjK···········");
  assert.equal(maskedDiag.configured, false);
  assert.match(maskedDiag.errors[0], /masked/i);

  const wsDiag = inspectSupabaseConfig("https://vvglctljptwqbmktwyai.supabase.co", `${goodSvcJwt.slice(0, 10)} ${goodSvcJwt.slice(10)}`);
  assert.equal(wsDiag.configured, false);
  assert.match(wsDiag.errors[0], /whitespace/i);

  const expDiag = inspectSupabaseConfig("https://vvglctljptwqbmktwyai.supabase.co", expiredJwt);
  assert.equal(expDiag.keyExpired, true);
  assert.equal(expDiag.configured, false);

  const sameAsAnon = inspectSupabaseConfig("https://vvglctljptwqbmktwyai.supabase.co", goodSvcJwt, goodSvcJwt);
  assert.equal(sameAsAnon.matchesAnonKey, true);
  assert.equal(sameAsAnon.configured, false);

  // Verify production boot fails fast on cross-project key mismatch
  const distEnvPath = path.resolve("dist/config/env.js");
  assert.throws(
    () =>
      execFileSync(process.execPath, ["-e", `import(${JSON.stringify(distEnvPath)})`], {
        env: {
          PATH: process.env.PATH,
          NODE_ENV: "production",
          SUPABASE_URL: "https://vvglctljptwqbmktwyai.supabase.co",
          SUPABASE_SERVICE_ROLE_KEY: otherProjJwt,
          JWT_SECRET: "a".repeat(32),
          WORKER_TOKEN: "b".repeat(32),
          CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
        },
        stdio: "pipe",
      }),
    (err) => {
      const stderr = String(err.stderr ?? "");
      assert.match(stderr, /does not match SUPABASE_URL project/);
      assert.equal(stderr.includes(otherProjJwt), false, "boot error must never echo raw key");
      return true;
    },
  );

  // Verify createAdminFetch strips non-JWT `Authorization: Bearer sb_secret_...` but keeps user JWT Bearer
  const seenHeaders = [];
  const secretKey = "sb_secret_test_opaque_value_12345";
  const wrappedFetch = createAdminFetch(secretKey, async (_url, init) => {
    seenHeaders.push(new Headers(init?.headers));
    return new Response("{}", { status: 200 });
  });
  await wrappedFetch("https://example.supabase.co/auth/v1/admin/users", {
    headers: { apikey: secretKey, Authorization: `Bearer ${secretKey}` },
  });
  assert.equal(seenHeaders[0].get("apikey"), secretKey);
  assert.equal(seenHeaders[0].get("authorization"), null);

  await wrappedFetch("https://example.supabase.co/auth/v1/user", {
    headers: { apikey: secretKey, Authorization: "Bearer user.jwt.token" },
  });
  assert.equal(seenHeaders[1].get("authorization"), "Bearer user.jwt.token");
});

// ── 8, 9, 10. Projects, Notifications & Ownership HTTP integration tests ─────
test("7-10. Authenticated POST/GET /projects, GET /notifications, ownership isolation & 401/403/404/503 status codes", async () => {
  const aliceUid = "fb-alice";
  const bobUid = "fb-bob";
  const suspendedUid = "fb-banned";
  const aliceId = firebaseUidToUuid(aliceUid);
  const bobId = firebaseUidToUuid(bobUid);
  const suspendedId = firebaseUidToUuid(suspendedUid);

  const projects = [];
  const notifications = [
    { id: crypto.randomUUID(), user_id: aliceId, audience: "user", title: "Clip ready", read_at: null },
    { id: crypto.randomUUID(), user_id: aliceId, audience: "user", title: "Older note", read_at: "2026-12-07T00:00:00Z" },
    { id: crypto.randomUUID(), user_id: bobId, audience: "user", title: "Bob private note", read_at: null },
  ];

  const envStore = createInMemoryProvisioningStore();
  const resolver = createFirebaseUserResolver(envStore.store);
  let simulateSupabaseOutage = false;

  const authMiddleware = createAuthenticateMiddleware({
    resolveToken: async (token) => {
      const claims = await verifyFirebaseIdToken(token, {
        projectId: TEST_PROJECT_ID,
        getCerts: async () => ({ "kid-a": pubPemA }),
      });
      if (!claims) return null;
      if (simulateSupabaseOutage) throw serviceUnavailable("Authentication service temporarily unavailable");
      return resolver.resolve(claims);
    },
    checkSuspended: async (userId) => userId === suspendedId,
  });

  const app = express();
  app.use(express.json());
  app.use("/api/v1", authMiddleware);

  app.post("/api/v1/projects", (req, res, next) => {
    try {
      const parsed = createProjectSchema.parse(req.body);
      const row = {
        id: crypto.randomUUID(),
        user_id: req.user.id, // ALWAYS server-derived, never trusting req.body.user_id
        name: parsed.name,
        youtube_url: parsed.youtube_url ?? null,
      };
      projects.push(row);
      res.status(201).json({ success: true, data: row });
    } catch (e) {
      next(e);
    }
  });

  app.get("/api/v1/projects", (req, res) => {
    res.json({ success: true, data: projects.filter((p) => p.user_id === req.user.id) });
  });

  app.get("/api/v1/projects/:id", (req, res, next) => {
    const row = projects.find((p) => p.id === req.params.id);
    if (!row || row.user_id !== req.user.id) return next(notFound("Project not found"));
    res.json({ success: true, data: row });
  });

  app.get("/api/v1/notifications", (req, res) => {
    const mine = notifications.filter((n) => n.user_id === req.user.id && n.audience === "user");
    res.json({ success: true, data: mine, unread: mine.filter((n) => !n.read_at).length });
  });

  app.use(errorHandler);

  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}/api/v1`;

  try {
    const aliceToken = signFirebaseJwt({ sub: aliceUid, email: "alice@example.com" });
    const bobToken = signFirebaseJwt({ sub: bobUid, email: "bob@example.com" });
    const bannedToken = signFirebaseJwt({ sub: suspendedUid, email: "banned@example.com" });

    // Missing token -> 401
    const unauth = await fetch(`${base}/projects`);
    assert.equal(unauth.status, 401);

    // Invalid token -> 401
    const badTok = await fetch(`${base}/projects`, { headers: { Authorization: "Bearer garbage.jwt.here" } });
    assert.equal(badTok.status, 401);

    // Suspended user -> 403
    const banned = await fetch(`${base}/projects`, { headers: { Authorization: `Bearer ${bannedToken}` } });
    assert.equal(banned.status, 403);

    // POST /projects ignores forged client user_id & assigns Alice's resolved Supabase UUID
    const createdRes = await fetch(`${base}/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ name: "  Launch Video  ", user_id: bobId }),
    });
    assert.equal(createdRes.status, 201);
    const createdBody = await createdRes.json();
    assert.equal(createdBody.data.user_id, aliceId, "must ignore client-supplied user_id");
    assert.equal(createdBody.data.name, "Launch Video");

    // Whitespace-only project name -> 400 validation error
    const blankRes = await fetch(`${base}/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ name: "   " }),
    });
    assert.equal(blankRes.status, 400);

    // GET /projects scoped strictly to owner
    const aliceList = await (await fetch(`${base}/projects`, { headers: { Authorization: `Bearer ${aliceToken}` } })).json();
    const bobList = await (await fetch(`${base}/projects`, { headers: { Authorization: `Bearer ${bobToken}` } })).json();
    assert.equal(aliceList.data.length, 1);
    assert.equal(bobList.data.length, 0);

    // Ownership enforcement: Bob accessing Alice's project gets 404 (no enumeration leak)
    const crossRead = await fetch(`${base}/projects/${createdBody.data.id}`, {
      headers: { Authorization: `Bearer ${bobToken}` },
    });
    assert.equal(crossRead.status, 404);

    // GET /notifications scoped strictly to owner with accurate unread count
    const aliceNotes = await (
      await fetch(`${base}/notifications`, { headers: { Authorization: `Bearer ${aliceToken}` } })
    ).json();
    assert.equal(aliceNotes.data.length, 2);
    assert.equal(aliceNotes.unread, 1);

    // Supabase outage returns 503 (never 401)
    simulateSupabaseOutage = true;
    const outageRes = await fetch(`${base}/notifications`, {
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    assert.equal(outageRes.status, 503);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// ── 14. Database RLS policy enforcement & migration verification ─────────────
test("14. SQL migrations & RLS policies protect user tables and deny client access to ac_firebase_identities", () => {
  const rlsSql = fs.readFileSync(path.resolve("../database/policies/001_rls.sql"), "utf8");
  const mig011 = fs.readFileSync(
    path.resolve("../database/migrations/011_firebase_identity_map.sql"),
    "utf8",
  );

  // User tables have RLS enabled with auth.uid() ownership predicates via ac_apply_owner_policies
  for (const table of ["ac_profiles", "ac_projects", "ac_notifications", "ac_clips", "ac_jobs"]) {
    assert.match(rlsSql, new RegExp(`alter table public\\.${table}\\s+enable row level security`, "i"));
  }
  assert.match(rlsSql, /auth\.uid\(\)\s*=\s*%I/i);
  assert.match(rlsSql, /select ac_apply_owner_policies\('ac_projects',\s*'user_id'\)/i);
  assert.match(rlsSql, /select ac_apply_owner_policies\('ac_notifications',\s*'user_id'\)/i);

  // Server-only identity mapping table is idempotent, FK-linked to auth.users, RLS enabled, ZERO client policies
  assert.match(mig011, /create table if not exists public\.ac_firebase_identities/i);
  assert.match(mig011, /references auth\.users\(id\) on delete cascade/i);
  assert.match(mig011, /alter table public\.ac_firebase_identities enable row level security/i);
  assert.doesNotMatch(mig011, /create policy/i, "ac_firebase_identities must remain deny-by-default");
  assert.doesNotMatch(rlsSql, /create policy[\s\S]*?on public\.ac_firebase_identities/i);
  assert.match(rlsSql, /alter table if exists public\.ac_firebase_identities enable row level security/i);
});
