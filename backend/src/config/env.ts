import "dotenv/config";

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

  supabaseUrl: req("SUPABASE_URL"),
  supabaseAnonKey: process.env.SUPABASE_ANON_KEY ?? "",
  supabaseServiceRoleKey: req("SUPABASE_SERVICE_ROLE_KEY"),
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
  jwtSecret: secret("JWT_SECRET", DEV_JWT_FALLBACK),

  // Shared secret the worker/publisher (and Railway cron) present to internal endpoints.
  workerToken: secret("WORKER_TOKEN", "dev-only-worker-token"),

  // 32-byte base64 master key for credential encryption. Generate:
  //   openssl rand -base64 32
  credentialEncryptionKey: encryptionKey(),
  publisherLeaseSeconds: num("PUBLISHER_LEASE_SECONDS", 300),
  youtubeOauth: {
    clientId: process.env.YOUTUBE_CLIENT_ID ?? "",
    clientSecret: process.env.YOUTUBE_CLIENT_SECRET ?? "",
    redirectUri: process.env.YOUTUBE_REDIRECT_URI ?? "",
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
