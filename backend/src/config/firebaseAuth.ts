import crypto from "node:crypto";
import { env } from "./env.js";
import { logger } from "../utils/logger.js";

const FIREBASE_CERTS_URL =
  "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com";
const CERTS_FETCH_TIMEOUT_MS = 5_000;

// RFC 4122 DNS namespace UUID used to derive a stable UUIDv5 from a Firebase UID.
const UUID_NAMESPACE = Buffer.from("6ba7b8109dad11d180b400c04fd430c8", "hex");

export type FirebaseClaims = {
  uid: string;
  email?: string;
  emailVerified: boolean;
  name?: string;
  picture?: string;
};

/**
 * Thrown when Firebase public signing certificates cannot be fetched due to a
 * transient network / Google outage. Callers MUST treat this as HTTP 503
 * (dependency unavailable) rather than HTTP 401 so active users are not logged out.
 */
export class FirebaseVerificationUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FirebaseVerificationUnavailableError";
  }
}

export type VerifyFirebaseOptions = {
  projectId?: string;
  nowSeconds?: number;
  getCerts?: (forceRefresh: boolean) => Promise<Record<string, string>>;
};

let cachedCerts: Record<string, string> = {};
let certsExpiresAt = 0;

function parseMaxAge(cacheControl: string | null): number {
  const m = cacheControl?.match(/max-age=(\d+)/i);
  const seconds = m ? Number(m[1]) : 3600;
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 3_600_000;
}

async function getFirebaseCerts(forceRefresh = false): Promise<Record<string, string>> {
  if (!forceRefresh && Date.now() < certsExpiresAt && Object.keys(cachedCerts).length > 0) {
    return cachedCerts;
  }
  try {
    const res = await fetch(FIREBASE_CERTS_URL, {
      signal: AbortSignal.timeout(CERTS_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch Firebase public keys (HTTP ${res.status})`);
    }
    const certs = (await res.json()) as Record<string, string>;
    cachedCerts = certs;
    certsExpiresAt = Date.now() + parseMaxAge(res.headers.get("cache-control"));
    return certs;
  } catch (err) {
    // If we still hold previously downloaded certificates and this was a periodic
    // expiry refresh (not an unknown-kid forced fetch), keep serving them during
    // a brief Google CDN blip instead of returning 503 to every request.
    if (!forceRefresh && Object.keys(cachedCerts).length > 0) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "Firebase cert refresh failed; using stale cached public keys temporarily",
      );
      return cachedCerts;
    }
    throw new FirebaseVerificationUnavailableError(
      err instanceof Error ? err.message : "Failed to fetch Firebase public keys",
    );
  }
}

function decodeJsonPart<T>(b64url: string): T | null {
  try {
    const raw = Buffer.from(b64url, "base64url").toString("utf8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function isFirebaseTokenIssuer(token: string, projectId = env.firebaseProjectId): boolean {
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const payload = decodeJsonPart<{ iss?: unknown }>(parts[1]);
  return payload?.iss === `https://securetoken.google.com/${projectId}`;
}

export function firebaseUidToUuid(uid: string): string {
  const hash = crypto
    .createHash("sha1")
    .update(UUID_NAMESPACE)
    .update(`firebase:${uid}`)
    .digest();
  hash[6] = (hash[6] & 0x0f) | 0x50; // version 5
  hash[8] = (hash[8] & 0x3f) | 0x80; // variant RFC 4122
  const hex = hash.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Verifies a Firebase Auth ID token using Google's official RS256 X.509 signing
 * certificates and claim rules (alg, kid, aud, iss, sub, exp, iat, auth_time).
 *
 * Returns verified claims, `null` when the token itself is invalid/expired, or
 * throws `FirebaseVerificationUnavailableError` when Google's certificate endpoint
 * cannot be reached.
 */
export async function verifyFirebaseIdToken(
  token: string,
  options: VerifyFirebaseOptions = {},
): Promise<FirebaseClaims | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts;
  if (!headerB64 || !payloadB64 || !sigB64) return null;

  const header = decodeJsonPart<{ alg?: unknown; kid?: unknown }>(headerB64);
  if (!header || header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) {
    logger.warn({ reason: "invalid_header" }, "Firebase token rejected");
    return null;
  }

  const payload = decodeJsonPart<{
    aud?: unknown;
    iss?: unknown;
    sub?: unknown;
    exp?: unknown;
    iat?: unknown;
    auth_time?: unknown;
    email?: unknown;
    email_verified?: unknown;
    name?: unknown;
    picture?: unknown;
  }>(payloadB64);
  if (!payload) {
    logger.warn({ reason: "malformed_payload" }, "Firebase token rejected");
    return null;
  }

  const projectId = options.projectId ?? env.firebaseProjectId;
  const expectedIssuer = `https://securetoken.google.com/${projectId}`;
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);

  if (payload.aud !== projectId) {
    logger.warn({ reason: "wrong_audience", expectedProjectId: projectId }, "Firebase token rejected");
    return null;
  }
  if (payload.iss !== expectedIssuer) {
    logger.warn({ reason: "wrong_issuer", expectedProjectId: projectId }, "Firebase token rejected");
    return null;
  }
  if (typeof payload.sub !== "string" || payload.sub.length === 0 || payload.sub.length > 128) {
    logger.warn({ reason: "invalid_subject" }, "Firebase token rejected");
    return null;
  }
  if (typeof payload.exp !== "number" || payload.exp <= now) {
    logger.warn({ reason: "token_expired" }, "Firebase token rejected");
    return null;
  }
  if (typeof payload.iat !== "number" || payload.iat > now + 300) {
    logger.warn({ reason: "future_iat" }, "Firebase token rejected");
    return null;
  }
  if (typeof payload.auth_time !== "number" || payload.auth_time > now + 300) {
    logger.warn({ reason: "future_auth_time" }, "Firebase token rejected");
    return null;
  }

  const loadCerts = options.getCerts ?? getFirebaseCerts;
  let certs = await loadCerts(false);
  let pem = certs[header.kid];
  if (!pem) {
    certs = await loadCerts(true);
    pem = certs[header.kid];
  }
  if (!pem) {
    logger.warn({ reason: "unknown_kid", kid: header.kid }, "Firebase token rejected");
    return null;
  }

  try {
    const ok = crypto.verify(
      "RSA-SHA256",
      Buffer.from(`${headerB64}.${payloadB64}`),
      pem,
      Buffer.from(sigB64, "base64url"),
    );
    if (!ok) {
      logger.warn({ reason: "invalid_signature" }, "Firebase token rejected");
      return null;
    }
  } catch (err) {
    logger.warn(
      { reason: "signature_verify_error", err: err instanceof Error ? err.message : String(err) },
      "Firebase token signature verification threw",
    );
    return null;
  }

  return {
    uid: payload.sub,
    email: typeof payload.email === "string" ? payload.email : undefined,
    emailVerified: payload.email_verified === true,
    name: typeof payload.name === "string" ? payload.name : undefined,
    picture: typeof payload.picture === "string" ? payload.picture : undefined,
  };
}
