import type { Clip, ClipSettings, Job, Project, Source } from "../types";

/**
 * Live API client talking to the Express backend with the Firebase ID token.
 * Demo simulation is disabled so every operation uses the real backend, database, and worker.
 */
export const DEMO = false;

const _API_BASE = import.meta.env.VITE_API_BASE_URL as string | undefined;

/**
 * True when a production build has no absolute backend URL configured. Without
 * `VITE_API_BASE_URL` the client falls back to a relative `/api/v1`, which cannot reach a
 * backend hosted on a different origin (e.g. Render) once deployed — so every request would
 * fail silently. The ConfigError screen names the missing variable instead of showing a blank,
 * broken app. In development a Vite proxy forwards `/api` to the local backend, so the guard
 * is production-only to avoid blocking the dev workflow.
 */
export const MISSING_CONFIG =
  import.meta.env.PROD && (_API_BASE === undefined || _API_BASE.trim() === "");

const BASE = _API_BASE ?? "/api/v1";

let tokenProvider: () => Promise<string | null> = async () => null;
export function setTokenProvider(fn: () => Promise<string | null>) {
  tokenProvider = fn;
}

/**
 * Force-refreshes the session ID token. Used to recover from a stale/expired token:
 * when a request is rejected with 401 we refresh and retry once before declaring the
 * session dead. Registered by the auth service.
 */
let tokenRefresher: () => Promise<string | null> = async () => null;
export function setTokenRefresher(fn: () => Promise<string | null>) {
  tokenRefresher = fn;
}

/**
 * Fired when a request was authenticated (a token was sent) but the server rejected it
 * with 401 even after a forced refresh — i.e. the session is genuinely invalid/expired.
 * The app registers this to sign out and return to the login screen, so the raw 401 is
 * never surfaced as "Something went wrong" on every page.
 */
let onUnauthorized: () => void = () => {};
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}

// Guards against multiple concurrent 401s each triggering a sign-out/redirect.
let unauthorizedFired = false;

/** Resets the session-expiry guard after a fresh sign-in, so a later genuine expiry fires again. */
export function resetSessionGuard() {
  unauthorizedFired = false;
}

type Envelope<T> = { success: boolean; data: T; message?: string; error?: { code: string; message: string } };

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = await tokenProvider();
  let res = await sendRequest(path, init, token);

  // A 401 on a request that carried a token means the session token is stale or the
  // session is gone. Recover gracefully: force-refresh the token and retry once. Only
  // if the server still refuses do we treat the session as dead — fire the unauthorized
  // handler (sign out + redirect) instead of surfacing "Invalid or expired session" as a
  // raw error on every page.
  if (res.status === 401 && token && !unauthorizedFired) {
    const fresh = await tokenRefresher();
    if (fresh) {
      res = await sendRequest(path, init, fresh);
    }
    if (res.status === 401) {
      unauthorizedFired = true;
      onUnauthorized();
    }
  }

  const body = (await res.json().catch(() => ({}))) as Envelope<T> & { error?: { message: string } };
  if (!res.ok || body.success === false) {
    throw new Error(body.error?.message ?? `Request failed (${res.status})`);
  }
  // A successful response means the session is healthy again — reset the guard so a
  // later, genuine expiry can fire the handler again.
  unauthorizedFired = false;
  return body.data;
}

/** Sends a single request with the given token (shared by the initial call and the 401 retry). */
async function sendRequest(path: string, init: RequestInit, token: string | null): Promise<Response> {
  return fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init.headers ?? {}),
    },
  });
}

/** Generic authenticated call used by the integration/publishing/analytics services. */
export async function apiCall<T>(path: string, init: RequestInit = {}): Promise<T> {
  return request<T>(path, init);
}

/** Uploads a file directly to a signed storage PUT URL with progress callbacks. */
export function uploadToSignedUrl(
  url: string,
  file: File,
  headers: Record<string, string>,
  onProgress?: (fraction: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url, true);
    xhr.setRequestHeader("Content-Type", file.type || "video/mp4");
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() !== "content-type") {
        xhr.setRequestHeader(k, v);
      }
    }
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0) {
        onProgress?.(Math.min(1, ev.loaded / ev.total));
      }
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else reject(new Error(`Storage upload failed (${xhr.status})`));
    };
    xhr.onerror = () => reject(new Error("Network error while uploading video to storage"));
    xhr.send(file);
  });
}

// ─────────────────────────── public API ───────────────────────────
export const api = {
  validateYoutube: (url: string) =>
    request<{
      video_id: string;
      title: string;
      channel: string;
      thumbnail: string;
      duration_seconds: number | null;
      embed_url: string;
      download_supported?: boolean;
    }>(
      "/youtube/validate", { method: "POST", body: JSON.stringify({ url }) },
    ),

  listProjects: () => request<Project[]>("/projects"),

  createProject: (input: { name: string; youtube_url?: string | null; settings?: Partial<ClipSettings> }) =>
    request<Project>("/projects", { method: "POST", body: JSON.stringify(input) }),

  getProject: (id: string) =>
    request<{ project: Project; sources: Source[]; jobs: Job[]; clips: Clip[] }>(`/projects/${id}`),

  deleteProject: (id: string) => request<unknown>(`/projects/${id}`, { method: "DELETE" }),

  /** The one-click automated path: YouTube URL → import → transcript → clips. */
  startFromYoutube: (projectId: string, url: string, settings: Partial<ClipSettings>, autoStart = true) =>
    request<{ source: Source; job_id: string | null; metadata: { title: string } }>("/sources/youtube", {
      method: "POST",
      body: JSON.stringify({ project_id: projectId, url, rights_confirmed: true, settings, auto_start: autoStart }),
    }),

  /** Google Drive URL → drive.readonly import → transcript → clips. */
  startFromDrive: (projectId: string, url: string, settings: Partial<ClipSettings>, autoStart = true) =>
    request<{ source: Source; job_id: string | null; metadata: { title: string } }>("/sources/drive", {
      method: "POST",
      body: JSON.stringify({ project_id: projectId, url, rights_confirmed: true, settings, auto_start: autoStart }),
    }),

  uploadUrl: (input: { project_id: string; filename: string; content_type: string; size_bytes: number }) =>
    request<{ source_id: string; url: string; method: string; headers: Record<string, string>; token?: string }>(
      "/sources/upload-url", { method: "POST", body: JSON.stringify(input) },
    ),

  completeUpload: (project_id: string, source_id: string) =>
    request<Source>("/sources/complete-upload", { method: "POST", body: JSON.stringify({ project_id, source_id }) }),

  startProcessing: (projectId: string, sourceId: string, settings: Partial<ClipSettings>) =>
    request<{ job_id: string; status: string; message: string }>(`/projects/${projectId}/process`, {
      method: "POST",
      body: JSON.stringify({ source_id: sourceId, settings, idempotency_key: `${projectId}:${sourceId}` }),
    }),

  getJob: (id: string) => request<Job>(`/jobs/${id}`),

  listClips: (projectId: string) => request<Clip[]>(`/projects/${projectId}/clips`),

  getTranscript: (projectId: string) =>
    request<{ language: string; full_text: string; segments: { idx: number; start_seconds: number; end_seconds: number; text: string }[] }>(
      `/projects/${projectId}/transcript`,
    ),

  getClip: (clipId: string) => request<Clip>(`/clips/${clipId}`),

  updateClip: (clipId: string, patch: Partial<Clip>) =>
    request<Clip>(`/clips/${clipId}`, { method: "PATCH", body: JSON.stringify(patch) }),

  renderClip: (clipId: string, overrides: Record<string, unknown>) =>
    request<{ job_id: string; status: string }>(`/clips/${clipId}/render`, { method: "POST", body: JSON.stringify(overrides) }),

  downloadClip: (clipId: string) =>
    request<{ url: string; filename: string }>(`/clips/${clipId}/download`),

  deleteClip: (clipId: string) => request<unknown>(`/clips/${clipId}`, { method: "DELETE" }),

  usage: () =>
    request<{ plan_tier: string; clips_used: number; clips_quota: number; minutes_used: number; minutes_quota: number }>("/usage"),
};
