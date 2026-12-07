import "dotenv/config";

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Normalizes an environment variable value by trimming outer whitespace/newlines
 * and stripping a single pair of matching surrounding quotes (`"..."` or `'...'`).
 * Returns whether the raw value had to be cleaned so startup diagnostics can warn
 * without ever printing the secret value itself.
 */
export function sanitizeEnvValue(raw: string | undefined): { value: string; cleaned: boolean } {
  if (raw === undefined) return { value: "", cleaned: false };
  let v = raw.trim();
  let cleaned = v !== raw;
  if (
    v.length >= 2 &&
    ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))
  ) {
    v = v.slice(1, -1).trim();
    cleaned = true;
  }
  return { value: v, cleaned };
}

export function extractSupabaseProjectRef(url: string): string | null {
  try {
    const parsed = new URL(url);
    const match = parsed.hostname.match(/^([a-z0-9]{10,40})\.supabase\.(?:co|in|red)$/i);
    return match ? match[1].toLowerCase() : null;
  } catch {
    return null;
  }
}

type DecodedJwtPayload = {
  role?: unknown;
  ref?: unknown;
  iss?: unknown;
  exp?: unknown;
};

function decodeJwtPayload(token: string): DecodedJwtPayload | null {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return null;
  try {
    const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as {
      alg?: unknown;
    };
    if (!header || typeof header.alg !== "string") return null;
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return payload && typeof payload === "object" ? (payload as DecodedJwtPayload) : null;
  } catch {
    return null;
  }
}

export type SupabaseKeyFormat =
  | "missing"
  | "jwt"
  | "sb_secret"
  | "sb_publishable"
  | "masked"
  | "opaque";

export type SupabaseConfigDiagnostics = {
  configured: boolean;
  urlValid: boolean;
  urlProjectRef: string | null;
  keyFormat: SupabaseKeyFormat;
  keyRole: string | null;
  keyProjectRef: string | null;
  keyExpired: boolean;
  keyLength: number;
  hasInternalWhitespace: boolean;
  matchesAnonKey: boolean;
  projectRefMismatch: boolean;
  sanitizedUrl: boolean;
  sanitizedKey: boolean;
  errors: string[];
  warnings: string[];
};

/**
 * Inspects Supabase URL & server-side key metadata without ever embedding any secret
 * value or key characters in the returned diagnostics.
 */
export function inspectSupabaseConfig(
  rawUrl: string | undefined,
  rawServiceKey: string | undefined,
  rawAnonKey?: string | undefined,
): SupabaseConfigDiagnostics {
  const urlClean = sanitizeEnvValue(rawUrl);
  const url = urlClean.value.replace(/\/+$/, "");
  const keyClean = sanitizeEnvValue(rawServiceKey);
  const key = keyClean.value;
  const anonClean = sanitizeEnvValue(rawAnonKey);
  const anonKey = anonClean.value;

  const urlValid = Boolean(url) && isValidHttpUrl(url);
  const urlProjectRef = urlValid ? extractSupabaseProjectRef(url) : null;
  const hasInternalWhitespace = /\s/.test(key);
  const matchesAnonKey = Boolean(key && anonKey && key === anonKey);

  let keyFormat: SupabaseKeyFormat = "missing";
  let keyRole: string | null = null;
  let keyProjectRef: string | null = null;
  let keyExpired = false;

  if (key) {
    if (/[\u00b7\u2022*]/.test(key)) {
      keyFormat = "masked";
    } else if (key.startsWith("sb_publishable_")) {
      keyFormat = "sb_publishable";
    } else if (key.startsWith("sb_secret_")) {
      keyFormat = "sb_secret";
    } else {
      const payload = decodeJwtPayload(key);
      if (payload) {
        keyFormat = "jwt";
        keyRole = typeof payload.role === "string" ? payload.role : null;
        keyProjectRef = typeof payload.ref === "string" ? payload.ref.toLowerCase() : null;
        if (typeof payload.exp === "number" && payload.exp <= Math.floor(Date.now() / 1000)) {
          keyExpired = true;
        }
      } else {
        keyFormat = "opaque";
      }
    }
  }

  const projectRefMismatch = Boolean(
    urlProjectRef && keyProjectRef && urlProjectRef !== keyProjectRef,
  );

  const errors: string[] = [];
  const warnings: string[] = [];

  if (!url) {
    errors.push(
      "SUPABASE_URL is required (Supabase Dashboard -> Project Settings -> API -> Project URL; on Render: service -> Environment)",
    );
  } else if (!urlValid) {
    errors.push("SUPABASE_URL must be a valid HTTP or HTTPS URL");
  }

  if (!key) {
    errors.push(
      "SUPABASE_SERVICE_ROLE_KEY is required (Supabase Dashboard -> Project Settings -> API Keys -> legacy service_role secret — server-side only, never expose to the browser)",
    );
  } else {
    if (hasInternalWhitespace) {
      errors.push(
        "SUPABASE_SERVICE_ROLE_KEY contains whitespace or line breaks; paste the key as a single line without spaces or newlines",
      );
    }
    if (keyFormat === "masked") {
      errors.push(
        "SUPABASE_SERVICE_ROLE_KEY appears to be a masked dashboard preview (contains placeholder dots/asterisks); reveal and copy the full secret key",
      );
    }
    if (keyFormat === "sb_publishable") {
      errors.push(
        "SUPABASE_SERVICE_ROLE_KEY is set to a publishable (client) key; configure the server-side service_role JWT (or sb_secret_ key) instead",
      );
    }
    if (keyFormat === "jwt" && keyRole && keyRole !== "service_role") {
      errors.push(
        `SUPABASE_SERVICE_ROLE_KEY has JWT role "${keyRole}" instead of "service_role" (do not use the anon key for backend admin operations)`,
      );
    }
    if (projectRefMismatch) {
      errors.push(
        `SUPABASE_SERVICE_ROLE_KEY belongs to Supabase project "${keyProjectRef}", which does not match SUPABASE_URL project "${urlProjectRef}"`,
      );
    }
    if (keyExpired) {
      errors.push("SUPABASE_SERVICE_ROLE_KEY JWT is expired; rotate it in Supabase Dashboard -> API Keys");
    }
    if (matchesAnonKey) {
      errors.push(
        "SUPABASE_SERVICE_ROLE_KEY matches SUPABASE_ANON_KEY; use the separate server-side service_role key",
      );
    }
    if (keyFormat === "sb_secret") {
      warnings.push(
        "SUPABASE_SERVICE_ROLE_KEY uses the sb_secret_ format; legacy service_role JWT is recommended for full compatibility across Auth Admin, Storage, and Python workers",
      );
    } else if (keyFormat === "opaque") {
      warnings.push(
        "SUPABASE_SERVICE_ROLE_KEY is not a recognized JWT or sb_secret_ key format",
      );
    }
  }

  if (urlClean.cleaned) {
    warnings.push("SUPABASE_URL had surrounding whitespace or quotes removed at boot; clean it in the host dashboard");
  }
  if (keyClean.cleaned) {
    warnings.push(
      "SUPABASE_SERVICE_ROLE_KEY had surrounding whitespace or quotes removed at boot; clean it in the host dashboard",
    );
  }

  return {
    configured: urlValid && Boolean(key) && errors.length === 0,
    urlValid,
    urlProjectRef,
    keyFormat,
    keyRole,
    keyProjectRef,
    keyExpired,
    keyLength: key.length,
    hasInternalWhitespace,
    matchesAnonKey,
    projectRefMismatch,
    sanitizedUrl: urlClean.cleaned,
    sanitizedKey: keyClean.cleaned,
    errors,
    warnings,
  };
}

function reqClean(name: string, fallback?: string): string {
  const { value } = sanitizeEnvValue(process.env[name]);
  const resolved = value || fallback || "";
  if (!resolved) throw new Error(`Missing required env var: ${name}`);
  return resolved;
}

const num = (name: string, d: number) => Number(process.env[name] ?? d);

const isProd = process.env.NODE_ENV === "production";
const DEV_JWT_FALLBACK = "dev-only-insecure-jwt-secret";
const DEFAULT_FIREBASE_PROJECT_ID = "gen-lang-client-0791330230";
const FIREBASE_PROJECT_ID_RE = /^[a-z][a-z0-9-]{2,62}$/;

/**
 * Secrets must never silently fall back to something random or empty in production:
 * a per-process random JWT secret invalidates every session on restart, and an empty
 * encryption key silently stores provider credentials with no encryption at all.
 * Fail loudly at boot instead of leaking or losing data later.
 */
function secret(name: string, devFallback: string): string {
  const { value } = sanitizeEnvValue(process.env[name]);
  if (value && value.length >= 16) return value;
  if (isProd) throw new Error(`${name} must be set to at least 16 characters in production`);
  return value || devFallback;
}

function encryptionKey(): string {
  const { value } = sanitizeEnvValue(process.env.CREDENTIAL_ENCRYPTION_KEY);
  if (value) {
    if (Buffer.from(value, "base64").length !== 32) {
      throw new Error("CREDENTIAL_ENCRYPTION_KEY must be 32 bytes, base64 encoded (openssl rand -base64 32)");
    }
    return value;
  }
  if (isProd) throw new Error("CREDENTIAL_ENCRYPTION_KEY is required in production");
  return ""; // crypto.ts refuses to encrypt/decrypt without it rather than storing plaintext
}

export const supabaseConfigDiagnostics = inspectSupabaseConfig(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  process.env.SUPABASE_ANON_KEY,
);

/**
 * In production, report EVERY missing/invalid required variable in one boot
 * failure instead of crashing on the first one and forcing a restart loop per
 * variable (on Render, each failed deploy named only SUPABASE_URL and the
 * next missing secret surfaced on the next restart). The individual guards
 * below remain as safety nets.
 */
function assertProductionConfig(): void {
  if (!isProd) return;
  const problems: string[] = [...supabaseConfigDiagnostics.errors];

  const jwt = sanitizeEnvValue(process.env.JWT_SECRET).value;
  if (!jwt || jwt.length < 16) {
    problems.push("JWT_SECRET must be set to at least 16 characters (generate: openssl rand -hex 32)");
  }
  const workerTok = sanitizeEnvValue(process.env.WORKER_TOKEN).value;
  if (!workerTok || workerTok.length < 16) {
    problems.push(
      "WORKER_TOKEN must be set to at least 16 characters and match the worker/publisher (generate: openssl rand -hex 24)",
    );
  }
  const encryptionKeyValue = sanitizeEnvValue(process.env.CREDENTIAL_ENCRYPTION_KEY).value;
  if (!encryptionKeyValue) {
    problems.push(
      "CREDENTIAL_ENCRYPTION_KEY is required (base64 of exactly 32 bytes — generate: openssl rand -base64 32; must match the worker/publisher and any previously stored credentials)",
    );
  } else if (Buffer.from(encryptionKeyValue, "base64").length !== 32) {
    problems.push("CREDENTIAL_ENCRYPTION_KEY must be 32 bytes, base64 encoded (openssl rand -base64 32)");
  }

  const firebasePid = sanitizeEnvValue(process.env.FIREBASE_PROJECT_ID).value;
  if (firebasePid && !FIREBASE_PROJECT_ID_RE.test(firebasePid)) {
    problems.push(
      "FIREBASE_PROJECT_ID has an invalid format (expected lowercase letters, digits, and hyphens, e.g. my-project-123)",
    );
  }

  if (problems.length > 0) {
    throw new Error(
      `Invalid production configuration (${problems.length} problem${problems.length === 1 ? "" : "s"}):\n` +
        problems.map((p) => `  - ${p}`).join("\n") +
        `\nSee render.yaml and docs/deployment.md section 4b for the full Render environment variable list.`,
    );
  }
}

assertProductionConfig();

export const env = {
  nodeEnv: process.env.NODE_ENV ?? "development",
  isProd: process.env.NODE_ENV === "production",
  port: num("PORT", 8080),
  frontendUrl: (process.env.FRONTEND_URL ?? "http://localhost:3000")
    .split(",")
    .map((s) => sanitizeEnvValue(s).value)
    .filter(Boolean)[0] ?? "http://localhost:3000",
  frontendUrls: (process.env.FRONTEND_URL ?? "http://localhost:3000")
    .split(",")
    .map((s) => sanitizeEnvValue(s).value)
    .filter(Boolean),

  supabaseUrl: (() => {
    const cleaned = sanitizeEnvValue(process.env.SUPABASE_URL).value.replace(/\/+$/, "");
    if (isProd) return reqClean("SUPABASE_URL").replace(/\/+$/, "");
    return isValidHttpUrl(cleaned) ? cleaned : "";
  })(),
  supabaseAnonKey: sanitizeEnvValue(process.env.SUPABASE_ANON_KEY).value,
  supabaseServiceRoleKey: isProd
    ? reqClean("SUPABASE_SERVICE_ROLE_KEY")
    : sanitizeEnvValue(process.env.SUPABASE_SERVICE_ROLE_KEY).value,
  supabaseBucket: sanitizeEnvValue(process.env.SUPABASE_STORAGE_BUCKET).value || "ac-media",
  firebaseProjectId:
    sanitizeEnvValue(process.env.FIREBASE_PROJECT_ID).value || DEFAULT_FIREBASE_PROJECT_ID,
  firebaseProjectIdExplicit: Boolean(sanitizeEnvValue(process.env.FIREBASE_PROJECT_ID).value),

  storageDriver: (process.env.STORAGE_DRIVER ?? "supabase") as "supabase" | "r2",
  r2: {
    accountId: process.env.R2_ACCOUNT_ID ?? "",
    accessKeyId: process.env.R2_ACCESS_KEY_ID ?? "",
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY ?? "",
    bucket: process.env.R2_BUCKET_NAME ?? "ai-clipper-media",
    endpoint:
      process.env.R2_ENDPOINT ??
      (process.env.R2_ACCOUNT_ID
        ? `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`
        : ""),
  },

  redisUrl: sanitizeEnvValue(process.env.REDIS_URL).value,
  queueChannel: sanitizeEnvValue(process.env.QUEUE_CHANNEL).value || "ac:jobs:new",
  youtubeApiKey: process.env.YOUTUBE_API_KEY ?? "",
  // URL import is opt-in only: the default pipeline requires an authorized original file.
  youtubeDownloadEnabled: (process.env.YOUTUBE_DOWNLOAD_ENABLED ?? "false") === "true",
  // Google Drive import is opt-in on the same principle; requires a drive.readonly OAuth grant.
  driveDownloadEnabled: (process.env.DRIVE_DOWNLOAD_ENABLED ?? "false") === "true",
  jwtSecret: secret("JWT_SECRET", DEV_JWT_FALLBACK),

  // Shared secret the worker/publisher (and Railway cron) present to internal endpoints.
  workerToken: secret("WORKER_TOKEN", "dev-only-worker-token"),

  // 32-byte base64 master key for credential encryption. Generate:
  //   openssl rand -base64 32
  credentialEncryptionKey: encryptionKey(),
  publisherLeaseSeconds: num("PUBLISHER_LEASE_SECONDS", 300),
  // Allow the API process to execute YouTube/Instagram uploads via atomic lease-fenced ticks
  // when a user approves a post or when an automation hands off with auto_publish=true.
  // Safe alongside the standalone Python publisher container because both fence on `locked_by`.
  inProcessPublisher: (process.env.IN_PROCESS_PUBLISHER ?? "true").toLowerCase() !== "false",
  internalSchedulerEnabled:
    isProd && (process.env.INTERNAL_SCHEDULER_ENABLED ?? "true").toLowerCase() !== "false",
  schedulerPollSeconds: Math.max(15, num("SCHEDULER_POLL_SECONDS", 60)),
  youtubeOauth: {
    // Accepts existing YOUTUBE_CLIENT_ID/SECRET first, with fallback aliases for
    // GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET so standard Google Cloud env naming works seamlessly.
    clientId:
      sanitizeEnvValue(process.env.YOUTUBE_CLIENT_ID).value ||
      sanitizeEnvValue(process.env.GOOGLE_CLIENT_ID).value,
    clientSecret:
      sanitizeEnvValue(process.env.YOUTUBE_CLIENT_SECRET).value ||
      sanitizeEnvValue(process.env.GOOGLE_CLIENT_SECRET).value,
    redirectUri: sanitizeEnvValue(process.env.YOUTUBE_REDIRECT_URI).value,
  },
  googleDriveOauth: {
    clientId: sanitizeEnvValue(process.env.GOOGLE_DRIVE_CLIENT_ID).value,
    clientSecret: sanitizeEnvValue(process.env.GOOGLE_DRIVE_CLIENT_SECRET).value,
    redirectUri: sanitizeEnvValue(process.env.GOOGLE_DRIVE_REDIRECT_URI).value,
  },
  metaOauth: {
    appId: sanitizeEnvValue(process.env.META_APP_ID).value,
    appSecret: sanitizeEnvValue(process.env.META_APP_SECRET).value,
    redirectUri: sanitizeEnvValue(process.env.META_REDIRECT_URI).value,
  },
  // Render injects RENDER_EXTERNAL_URL (e.g. https://ai-clipper-api.onrender.com);
  // without this fallback OAuth callback URLs would be built against localhost
  // whenever API_PUBLIC_URL is not set explicitly. Trailing slashes are stripped
  // because callers interpolate `${apiPublicUrl}/api/v1/...`.
  apiPublicUrl: (
    sanitizeEnvValue(process.env.API_PUBLIC_URL).value ||
    sanitizeEnvValue(process.env.RENDER_EXTERNAL_URL).value ||
    "http://localhost:8080"
  ).replace(/\/+$/, ""),

  maxUploadMb: num("MAX_UPLOAD_MB", 2048),
  maxVideoDuration: num("MAX_VIDEO_DURATION_SECONDS", 7200),
};

export const limits = {
  clipsPerJob: 10,
  minClipSeconds: 10,
  maxClipSeconds: 180,
};
