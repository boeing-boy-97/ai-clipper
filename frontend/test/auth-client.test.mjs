/**
 * Automated tests for frontend authentication client behavior:
 * - Scenario 12: 401 token refresh deduplication, retry success, persistent 401 sign-out
 * - Scenario 12b: HTTP 503 & network outage keep the user signed in and toggle service banner
 * - Scenario 13: Login session persistence & hydration guard across page reloads
 * - Redirect loop prevention when already on /login or public routes
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const apiSrc = fs.readFileSync(path.resolve("src/services/api.ts"), "utf8");
const authSrc = fs.readFileSync(path.resolve("src/services/auth.ts"), "utf8");
const firebaseSrc = fs.readFileSync(path.resolve("src/firebase.ts"), "utf8");
const appSrc = fs.readFileSync(path.resolve("src/App.tsx"), "utf8");

/**
 * Compiles a tiny isolated runner replicating `api.ts` request/refresh/503 state machine
 * by bundling `src/services/api.ts` directly with Vite's esbuild dependency.
 */
let instanceSeq = 0;

async function loadApiModule() {
  const esbuild = await import("esbuild");
  const result = await esbuild.build({
    entryPoints: [path.resolve("src/services/api.ts")],
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    define: {
      "import.meta.env.VITE_API_BASE_URL": JSON.stringify("https://api.example.test/api/v1/"),
      "import.meta.env.VITE_DEMO_MODE": JSON.stringify("false"),
      "import.meta.env.PROD": "true",
    },
  });
  const code = `${result.outputFiles[0].text}\n// instance-${++instanceSeq}\n`;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
  return import(dataUrl);
}

test("12. Concurrent 401 responses deduplicate forced token refresh and retry cleanly without logging out", async () => {
  const mod = await loadApiModule();
  let currentToken = "expired-token-1";
  let refreshCalls = 0;
  let logoutCalls = 0;

  mod.setTokenProvider(async () => currentToken);
  mod.setTokenRefresher(async () => {
    refreshCalls += 1;
    await new Promise((r) => setTimeout(r, 20));
    currentToken = "fresh-token-2";
    return currentToken;
  });
  mod.setUnauthorizedHandler(() => {
    logoutCalls += 1;
  });

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url).includes("//projects"), false, "trailing slash must be stripped");
    const auth = init?.headers?.Authorization;
    if (auth === "Bearer expired-token-1") {
      return new Response(JSON.stringify({ success: false, error: { code: "unauthorized", message: "Expired" } }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }
    assert.equal(auth, "Bearer fresh-token-2");
    return new Response(JSON.stringify({ success: true, data: [{ id: "p1" }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  try {
    const [r1, r2, r3] = await Promise.all([
      mod.apiCall("/projects"),
      mod.apiCall("/projects"),
      mod.apiCall("/projects"),
    ]);
    assert.equal(r1.length, 1);
    assert.equal(r2.length, 1);
    assert.equal(r3.length, 1);
    assert.equal(refreshCalls, 1, "must deduplicate parallel forced token refreshes");
    assert.equal(logoutCalls, 0, "must NOT log user out when refresh recovers the session");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("12b. Persistent 401 after refresh logs out once; HTTP 503 & network error keep user signed in", async () => {
  const mod = await loadApiModule();
  const statusHistory = [];
  const unsubscribe = mod.subscribeServiceStatus((s) => statusHistory.push(s));

  let logoutCalls = 0;
  mod.setTokenProvider(async () => "valid-firebase-token");
  mod.setTokenRefresher(async () => "still-rejected-token");
  mod.setUnauthorizedHandler(() => {
    logoutCalls += 1;
  });

  const origFetch = globalThis.fetch;
  try {
    // Backend 503 outage -> throws typed ApiError(503), flips service banner, ZERO logout calls
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          success: false,
          error: { code: "service_unavailable", message: "Authentication service temporarily unavailable" },
        }),
        { status: 503, headers: { "Content-Type": "application/json" } },
      );

    await assert.rejects(
      () => mod.apiCall("/notifications"),
      (err) =>
        err instanceof mod.ApiError &&
        err.status === 503 &&
        err.isServiceUnavailable === true &&
        err.isAuthError === false,
    );
    assert.equal(logoutCalls, 0, "HTTP 503 must NEVER log the user out");
    assert.equal(statusHistory.at(-1)?.unavailable, true);

    // Network offline error -> throws ApiError(0, isNetworkError), ZERO logout calls
    globalThis.fetch = async () => {
      throw new TypeError("Failed to fetch");
    };
    await assert.rejects(
      () => mod.apiCall("/projects"),
      (err) => err instanceof mod.ApiError && err.status === 0 && err.isNetworkError === true,
    );
    assert.equal(logoutCalls, 0, "network errors must NEVER log the user out");

    // Successful 200 clears the service outage banner automatically
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ success: true, data: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    await mod.apiCall("/projects");
    assert.equal(statusHistory.at(-1)?.unavailable, false);

    // Persistent 401 even after forced refresh -> triggers onUnauthorized ONCE across concurrent calls
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({ success: false, error: { code: "unauthorized", message: "Invalid or expired session" } }),
        { status: 401, headers: { "Content-Type": "application/json" } },
      );
    await Promise.allSettled([mod.apiCall("/projects"), mod.apiCall("/notifications")]);
    assert.equal(logoutCalls, 1, "persistent 401 must fire onUnauthorized exactly once");
  } finally {
    unsubscribe();
    globalThis.fetch = origFetch;
  }
});

test("13. Firebase persistence, auth hydration guard, and redirect-loop prevention are wired", () => {
  assert.match(firebaseSrc, /initializeApp\(firebaseConfig\)/);
  assert.match(firebaseSrc, /new GoogleAuthProvider\(\)/);
  assert.match(firebaseSrc, /browserLocalPersistence/);
  assert.match(firebaseSrc, /setPersistence\(auth,\s*browserLocalPersistence\)/);
  assert.match(authSrc, /signInWithPopup\(auth,\s*googleProvider\)/);
  assert.match(authSrc, /getIdToken\(true\)/);
  assert.match(authSrc, /await authPersistenceReady/);
  assert.match(authSrc, /await auth\.authStateReady\(\)/);
  assert.match(authSrc, /onIdTokenChanged/);
  assert.match(apiSrc, /inflightRefresh/);
  assert.match(appSrc, /PUBLIC_AUTH_SAFE_PATHS/);
  assert.match(appSrc, /setEmail\(null\)/);
});

test("14. Logout and subsequent re-login reset session guard and send fresh Authorization Bearer headers", async () => {
  const mod = await loadApiModule();
  let token = "session-1-token";
  let logoutCount = 0;
  const seenAuth = [];

  mod.setTokenProvider(async () => token);
  mod.setTokenRefresher(async () => null);
  mod.setUnauthorizedHandler(() => {
    logoutCount += 1;
    token = null;
  });

  const origFetch = globalThis.fetch;
  try {
    // Session 1 expires with persistent 401 -> logs out once
    globalThis.fetch = async (_url, init) => {
      seenAuth.push(init?.headers?.Authorization ?? null);
      if (init?.headers?.Authorization === "Bearer session-2-token") {
        return new Response(JSON.stringify({ success: true, data: { ok: true } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ success: false, error: { code: "unauthorized", message: "Expired" } }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    };

    await assert.rejects(() => mod.apiCall("/projects"), (err) => err instanceof mod.ApiError && err.status === 401);
    assert.equal(logoutCount, 1);

    // Re-login with fresh token resets guard and authorizes backend call
    token = "session-2-token";
    mod.resetSessionGuard();
    const res = await mod.apiCall("/projects");
    assert.deepEqual(res, { ok: true });
    assert.equal(seenAuth.at(-1), "Bearer session-2-token");

    // A later genuine 401 in session 2 fires logout again (guard was properly reset)
    token = "session-2-expired";
    await assert.rejects(() => mod.apiCall("/notifications"), (err) => err instanceof mod.ApiError && err.status === 401);
    assert.equal(logoutCount, 2);
  } finally {
    globalThis.fetch = origFetch;
  }
});
