import "dotenv/config";

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function req(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (!v) throw new Error(`Missing required env var: ${name}`);
  return v;
}
const num = (name: string, d: number) => Number(process.env[name] ?? d);

const isProd = process.env.NODE_ENV === "production";
const DEV_JWT_FALLBACK = "dev-only-insecure-jwt-secret";

/**
 * Secrets must never silently fall back to something random or empty in production:
 * a per-process random JWT secret invalidates every session on restart, and an empty
 * encryption key silently stores provider credentials with no encryption at all.
 * Fail loudly at boot instead of leaking or losing data later.
 */
function secret(name: string, devFallback: string): string {
  const v = process.env[name];
  if (v && v.length >= 16) return v;
  if (isProd) throw new Error(`${name} must be set to at least 16 characters in production`);
  return v || devFallback;
}

function encryptionKey(): string {
  const v = process.env.CREDENTIAL_ENCRYPTION_KEY ?? "";
  if (v) {
    if (Buffer.from(v, "base64").length !== 32) {
      throw new Error("CREDENTIAL_ENCRYPTION_KEY must be 32 bytes, base64 encoded (openssl rand -base64 32)");
    }
    return v;
  }
  if (isProd) throw new Error("CREDENTIAL_ENCRYPTION_KEY is required in production");
  return ""; // crypto.ts refuses to encrypt/decrypt without it rather than storing plaintext
}

/**
 * In production, report EVERY missing/invalid required variable in one boot
 * failure instead of crashing on the first one and forcing a restart loop per
 * variable (on Render, each failed deploy named only SUPABASE_URL and the
 * next missing secret surfaced on the next restart). The individual guards
 * below (req/secret/encryptionKey) remain as safety nets.
 */
function assertProductionConfig(): void {
  if (!isProd) return;
  const problems: string[] = [];
  const rawSupabaseUrl = process.env.SUPABASE_URL?.trim() ?? "";
  if (!rawSupabaseUrl) {
    problems.push(
      "SUPABASE_URL is required (Supabase Dashboard -> Project Settings -> API -> Project URL; on Render: service -> Environment)",
    );
  } else if (!isValidHttpUrl(rawSupabaseUrl)) {
    problems.push("SUPABASE_URL must be a valid HTTP or HTTPS URL");
  }
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY) {
    problems.push(
      "SUPABASE_SERVICE_ROLE_KEY is required (same API page, service_role secret — server-side only, never expose it to the browser)",
    );
  }
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 16) {
    problems.push("JWT_SECRET must be set to at least 16 characters (generate: openssl rand -hex 32)");
  }
  if (!process.env.WORKER_TOKEN || process.env.WORKER_TOKEN.length < 16) {
    problems.push(
      "WORKER_TOKEN must be set to at least 16 characters and match the worker/publisher (generate: openssl rand -hex 24)",
    );
  }
  const encryptionKeyValue = process.env.CREDENTIAL_ENCRYPTION_KEY ?? "";
  if (!encryptionKeyValue) {
    problems.push(
      "CREDENTIAL_ENCRYPTION_KEY is required (base64 of exactly 32 bytes — generate: openssl rand -base64 32; must match the worker/publisher and any previously stored credentials)",
    );
  } else if (Buffer.from(encryptionKeyValue, "base64").length !== 32) {
    problems.push("CREDENTIAL_ENCRYPTION_KEY must be 32 bytes, base64 encoded (openssl rand -base64 32)");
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
    .map((s) => s.trim())
    .filter(Boolean)[0] ?? "http://localhost:3000",
  frontendUrls: (process.env.FRONTEND_URL ?? "http://localhost:3000")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),

  supabaseUrl: (() => {
    const raw = process.env.SUPABASE_URL?.trim() ?? "";
    if (isProd) return req("SUPABASE_URL");
    return isValidHttpUrl(raw) ? raw : "";
  })(),
  supabaseAnonKey: process.env.SUPABASE_ANON_KEY ?? "",
  supabaseServiceRoleKey: isProd
    ? req("SUPABASE_SERVICE_ROLE_KEY")
    : (process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ?? ""),
  supabaseBucket: process.env.SUPABASE_STORAGE_BUCKET ?? "ac-media",
  firebaseProjectId: process.env.FIREBASE_PROJECT_ID ?? "gen-lang-client-0791330230",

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

  redisUrl: process.env.REDIS_URL ?? "",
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
    clientId: process.env.YOUTUBE_CLIENT_ID ?? "",
    clientSecret: process.env.YOUTUBE_CLIENT_SECRET ?? "",
    redirectUri: process.env.YOUTUBE_REDIRECT_URI ?? "",
  },
  googleDriveOauth: {
    clientId: process.env.GOOGLE_DRIVE_CLIENT_ID ?? "",
    clientSecret: process.env.GOOGLE_DRIVE_CLIENT_SECRET ?? "",
    redirectUri: process.env.GOOGLE_DRIVE_REDIRECT_URI ?? "",
  },
  metaOauth: {
    appId: process.env.META_APP_ID ?? "",
    appSecret: process.env.META_APP_SECRET ?? "",
    redirectUri: process.env.META_REDIRECT_URI ?? "",
  },
  // Render injects RENDER_EXTERNAL_URL (e.g. https://ai-clipper-api.onrender.com);
  // without this fallback OAuth callback URLs would be built against localhost
  // whenever API_PUBLIC_URL is not set explicitly. Trailing slashes are stripped
  // because callers interpolate `${apiPublicUrl}/api/v1/...`.
  apiPublicUrl: (
    process.env.API_PUBLIC_URL ||
    process.env.RENDER_EXTERNAL_URL ||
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
