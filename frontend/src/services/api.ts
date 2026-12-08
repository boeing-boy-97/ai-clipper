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

const BASE = (_API_BASE?.trim() || "/api/v1").replace(/\/+$/, "");

export class ApiError extends Error {
  status: number;
  code: string;
  isAuthError: boolean;
  isServiceUnavailable: boolean;
  isNetworkError: boolean;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.isAuthError = status === 401;
    this.isServiceUnavailable = status === 503 || status === 502 || status === 504;
    this.isNetworkError = status === 0;
  }
}

export type ServiceStatus = { unavailable: boolean; message: string | null };
const serviceListeners = new Set<(status: ServiceStatus) => void>();
let lastServiceStatus: ServiceStatus = { unavailable: false, message: null };

function updateServiceStatus(next: ServiceStatus) {
  if (
    lastServiceStatus.unavailable === next.unavailable &&
    lastServiceStatus.message === next.message
  ) {
    return;
  }
  lastServiceStatus = next;
  for (const listener of serviceListeners) listener(next);
}

/** Subscribes UI banners to backend 503/outage state without logging the user out. */
export function subscribeServiceStatus(listener: (status: ServiceStatus) => void): () => void {
  serviceListeners.add(listener);
  listener(lastServiceStatus);
  return () => serviceListeners.delete(listener);
}

export function clearServiceStatus() {
  updateServiceStatus({ unavailable: false, message: null });
}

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
 * NEVER fires for HTTP 503/502/504/500/403/429 or transient network errors.
 */
let onUnauthorized: () => void = () => {};
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}

// Guards against multiple concurrent 401s each triggering a sign-out/redirect or
// stampeding Firebase with parallel forced token refreshes.
let unauthorizedFired = false;
let inflightRefresh: Promise<string | null> | null = null;

async function refreshTokenOnce(): Promise<string | null> {
  if (!inflightRefresh) {
    inflightRefresh = Promise.resolve()
      .then(() => tokenRefresher())
      .catch(() => null)
      .finally(() => {
        inflightRefresh = null;
      });
  }
  return inflightRefresh;
}

/** Resets the session-expiry guard after a fresh sign-in or token rotation. */
export function resetSessionGuard() {
  unauthorizedFired = false;
}

type Envelope<T> = { success: boolean; data: T; message?: string; error?: { code: string; message: string } };

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = await tokenProvider();
  let res: Response;
  try {
    res = await sendRequest(path, init, token);
  } catch {
    throw new ApiError(
      "Could not reach the backend API. Your session is still active — please try again.",
      0,
      "network_error",
    );
  }

  // Only recover/sign-out on genuine HTTP 401 when an auth token was presented.
  // Backend 503/502/504/500 errors keep the user signed in and never redirect to /login.
  if (res.status === 401 && token && !unauthorizedFired) {
    const fresh = await refreshTokenOnce();
    if (fresh) {
      try {
        res = await sendRequest(path, init, fresh);
      } catch {
        throw new ApiError(
          "Could not reach the backend API after refreshing your session — please try again.",
          0,
          "network_error",
        );
      }
    }
    if (res.status === 401 && !unauthorizedFired) {
      unauthorizedFired = true;
      onUnauthorized();
    }
  }

  const body = (await res.json().catch(() => ({}))) as Envelope<T> & {
    error?: { code?: string; message?: string };
  };

  if (res.status === 503 || res.status === 502 || res.status === 504) {
    const msg =
      body.error?.message ??
      "The backend service is temporarily unavailable. Your session is still active — please retry in a moment.";
    updateServiceStatus({ unavailable: true, message: msg });
    throw new ApiError(msg, res.status, body.error?.code ?? "service_unavailable");
  }

  if (!res.ok || body.success === false) {
    throw new ApiError(
      body.error?.message ?? `Request failed (${res.status})`,
      res.status,
      body.error?.code ?? "request_failed",
    );
  }

  // A successful response means both the session and backend are healthy.
  unauthorizedFired = false;
  clearServiceStatus();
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

  listJobs: (params?: { project_id?: string; status?: string; limit?: number }) => {
    const qs = new URLSearchParams();
    if (params?.project_id) qs.set("project_id", params.project_id);
    if (params?.status) qs.set("status", params.status);
    if (params?.limit) qs.set("limit", String(params.limit));
    return request<Job[]>(`/jobs${qs.toString() ? `?${qs}` : ""}`);
  },

  getJob: (id: string) => request<Job>(`/jobs/${id}`),

  cancelJob: (id: string) => request<Job>(`/jobs/${id}/cancel`, { method: "POST" }),

  retryJob: (id: string) => request<Job>(`/jobs/${id}/retry`, { method: "POST" }),

  listAllClips: (params?: { project_id?: string; status?: string; limit?: number }) => {
    const qs = new URLSearchParams();
    if (params?.project_id) qs.set("project_id", params.project_id);
    if (params?.status) qs.set("status", params.status);
    if (params?.limit) qs.set("limit", String(params.limit));
    return request<Clip[]>(`/clips${qs.toString() ? `?${qs}` : ""}`);
  },

  listClips: (projectId: string) => request<Clip[]>(`/projects/${projectId}/clips`),

  getTranscript: (projectId: string) =>
    request<{ language: string; full_text: string; segments: { idx: number; start_seconds: number; end_seconds: number; text: string }[] }>(
      `/projects/${projectId}/transcript`,
    ),

  getClip: (clipId: string) => request<Clip>(`/clips/${clipId}`),

  updateClip: (clipId: string, patch: Record<string, unknown>) =>
    request<Clip>(`/clips/${clipId}`, { method: "PATCH", body: JSON.stringify(patch) }),

  renderClip: (clipId: string, overrides: Record<string, unknown>) =>
    request<{ job_id: string; status: string }>(`/clips/${clipId}/render`, { method: "POST", body: JSON.stringify(overrides) }),

  downloadClip: (clipId: string) =>
    request<{ url: string; filename: string }>(`/clips/${clipId}/download`),

  exportProjectClips: (projectId: string) =>
    request<{
      project_id: string;
      project_name: string;
      total_ready: number;
      items: Array<{
        clip_id: string;
        title: string;
        duration_seconds: number;
        aspect_ratio: string;
        score: number | null;
        filename: string;
        download_url: string | null;
      }>;
    }>(`/projects/${projectId}/clips/export`),

  downloadCaptions: async (clipId: string, format: "srt" | "vtt" | "txt" | "json", title = "clip") => {
    const authMod = await import("./auth");
    const tok = await authMod.refreshIdToken();
    const res = await fetch(`${BASE}/clips/${clipId}/captions?format=${format}`, {
      headers: tok ? { Authorization: `Bearer ${tok}` } : {},
    });
    if (!res.ok) throw new Error(`Caption export failed (HTTP ${res.status})`);
    const text = await res.text();
    const blob = new Blob([text], { type: res.headers.get("content-type") ?? "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const safe = title.replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 60) || "clip";
    a.href = url;
    a.download = `${safe}.${format}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  },

  autoTrimSilences: (clipId: string, opts?: { min_gap_seconds?: number; pad_seconds?: number; apply?: boolean }) =>
    request<{
      edit_segments: Array<{ start: number; end: number }>;
      original_duration: number;
      trimmed_duration: number;
      seconds_saved: number;
      pauses_removed: number;
      basis: "words" | "segments" | "none";
    }>(`/clips/${clipId}/auto-trim-silences`, { method: "POST", body: JSON.stringify(opts ?? {}) }),

  generateStudioTitles: (body: {
    project_id?: string;
    clip_id?: string;
    refinement_prompt?: string;
    previous_titles?: string[];
  }) =>
    request<{
      source: "ai" | "deterministic_fallback";
      model: string | null;
      note?: string;
      options: Array<{
        title: string;
        thumbnail_text: string;
        angle: string;
        score: number;
        char_count: number;
        mobile_safe: boolean;
      }>;
    }>("/studio/titles", { method: "POST", body: JSON.stringify(body) }),

  generateStudioChapters: (projectId: string, maxChapters = 10) =>
    request<{
      source: "ai" | "deterministic_fallback";
      model: string | null;
      chapters: Array<{ timestamp: string; start_seconds: number; title: string }>;
      formatted: string;
    }>("/studio/chapters", {
      method: "POST",
      body: JSON.stringify({ project_id: projectId, max_chapters: maxChapters }),
    }),

  generateStudioDescription: (projectId: string, language?: string) =>
    request<{
      source: "ai" | "deterministic_fallback";
      model: string | null;
      description: string;
      summary: string;
      takeaways: string[];
      hashtags: string[];
      chapters: Array<{ timestamp: string; start_seconds: number; title: string }>;
    }>("/studio/description", {
      method: "POST",
      body: JSON.stringify({ project_id: projectId, language }),
    }),

  translateClipCaptions: (clipId: string, targetLanguage: string, format: "srt" | "vtt" | "txt" | "json" = "srt") =>
    request<{
      source: "ai" | "deterministic_fallback";
      model: string | null;
      target_language: string;
      note?: string;
      format: string;
      extension: string;
      content_type: string;
      body: string;
    }>("/studio/translate-captions", {
      method: "POST",
      body: JSON.stringify({ clip_id: clipId, target_language: targetLanguage, format }),
    }),

  generateStudioScript: (body: {
    topic: string;
    audience?: string;
    tone?: "energetic" | "educational" | "story" | "contrarian" | "minimal";
    duration_seconds?: number;
    cta?: string;
  }) =>
    request<{
      source: "ai" | "deterministic_fallback";
      model: string | null;
      title: string;
      hook_line: string;
      duration_seconds: number;
      beats: Array<{
        section: string;
        start_seconds: number;
        end_seconds: number;
        spoken_line: string;
        visual_note: string;
        on_screen_text: string;
      }>;
      full_voiceover: string;
    }>("/studio/script", { method: "POST", body: JSON.stringify(body) }),

  /** Anonymous zero-cost public endpoints under `/api/v1/tools/*` (no auth token required). */
  publicTools: {
    checkYoutube: async (url: string) => {
      const res = await fetch(`${BASE}/tools/youtube-check`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json?.error?.message ?? `Validation failed (HTTP ${res.status})`);
      }
      return json.data as {
        video_id: string;
        title: string;
        channel: string;
        thumbnail: string;
        duration_seconds: number | null;
        download_supported: boolean;
        thumbnails: { maxres: string; sd: string; hq: string; mq: string };
      };
    },
    youtubeMetadata: async (topic: string, brief?: string) => {
      const res = await fetch(`${BASE}/tools/youtube-metadata`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ topic, brief }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) throw new Error(json?.error?.message ?? `Failed (HTTP ${res.status})`);
      return json.data as {
        source: "ai" | "deterministic_fallback";
        model: string | null;
        note?: string;
        options: Array<{ title: string; thumbnail_text: string; angle: string; score: number; char_count: number; mobile_safe: boolean }>;
        hashtags: string[];
      };
    },
    shortScript: async (body: {
      product_or_topic: string;
      audience?: string;
      tone?: "energetic" | "educational" | "story" | "contrarian" | "minimal";
      duration_seconds?: number;
      cta?: string;
    }) => {
      const res = await fetch(`${BASE}/tools/short-script`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = await res.json();
      if (!res.ok || !json.success) throw new Error(json?.error?.message ?? `Failed (HTTP ${res.status})`);
      return json.data as {
        source: "ai" | "deterministic_fallback";
        title: string;
        hook_line: string;
        duration_seconds: number;
        beats: Array<{ section: string; start_seconds: number; end_seconds: number; spoken_line: string; visual_note: string; on_screen_text: string }>;
        full_voiceover: string;
      };
    },
  },

  scheduleWeek: (body: {
    clip_ids: string[];
    social_account_ids: string[];
    start_date?: string;
    preferred_hour_utc: number;
    days_interval: number;
    privacy: "private" | "unlisted" | "public";
  }) =>
    request<{
      slots: Array<{ clip_id: string; scheduled_at: string }>;
      count: number;
    }>("/publishing/schedule-week", { method: "POST", body: JSON.stringify(body) }),

  deleteClip: (clipId: string) => request<unknown>(`/clips/${clipId}`, { method: "DELETE" }),

  usage: () =>
    request<{ plan_tier: string; clips_used: number; clips_quota: number; minutes_used: number; minutes_quota: number }>("/usage"),
};
