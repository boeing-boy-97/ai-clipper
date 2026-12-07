/**
 * Diagnostic helpers for Firebase Auth errors.
 *
 * `auth/internal-error` is a catch-all: Firebase wraps the *real* server-side
 * reason inside the error message as a JSON blob, e.g.
 *   {"error":{"errors":[{"domain":"usageLimits","reason":"keyExpired",...}],...}}
 * Surfaced naively, the user only sees a generic "internal error" and has no
 * way to know whether the project's Authentication is disabled, the API key
 * expired, or a quota was hit. These helpers unwrap that detail into a clear,
 * actionable message.
 *
 * This module intentionally imports nothing from Firebase so it can be imported
 * eagerly by the Auth page without pulling the ~475 KB Firebase chunk into the
 * first-paint bundle.
 */

type WrappedFirebaseError = {
  error?: {
    errors?: { reason?: string; domain?: string; message?: string }[];
    message?: string;
  };
};

/** Extract the underlying `reason` (e.g. "keyExpired", "usageLimits") Firebase
 *  buried inside an `auth/internal-error` message, or "" if none is found. */
export function extractInternalReason(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  try {
    const parsed = JSON.parse(raw) as WrappedFirebaseError;
    return parsed?.error?.errors?.[0]?.reason ?? parsed?.error?.message ?? "";
  } catch {
    // Not valid JSON — fall back to scanning for a "reason":"..." pair.
    const m = raw.match(/"reason"\s*:\s*"([^"]+)"/);
    return m ? m[1] : "";
  }
}

const REASON_MESSAGES: Record<string, string> = {
  keyExpired:
    "The Firebase API key has expired or hit a usage limit. In Google Cloud Console → APIs & Services → Credentials → API Keys, open this key, check its status/quota, then either regenerate it (and update VITE_FIREBASE_API_KEY in Vercel) or remove any usage limit.",
  usageLimits:
    "The Firebase project hit a usage/quota limit. In Google Cloud Console → APIs & Services → Credentials → API Keys, check this key's quota, and review Firebase Console → Authentication → Quotas.",
  quotaExceeded:
    "The Firebase Authentication quota was exceeded. Check and raise the quota in the Firebase Console → Authentication → Quotas, then retry.",
  apiKeyNotValid:
    "The Firebase API key is invalid or restricted. In Google Cloud Console → APIs & Services → Credentials → API Keys, verify the key allows the Firebase Authentication API and includes the domain ai-clipper-lime.vercel.app.",
  projectNotFound:
    "The Firebase project in the app's configuration was not found. Verify the project ID and API key in the Vercel environment variables.",
  domainNotAllowed:
    "The sign-in domain is not authorized. Add ai-clipper-lime.vercel.app to Firebase Console → Authentication → Settings → Authorized domains.",
};

/** Turn an `auth/internal-error` into a specific, actionable message that names
 *  the real underlying cause instead of a generic "internal error". */
export function diagnoseInternalError(error: unknown): string {
  const reason = extractInternalReason(error);
  if (reason && REASON_MESSAGES[reason]) return REASON_MESSAGES[reason];
  if (reason) {
    return `Sign-in failed on this Firebase project (Firebase reason: ${reason}). Check Firebase Console → Authentication and the API key in Google Cloud Console, then retry.`;
  }
  return "Sign-in failed on this Firebase project with an internal error. Check Firebase Console → Authentication → Sign-in method (enable Email/Password and Google), and the API key/quota in Google Cloud Console, then retry.";
}
