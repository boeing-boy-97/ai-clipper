/**
 * Content Security Policy regression & security tests for `frontend/vercel.json`
 * and `frontend/index.html` (and built `frontend/dist/index.html` when present).
 *
 * Ensures Firebase Auth (including token refresh via `securetoken.googleapis.com`),
 * Google OAuth popups, Firestore profile sync, Google Fonts (Inter), backend API,
 * and signed media previews are allowed WITHOUT weakening CSP protections.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const vercelConfig = JSON.parse(fs.readFileSync(path.resolve("vercel.json"), "utf8"));
const indexHtml = fs.readFileSync(path.resolve("index.html"), "utf8");

function parseCsp(headerValue) {
  const directives = new Map();
  for (const part of headerValue.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const tokens = trimmed.split(/\s+/);
    const name = tokens[0].toLowerCase();
    assert.equal(directives.has(name), false, `duplicate CSP directive: ${name}`);
    directives.set(name, new Set(tokens.slice(1)));
  }
  return directives;
}

const catchAllRule = vercelConfig.headers.find((h) => h.source === "/(.*)");
assert.ok(catchAllRule, "vercel.json must define headers for /(.*)");
const cspHeaders = catchAllRule.headers.filter(
  (h) => h.key.toLowerCase() === "content-security-policy",
);
assert.equal(cspHeaders.length, 1, "expected exactly one Content-Security-Policy header");
const csp = parseCsp(cspHeaders[0].value);

test("no duplicate meta Content-Security-Policy exists in index.html or dist/index.html", () => {
  assert.doesNotMatch(indexHtml, /http-equiv\s*=\s*["']content-security-policy["']/i);
  const distIndex = path.resolve("dist/index.html");
  if (fs.existsSync(distIndex)) {
    const built = fs.readFileSync(distIndex, "utf8");
    assert.doesNotMatch(built, /http-equiv\s*=\s*["']content-security-policy["']/i);
    // Ensure Vite emitted zero inline <script> blocks (keeps script-src free of 'unsafe-inline')
    const inlineScripts = [...built.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].filter(
      (m) => !/\bsrc\s*=/.test(m[1]) && m[2].trim().length > 0,
    );
    assert.equal(inlineScripts.length, 0, "built index.html must not contain inline scripts");
  }
});

test("connect-src allows Firebase Auth token refresh, Google OAuth, Firestore, backend API, and storage", () => {
  const connectSrc = csp.get("connect-src");
  assert.ok(connectSrc, "connect-src directive missing");
  const required = [
    "'self'",
    "https://ai-clipper-nye3.onrender.com",
    "https://identitytoolkit.googleapis.com",
    "https://securetoken.googleapis.com",
    "https://www.googleapis.com",
    "https://oauth2.googleapis.com",
    "https://firebaseinstallations.googleapis.com",
    "https://firebase.googleapis.com",
    "https://firestore.googleapis.com",
    "https://apis.google.com",
    "https://accounts.google.com",
    "https://*.firebaseapp.com",
    "https://*.web.app",
    "https://*.supabase.co",
    "https://*.r2.cloudflarestorage.com",
  ];
  for (const origin of required) {
    assert.equal(connectSrc.has(origin), true, `connect-src missing required source: ${origin}`);
  }
});

test("style-src and font-src allow Google Fonts (Inter)", () => {
  const styleSrc = csp.get("style-src");
  const fontSrc = csp.get("font-src");
  assert.ok(styleSrc?.has("'self'"));
  assert.ok(styleSrc?.has("'unsafe-inline'"));
  assert.ok(styleSrc?.has("https://fonts.googleapis.com"));
  assert.ok(fontSrc?.has("'self'"));
  assert.ok(fontSrc?.has("data:"));
  assert.ok(fontSrc?.has("https://fonts.gstatic.com"));
});

test("script-src, frame-src, img-src, and media-src support Google OAuth popups and media previews safely", () => {
  const scriptSrc = csp.get("script-src");
  for (const s of [
    "'self'",
    "https://apis.google.com",
    "https://www.gstatic.com",
    "https://www.google.com",
    "https://accounts.google.com",
  ]) {
    assert.equal(scriptSrc?.has(s), true, `script-src missing ${s}`);
  }
  assert.equal(scriptSrc?.has("'unsafe-eval'"), false, "script-src must NOT allow unsafe-eval");
  assert.equal(scriptSrc?.has("'unsafe-inline'"), false, "script-src must NOT allow unsafe-inline");

  const frameSrc = csp.get("frame-src");
  for (const s of [
    "'self'",
    "https://*.firebaseapp.com",
    "https://*.web.app",
    "https://accounts.google.com",
    "https://www.google.com",
  ]) {
    assert.equal(frameSrc?.has(s), true, `frame-src missing ${s}`);
  }

  const imgSrc = csp.get("img-src");
  for (const s of [
    "'self'",
    "data:",
    "blob:",
    "https://*.googleusercontent.com",
    "https://i.ytimg.com",
    "https://*.supabase.co",
    "https://*.r2.cloudflarestorage.com",
  ]) {
    assert.equal(imgSrc?.has(s), true, `img-src missing ${s}`);
  }

  const mediaSrc = csp.get("media-src");
  for (const s of ["'self'", "blob:", "https://*.supabase.co", "https://*.r2.cloudflarestorage.com"]) {
    assert.equal(mediaSrc?.has(s), true, `media-src missing ${s}`);
  }
});

test("CSP and companion security headers preserve strict protections without wildcards", () => {
  for (const [directive, values] of csp.entries()) {
    for (const v of values) {
      assert.notEqual(v, "*", `${directive} must not use unrestricted wildcard *`);
      assert.notEqual(v, "https:", `${directive} must not use unrestricted scheme https:`);
      assert.notEqual(v, "http:", `${directive} must not use unrestricted scheme http:`);
      assert.notEqual(v, "'unsafe-eval'", `${directive} must not use unsafe-eval`);
    }
  }
  assert.deepEqual([...(csp.get("default-src") ?? [])], ["'self'"]);
  assert.deepEqual([...(csp.get("object-src") ?? [])], ["'none'"]);
  assert.deepEqual([...(csp.get("base-uri") ?? [])], ["'self'"]);
  assert.deepEqual([...(csp.get("frame-ancestors") ?? [])], ["'self'"]);

  const headerMap = new Map(catchAllRule.headers.map((h) => [h.key.toLowerCase(), h.value]));
  assert.equal(headerMap.get("cross-origin-opener-policy"), "same-origin-allow-popups");
  assert.equal(headerMap.get("x-content-type-options"), "nosniff");
  assert.equal(headerMap.get("x-frame-options"), "SAMEORIGIN");
  assert.ok(headerMap.get("strict-transport-security")?.includes("max-age=31536000"));
});

test("index.html preconnects to securetoken.googleapis.com (not only securetoken.google.com)", () => {
  assert.match(indexHtml, /rel="preconnect"\s+href="https:\/\/securetoken\.googleapis\.com"/);
  assert.match(indexHtml, /rel="preconnect"\s+href="https:\/\/identitytoolkit\.googleapis\.com"/);
});

function matchesCspSource(urlStr, sourceSet, selfOrigin = "https://ai-clipper-lime.vercel.app") {
  const url = new URL(urlStr);
  for (const expr of sourceSet) {
    if (expr === "'self'" && url.origin === selfOrigin) return true;
    if (expr === "data:" && url.protocol === "data:") return true;
    if (expr === "blob:" && url.protocol === "blob:") return true;
    if (expr.startsWith("https://*.")) {
      const suffix = expr.slice("https://*".length); // e.g. ".firebaseapp.com"
      if (url.protocol === "https:" && url.hostname.endsWith(suffix) && url.hostname.length > suffix.length) {
        return true;
      }
    } else if (expr.startsWith("https://")) {
      if (url.origin === expr) return true;
    }
  }
  return false;
}

test("W3C CSP source matching allows confirmed failing URLs and rejects untrusted origins", () => {
  const connectAllowed = [
    "https://securetoken.googleapis.com/v1/token?key=public-key",
    "https://identitytoolkit.googleapis.com/v1/accounts:signInWithIdp?key=public-key",
    "https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=public-key",
    "https://firebaseinstallations.googleapis.com/v1/projects/gen-lang-client-0791330230/installations",
    "https://firestore.googleapis.com/google.firestore.v1.Firestore/Write/channel",
    "https://www.googleapis.com/identitytoolkit/v3/relyingparty/getProjectConfig",
    "https://oauth2.googleapis.com/token",
    "https://ai-clipper-nye3.onrender.com/api/v1/projects",
    "https://ai-clipper-nye3.onrender.com/api/v1/notifications",
    "https://vvglctljptwqbmktwyai.supabase.co/storage/v1/object/upload/sign/ac-media/u/file.mp4",
    "https://gen-lang-client-0791330230.firebaseapp.com/__/auth/experiments.json",
  ];
  for (const url of connectAllowed) {
    assert.equal(matchesCspSource(url, csp.get("connect-src")), true, `expected connect-src to allow ${url}`);
  }
  assert.equal(
    matchesCspSource("https://evil.example.com/exfiltrate", csp.get("connect-src")),
    false,
    "untrusted host must be blocked by connect-src",
  );
  assert.equal(
    matchesCspSource("https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap", csp.get("style-src")),
    true,
  );
  assert.equal(
    matchesCspSource("https://fonts.gstatic.com/s/inter/v18/UcCO3FwrK3iLTeHuS_nVMrMxCp50SjIw2boKoduKmMEVuLyfAZ9hiA.woff2", csp.get("font-src")),
    true,
  );
  assert.equal(
    matchesCspSource("https://evil.example.com/inject.js", csp.get("script-src")),
    false,
  );
  assert.equal(
    matchesCspSource("https://gen-lang-client-0791330230.firebaseapp.com/__/auth/iframe", csp.get("frame-src")),
    true,
  );
  assert.equal(
    matchesCspSource("https://accounts.google.com/o/oauth2/v2/auth", csp.get("frame-src")),
    true,
  );
  assert.equal(
    matchesCspSource("https://vvglctljptwqbmktwyai.supabase.co/storage/v1/object/sign/ac-media/clip.mp4", csp.get("media-src")),
    true,
  );
});
