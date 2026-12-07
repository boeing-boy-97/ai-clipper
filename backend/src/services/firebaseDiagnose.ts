import { logger } from "../utils/logger.js";

/**
 * Firebase Auth diagnostic probe.
 *
 * `auth/internal-error` from the Firebase **Web** SDK is a catch-all: the real
 * server-side reason (API key expired, usage limit, provider disabled, ...) is
 * buried in the Identity Toolkit response and is never surfaced to the browser —
 * `error.message` is just "Firebase: Error (auth/internal-error)". Parsing the
 * client error therefore cannot recover the cause.
 *
 * The backend can reach the Identity Toolkit REST API directly (the same host it
 * already fetches Firebase signing certs from), so this service probes the
 * project with the public web API key and reports the true state: whether the
 * key is valid, whether Email/Password sign-in is enabled, and the exact reason
 * the API returns for a deliberately-invalid sign-in attempt. This is a non-
 * mutating, read-only probe — the fake credentials create nothing.
 */

export type FirebaseDiagnosis = {
  ok: boolean;
  checkedAt: string;
  projectId: string | null;
  apiKeyValid: boolean;
  emailPasswordEnabled: boolean | null;
  authorizedDomains: string[] | null;
  signInProbe: string;
  reason: string;
  diagnosis: string;
  details: Record<string, unknown>;
};

const GET_PROJECT_INFO =
  "https://www.googleapis.com/identitytoolkit/v3.relyingparty/getProjectInfo";
const SIGN_IN =
  "https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword";

type IdentityToolkitError = {
  error?: {
    message?: string;
    code?: number | string;
    reason?: string;
  };
};

async function toolkitGet(url: string, apiKey: string): Promise<{
  status: number;
  body: Record<string, unknown>;
  errorBody: IdentityToolkitError | null;
}> {
  const res = await fetch(url, {
    headers: { "User-Agent": "ai-clipper-diagnose/1.0" },
  });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  let errorBody: IdentityToolkitError | null = null;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (parsed && typeof parsed === "object") {
      body = parsed;
      if ("error" in parsed) errorBody = parsed as IdentityToolkitError;
    }
  } catch {
    /* non-JSON body */
  }
  return { status: res.status, body, errorBody };
}

async function toolkitPost(
  url: string,
  apiKey: string,
  payload: Record<string, unknown>,
): Promise<{
  status: number;
  body: Record<string, unknown>;
  errorBody: IdentityToolkitError | null;
}> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": "ai-clipper-diagnose/1.0",
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  let errorBody: IdentityToolkitError | null = null;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (parsed && typeof parsed === "object") {
      body = parsed;
      if ("error" in parsed) errorBody = parsed as IdentityToolkitError;
    }
  } catch {
    /* non-JSON body */
  }
  return { status: res.status, body, errorBody };
}

/** Map the Identity Toolkit's raw error message to a clear reason code. */
function classifySignInError(message: string | undefined, status: number): {
  apiKeyValid: boolean;
  emailPasswordEnabled: boolean | null;
  reason: string;
} {
  const msg = (message ?? "").toUpperCase();
  if (
    msg.includes("API_KEY_INVALID") ||
    msg.includes("API KEY NOT VALID") ||
    msg.includes("API KEY EXPIRED") ||
    msg.includes("KEY_EXPIRED") ||
    msg.includes("USAGE_LIMIT_EXCEEDED") ||
    msg.includes("QUOTA") ||
    status === 401 ||
    status === 403
  ) {
    if (msg.includes("KEY_EXPIRED") || msg.includes("API KEY EXPIRED"))
      return { apiKeyValid: false, emailPasswordEnabled: null, reason: "keyExpired" };
    if (msg.includes("USAGE_LIMIT_EXCEEDED") || msg.includes("QUOTA"))
      return { apiKeyValid: false, emailPasswordEnabled: null, reason: "usageLimits" };
    return { apiKeyValid: false, emailPasswordEnabled: null, reason: "apiKeyNotValid" };
  }
  if (msg.includes("OPERATION_NOT_ALLOWED"))
    return { apiKeyValid: true, emailPasswordEnabled: false, reason: "operationNotAllowed" };
  // Newer Identity Toolkit returns INVALID_LOGIN_CREDENTIALS for a credential
  // mismatch (replacing USER_NOT_FOUND / INVALID_PASSWORD). Crucially, the sign-in
  // endpoint processed the request, which only happens when Email/Password IS
  // enabled - so it confirms the provider is on and the key is valid.
  if (
    msg.includes("USER_NOT_FOUND") ||
    msg.includes("EMAIL_NOT_FOUND") ||
    msg.includes("INVALID_PASSWORD") ||
    msg.includes("INVALID_LOGIN_CREDENTIALS")
  )
    return { apiKeyValid: true, emailPasswordEnabled: true, reason: "providerEnabled" };
  return { apiKeyValid: true, emailPasswordEnabled: null, reason: msg || "unknown" };
}

export async function diagnoseFirebase(
  apiKey: string,
  projectId: string,
): Promise<FirebaseDiagnosis> {
  const checkedAt = new Date().toISOString();
  const details: Record<string, unknown> = {};

  let projectInfo: Record<string, unknown> | null = null;
  let projErr: IdentityToolkitError | null = null;
  try {
    const { status, body, errorBody } = await toolkitGet(
      `${GET_PROJECT_INFO}?key=${encodeURIComponent(apiKey)}`,
      apiKey,
    );
    details.getProjectInfo = { status, body, error: errorBody };
    if (status === 200 && !errorBody) projectInfo = body;
    projErr = errorBody;
  } catch (e) {
    details.getProjectInfoError = e instanceof Error ? e.message : String(e);
  }

  // The definitive probe: attempt a sign-in with deliberately-invalid credentials.
  // A provider that is enabled returns USER_NOT_FOUND / INVALID_PASSWORD (the key
  // is valid); a disabled provider returns OPERATION_NOT_ALLOWED; a bad/expired key
  // returns API_KEY_INVALID / KEY_EXPIRED / USAGE_LIMIT_EXCEEDED.
  let signInResult = { status: 0, message: "", reason: "probeDidNotRun" };
  try {
    const { status, errorBody } = await toolkitPost(
      `${SIGN_IN}?key=${encodeURIComponent(apiKey)}`,
      apiKey,
      { email: "diagnostic-probe@invalid.invalid", password: "diagnostic-invalid-password" },
    );
    const message = errorBody?.error?.message ?? "";
    details.signInProbe = { status, message, error: errorBody };
    const classified = classifySignInError(message, status);
    signInResult = { status, message, reason: classified.reason };
    details.signInClassification = classified;
  } catch (e) {
    details.signInProbeError = e instanceof Error ? e.message : String(e);
    signInResult = { status: 0, message: "", reason: "probeUnreachable" };
  }

  const fromProjectInfoAllowNativeAuth =
    typeof projectInfo?.allowNativeAuth === "boolean"
      ? (projectInfo.allowNativeAuth as boolean)
      : null;
  const apiKeyValid = signInResult.reason !== "apiKeyNotValid" &&
    signInResult.reason !== "keyExpired" &&
    signInResult.reason !== "usageLimits" &&
    signInResult.reason !== "probeUnreachable";
  const emailPasswordEnabled =
    signInResult.reason === "providerEnabled"
      ? true
      : signInResult.reason === "operationNotAllowed"
        ? false
        : fromProjectInfoAllowNativeAuth;

  const authorizedDomains =
    typeof projectInfo?.authorizedDomains === "object" &&
    projectInfo.authorizedDomains !== null
      ? (projectInfo.authorizedDomains as unknown as string[])
      : null;

  const { diagnosis, reason } = synthesize(
    apiKeyValid,
    emailPasswordEnabled,
    signInResult.reason,
    projectId,
    projectInfo,
    projErr,
  );

  return {
    ok: true,
    checkedAt,
    projectId: (projectInfo?.projectId as string) ?? projectId,
    apiKeyValid,
    emailPasswordEnabled,
    authorizedDomains,
    signInProbe: signInResult.reason,
    reason,
    diagnosis,
    details,
  };
}

function synthesize(
  apiKeyValid: boolean,
  emailPasswordEnabled: boolean | null,
  probeReason: string,
  projectId: string,
  projectInfo: Record<string, unknown> | null,
  projErr: IdentityToolkitError | null,
): { diagnosis: string; reason: string } {
  if (!apiKeyValid) {
    if (probeReason === "keyExpired")
      return {
        reason: "keyExpired",
        diagnosis:
          `The Firebase web API key has EXPIRED (reason: keyExpired). In Google Cloud Console → APIs & Services → Credentials → API Keys, open this key, check its status, and either regenerate it (then update VITE_FIREBASE_API_KEY in Vercel) or remove the usage-limit expiry. This blocks all Firebase Auth calls for project ${projectId}.`,
      };
    if (probeReason === "usageLimits")
      return {
        reason: "usageLimits",
        diagnosis:
          `The Firebase web API key has hit a USAGE LIMIT (reason: usageLimits). Check the key's quota in Google Cloud Console → APIs & Services → Credentials → API Keys, and Firebase Console → Authentication → Quotas for project ${projectId}, then retry.`,
      };
    return {
      reason: "apiKeyNotValid",
      diagnosis:
        `The Firebase web API key is INVALID or RESTRICTED (reason: apiKeyNotValid). In Google Cloud Console → APIs & Services → Credentials → API Keys, verify this key allows the Firebase Authentication API and includes the app's domain (ai-clipper-lime.vercel.app) in its restrictions, then update VITE_FIREBASE_API_KEY in Vercel. Project: ${projectId}.`,
    };
  }

  if (emailPasswordEnabled === false)
    return {
      reason: "operationNotAllowed",
      diagnosis:
        `Email/Password sign-in is NOT enabled for project ${projectId} (reason: operationNotAllowed). Open Firebase Console → Build → Authentication → Sign-in method and enable Email/Password, then retry.`,
    };

  if (emailPasswordEnabled === true)
    return {
      reason: "providerEnabled",
      diagnosis:
        `Confirmed: the Firebase web API key is VALID and Email/Password sign-in IS enabled for project ${projectId} (the probe reached the sign-in endpoint and returned ${probeReason}). So auth/internal-error is NOT caused by a disabled provider or an invalid/expired key. The most likely remaining cause is the Google sign-in (OAuth) client: check that VITE_FIREBASE_OAUTH_CLIENT_ID matches this project, that the OAuth client's authorized JavaScript origins include ai-clipper-lime.vercel.app, and that ai-clipper-lime.vercel.app is listed under Firebase Console > Authentication > Settings > Authorized domains. If you were using email/password, retry first - a transient Firebase backend error can also surface as auth/internal-error.`,
    };

  // Key looks valid but we couldn't confirm provider state from the probe.
  return {
    reason: probeReason,
    diagnosis:
      `Firebase Auth diagnostics are inconclusive for project ${projectId} (probe reason: ${probeReason}; projectInfo error: ${projErr?.error?.message ?? "none"}). The API key appears valid. Verify Email/Password and Google are enabled under Firebase Console → Build → Authentication → Sign-in method, and confirm the OAuth client ID matches this project.`,
  };
}

export function logDiagnosis(diag: FirebaseDiagnosis): void {
  logger.info(
    {
      projectId: diag.projectId,
      apiKeyValid: diag.apiKeyValid,
      emailPasswordEnabled: diag.emailPasswordEnabled,
      probe: diag.signInProbe,
      reason: diag.reason,
    },
    "Firebase Auth diagnostic probe completed",
  );
}
