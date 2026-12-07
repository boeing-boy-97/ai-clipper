import { S3Client, PutObjectCommand, HeadObjectCommand, DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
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

  /**
   * Lists every object key under a prefix.
   *
   * R2 uses S3 ListObjectsV2 with continuation-token pagination (the bucket may
   * hold more than 1000 objects). Supabase Storage paginates at 100 per call and
   * returns folders as entries with a null id, so it recurses one level and pages
   * until exhausted. Centralising both drivers here keeps the cleanup/orphan sweep
   * from silently returning an empty list on R2 (which would make a cleanup job
   * look successful while deleting nothing).
   */
  async listPrefix(prefix: string): Promise<string[]> {
    if (env.storageDriver === "r2") {
      const out: string[] = [];
      const norm = prefix.replace(/^\/+/, "");
      let continuationToken: string | undefined;
      for (;;) {
        const res = await r2().send(
          new ListObjectsV2Command({
            Bucket: env.r2.bucket,
            Prefix: norm,
            ContinuationToken: continuationToken,
          }),
        );
        for (const obj of res.Contents ?? []) {
          if (obj.Key) out.push(obj.Key);
        }
        if (!res.IsTruncated || !res.NextContinuationToken) break;
        continuationToken = res.NextContinuationToken;
      }
      return out;
    }
    // Supabase: recursive folder enumeration with offset pagination.
    const out: string[] = [];
    const queue = [prefix.replace(/^\/+/, "").replace(/\/+$/, "")];
    while (queue.length) {
      const dir = queue.shift() as string;
      let offset = 0;
      for (;;) {
        const { data, error } = await supabaseAdmin.storage
          .from(env.supabaseBucket)
          .list(dir, { limit: 100, offset });
        if (error) throw serverError(`could not list ${dir || "/"}: ${error.message}`);
        if (!data?.length) break;
        for (const entry of data as Array<{ name: string; id: string | null }>) {
          const full = dir ? `${dir}/${entry.name}` : entry.name;
          if (entry.id === null) queue.push(full);
          else out.push(full);
        }
        if (data.length < 100) break;
        offset += 100;
      }
    }
    return out;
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
