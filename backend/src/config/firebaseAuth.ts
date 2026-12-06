import crypto from "node:crypto";
import { env } from "./env.js";
import { logger } from "../utils/logger.js";

const FIREBASE_CERTS_URL =
  "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com";

// RFC 4122 DNS namespace UUID used to derive a stable UUIDv5 from a Firebase UID.
const UUID_NAMESPACE = Buffer.from("6ba7b8109dad11d180b400c04fd430c8", "hex");

export type FirebaseClaims = {
  uid: string;
  email?: string;
  emailVerified: boolean;
  name?: string;
  picture?: string;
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
  const res = await fetch(FIREBASE_CERTS_URL);
  if (!res.ok) {
    throw new Error(`Failed to fetch Firebase public keys (${res.status})`);
  }
  const certs = (await res.json()) as Record<string, string>;
  cachedCerts = certs;
  certsExpiresAt = Date.now() + parseMaxAge(res.headers.get("cache-control"));
  return certs;
}

function decodeJsonPart<T>(b64url: string): T | null {
  try {
    const raw = Buffer.from(b64url, "base64url").toString("utf8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function isFirebaseTokenIssuer(token: string): boolean {
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const payload = decodeJsonPart<{ iss?: unknown }>(parts[1]);
  return payload?.iss === `https://securetoken.google.com/${env.firebaseProjectId}`;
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

export async function verifyFirebaseIdToken(token: string): Promise<FirebaseClaims | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts;

  const header = decodeJsonPart<{ alg?: unknown; kid?: unknown }>(headerB64);
  if (!header || header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) {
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
  if (!payload) return null;

  const projectId = env.firebaseProjectId;
  const expectedIssuer = `https://securetoken.google.com/${projectId}`;
  const now = Math.floor(Date.now() / 1000);

  if (payload.aud !== projectId || payload.iss !== expectedIssuer) return null;
  if (typeof payload.sub !== "string" || payload.sub.length === 0 || payload.sub.length > 128) return null;
  if (typeof payload.exp !== "number" || payload.exp <= now) return null;
  if (typeof payload.iat !== "number" || payload.iat > now + 300) return null;
  if (typeof payload.auth_time !== "number" || payload.auth_time > now + 300) return null;

  try {
    let certs = await getFirebaseCerts(false);
    let pem = certs[header.kid];
    if (!pem) {
      certs = await getFirebaseCerts(true);
      pem = certs[header.kid];
    }
    if (!pem) return null;

    const ok = crypto.verify(
      "RSA-SHA256",
      Buffer.from(`${headerB64}.${payloadB64}`),
      pem,
      Buffer.from(sigB64, "base64url"),
    );
    if (!ok) return null;
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, "Firebase token verification failed");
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
