import { badRequest, forbidden } from "../utils/errors.js";
import { getAccessToken } from "./oauthService.js";
import { supabaseAdmin } from "../config/supabase.js";

const DRIVE_FILE_ID_RE = /^[a-zA-Z0-9_-]{8,}$/;

/** Parse a Google Drive file link into a bare file id, or null if it's not one. */
export function extractDriveFileId(input: string): string | null {
  const raw = (input || "").trim();
  if (!raw) return null;
  if (DRIVE_FILE_ID_RE.test(raw)) return raw;
  try {
    const u = new URL(raw.startsWith("http") ? raw : `https://${raw}`);
    const host = u.hostname.replace(/^www\./, "").toLowerCase();
    if (host !== "drive.google.com") return null;
    // /file/d/<id>/view
    const m = u.pathname.match(/\/d\/([a-zA-Z0-9_-]+)/);
    if (m) return m[1];
    // ?id=<id> (open / uc?export=download)
    const id = u.searchParams.get("id");
    if (id && DRIVE_FILE_ID_RE.test(id)) return id;
    return null;
  } catch {
    return null;
  }
}

export type DriveMeta = {
  file_id: string;
  url: string;
  title: string;
  mime_type: string | null;
  size_bytes: number | null;
};

/**
 * Resolve the user's connected Google Drive account (platform='google_drive')
 * and return a usable access token. Throws 403 if the user has not connected
 * Google Drive with the drive.readonly scope.
 */
export async function resolveDriveToken(userId: string): Promise<{ accountId: string; token: string }> {
  const { data: account, error } = await supabaseAdmin
    .from("ac_social_accounts")
    .select("id")
    .eq("user_id", userId)
    .eq("platform", "google_drive")
    .eq("status", "connected")
    .maybeSingle();
  if (error) throw badRequest(error.message);
  if (!account) {
    throw forbidden("Google Drive is not connected. Connect a Google account with drive.readonly access first.");
  }
  const token = await getAccessToken(account.id as string);
  return { accountId: account.id as string, token };
}

/**
 * Fetch metadata for a Drive file using the user's access token.
 * Requires the drive.readonly scope; a 401/403 here means the token is invalid
 * or lacks the scope, and surfaces as a 403 to the caller.
 */
export async function fetchDriveMetadata(url: string, userId: string): Promise<{ meta: DriveMeta; token: string }> {
  const fileId = extractDriveFileId(url);
  if (!fileId) throw badRequest("That does not look like a Google Drive file link");
  const { token } = await resolveDriveToken(userId);

  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,size`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (res.status === 401 || res.status === 403) {
    throw forbidden("Google Drive access token was rejected. Reconnect your Google account.");
  }
  if (res.status === 404) {
    throw badRequest("Google Drive file not found or not accessible with the current connection.");
  }
  if (!res.ok) {
    throw badRequest(`Google Drive metadata request failed (${res.status})`);
  }

  const j = (await res.json()) as {
    id: string;
    name: string;
    mimeType?: string;
    size?: string;
  };
  return {
    token,
    meta: {
      file_id: j.id,
      url: `https://drive.google.com/file/d/${j.id}/view`,
      title: j.name || `Drive file ${j.id}`,
      mime_type: j.mimeType ?? null,
      size_bytes: j.size ? Number(j.size) : null,
    },
  };
}
