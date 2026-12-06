import "dotenv/config";
import crypto from "node:crypto";

function req(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (!v) throw new Error(`Missing required env var: ${name}`);
  return v;
}
const num = (name: string, d: number) => Number(process.env[name] ?? d);

export const env = {
  nodeEnv: process.env.NODE_ENV ?? "development",
  isProd: process.env.NODE_ENV === "production",
  port: num("PORT", 8080),
  frontendUrl: process.env.FRONTEND_URL ?? "http://localhost:5173",
  frontendUrls: (process.env.FRONTEND_URL ?? "http://localhost:5173")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),

  supabaseUrl: req("SUPABASE_URL"),
  supabaseAnonKey: req("SUPABASE_ANON_KEY"),
  supabaseServiceRoleKey: req("SUPABASE_SERVICE_ROLE_KEY"),
  supabaseBucket: process.env.SUPABASE_STORAGE_BUCKET ?? "ac-media",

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
  jwtSecret: process.env.JWT_SECRET ?? crypto.randomBytes(16).toString("hex"),

  // 32-byte base64 master key for credential encryption. Generate:
  //   openssl rand -base64 32
  credentialEncryptionKey: process.env.CREDENTIAL_ENCRYPTION_KEY ?? "",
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
  apiPublicUrl: process.env.API_PUBLIC_URL ?? "http://localhost:8080",

  maxUploadMb: num("MAX_UPLOAD_MB", 2048),
  maxVideoDuration: num("MAX_VIDEO_DURATION_SECONDS", 7200),
};

export const limits = {
  clipsPerJob: 10,
  minClipSeconds: 10,
  maxClipSeconds: 180,
};
