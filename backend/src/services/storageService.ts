import { S3Client, PutObjectCommand, HeadObjectCommand, DeleteObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { env } from "../config/env.js";
import { supabaseAdmin } from "../config/supabase.js";
import { badRequest, serverError } from "../utils/errors.js";

/**
 * One signed-URL API over two drivers:
 *  - "supabase": Supabase Storage (zero extra setup, used for dev / small MVP)
 *  - "r2":       Cloudflare R2 via the S3 API (production, cheaper egress)
 * The worker reads the same STORAGE_DRIVER value, so files land in one place.
 */
const UPLOAD_TTL = 60 * 30;
const DOWNLOAD_TTL = 60 * 30;

let s3: S3Client | null = null;
function r2() {
  if (!env.r2.endpoint || !env.r2.accessKeyId) throw serverError("R2 is not configured");
  s3 ??= new S3Client({
    region: "auto",
    endpoint: env.r2.endpoint,
    credentials: { accessKeyId: env.r2.accessKeyId, secretAccessKey: env.r2.secretAccessKey },
  });
  return s3;
}

export const storage = {
  driver: env.storageDriver,

  async createUploadUrl(key: string, contentType: string) {
    if (env.storageDriver === "r2") {
      const url = await getSignedUrl(
        r2(),
        new PutObjectCommand({ Bucket: env.r2.bucket, Key: key, ContentType: contentType }),
        { expiresIn: UPLOAD_TTL },
      );
      return { url, method: "PUT" as const, headers: { "Content-Type": contentType }, expires_in: UPLOAD_TTL };
    }
    const { data, error } = await supabaseAdmin.storage.from(env.supabaseBucket).createSignedUploadUrl(key);
    if (error || !data) throw serverError(`Could not create upload URL: ${error?.message}`);
    return {
      url: data.signedUrl,
      method: "PUT" as const,
      // supabase-js uploadToSignedUrl uses these two headers
      headers: { "x-upsert": "true" },
      token: data.token,
      path: key,
      expires_in: UPLOAD_TTL,
    };
  },

  async createDownloadUrl(key: string, filename?: string) {
    if (env.storageDriver === "r2") {
      return getSignedUrl(
        r2(),
        new GetObjectCommand({ Bucket: env.r2.bucket, Key: key, ResponseContentDisposition: filename ? `attachment; filename="${filename}"` : undefined }),
        { expiresIn: DOWNLOAD_TTL },
      );
    }
    const { data, error } = await supabaseAdmin.storage
      .from(env.supabaseBucket)
      .createSignedUrl(key, DOWNLOAD_TTL, filename ? { download: filename } : undefined);
    if (error || !data) throw serverError(`Could not create download URL: ${error?.message}`);
    return data.signedUrl;
  },

  async stat(key: string): Promise<{ size: number; contentType?: string } | null> {
    if (env.storageDriver === "r2") {
      try {
        const h = await r2().send(new HeadObjectCommand({ Bucket: env.r2.bucket, Key: key }));
        return { size: Number(h.ContentLength ?? 0), contentType: h.ContentType };
      } catch {
        return null;
      }
    }
    const slash = key.lastIndexOf("/");
    const dir = key.slice(0, slash);
    const name = key.slice(slash + 1);
    const { data, error } = await supabaseAdmin.storage.from(env.supabaseBucket).list(dir, { search: name, limit: 100 });
    if (error) return null;
    const hit = data?.find((o) => o.name === name);
    if (!hit) return null;
    return { size: Number((hit as { metadata?: { size?: number } }).metadata?.size ?? 0) };
  },

  async remove(key: string) {
    if (env.storageDriver === "r2") {
      await r2().send(new DeleteObjectCommand({ Bucket: env.r2.bucket, Key: key }));
      return;
    }
    await supabaseAdmin.storage.from(env.supabaseBucket).remove([key]);
  },
};

const ALLOWED = ["video/mp4", "video/quicktime", "video/x-matroska", "video/webm", "video/x-msvideo"];

export function assertUploadAllowed(contentType: string, sizeBytes: number) {
  if (!ALLOWED.includes(contentType)) {
    throw badRequest(`Unsupported file type. Allowed: ${ALLOWED.join(", ")}`);
  }
  const max = env.maxUploadMb * 1024 * 1024;
  if (sizeBytes > max) throw badRequest(`File too large. Maximum is ${env.maxUploadMb} MB.`);
}
