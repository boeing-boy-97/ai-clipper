import crypto from "node:crypto";
import { env } from "../config/env.js";
import { serverError } from "../utils/errors.js";

/**
 * Envelope encryption for provider secrets and OAuth tokens.
 *
 * - AES-256-GCM, a fresh 12-byte IV per encryption.
 * - Ciphertext format: `v<version>:<iv_b64>:<tag_b64>:<ciphertext_b64>`
 * - The master key lives ONLY in the environment (a secret manager in production),
 *   never in the database. Keys are versioned so rotation does not require a migration.
 * - Fingerprints let us detect "same key pasted again" without decrypting.
 */
const ALGO = "aes-256-gcm";

function keyFor(version: number): Buffer {
  const raw =
    version === 1
      ? env.credentialEncryptionKey
      : (process.env[`CREDENTIAL_ENCRYPTION_KEY_V${version}`] ?? "");
  if (!raw) throw serverError(`Missing CREDENTIAL_ENCRYPTION_KEY_V${version}`);
  const buf = Buffer.from(raw, "base64");
  if (buf.length !== 32) {
    throw serverError(
      `CREDENTIAL_ENCRYPTION_KEY_V${version} must be 32 bytes base64 (got ${buf.length}). Generate with: openssl rand -base64 32`,
    );
  }
  return buf;
}

export const CURRENT_KEY_VERSION = Number(process.env.CREDENTIAL_ENCRYPTION_KEY_VERSION ?? 1);

export function encryptSecret(plaintext: string): { ciphertext: string; version: number } {
  const version = CURRENT_KEY_VERSION;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGO, keyFor(version), iv);
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    ciphertext: `v${version}:${iv.toString("base64")}:${tag.toString("base64")}:${enc.toString("base64")}`,
    version,
  };
}

export function decryptSecret(ciphertext: string): string {
  const parts = ciphertext.split(":");
  if (parts.length !== 4 || !parts[0].startsWith("v")) throw serverError("Malformed ciphertext");
  const version = Number(parts[0].slice(1));
  const [, ivB64, tagB64, dataB64] = parts;
  const decipher = crypto.createDecipheriv(ALGO, keyFor(version), Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(dataB64, "base64")),
    decipher.final(),
  ]).toString("utf8");
}

/** Stable, non-reversible identifier for "is this the same secret?" checks. */
export function fingerprint(plaintext: string): string {
  return crypto.createHash("sha256").update(plaintext).digest("hex").slice(0, 32);
}

/** Display-safe hint, e.g. `sk-proj…9fA2`. Never enough to reconstruct the key. */
export function maskSecret(plaintext: string): string {
  const trimmed = plaintext.trim();
  if (trimmed.length <= 8) return "•".repeat(trimmed.length);
  return `${trimmed.slice(0, 7)}…${trimmed.slice(-4)}`;
}
