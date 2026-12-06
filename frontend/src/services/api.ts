import type { Clip, ClipSettings, Job, Project, Source } from "../types";

/**
 * Live API client talking to the Express backend with the Firebase ID token.
 * Demo simulation is disabled so every operation uses the real backend, database, and worker.
 */
export const DEMO = false;
export const MISSING_CONFIG = false;

const BASE = import.meta.env.VITE_API_BASE_URL ?? "/api/v1";

let tokenProvider: () => Promise<string | null> = async () => null;
export function setTokenProvider(fn: () => Promise<string | null>) {
  tokenProvider = fn;
}

type Envelope<T> = { success: boolean; data: T; message?: string; error?: { code: string; message: string } };

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = await tokenProvider();
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init.headers ?? {}),
    },
  });
  const body = (await res.json().catch(() => ({}))) as Envelope<T> & { error?: { message: string } };
  if (!res.ok || body.success === false) {
    throw new Error(body.error?.message ?? `Request failed (${res.status})`);
  }
  return body.data;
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
    request<{ video_id: string; title: string; channel: string; thumbnail: string; duration_seconds: number | null; embed_url: string }>(
      "/youtube/validate", { method: "POST", body: JSON.stringify({ url }) },
    ),

  listProjects: () => request<Project[]>("/projects"),

  createProject: (input: { name: string; youtube_url?: string | null; settings?: Partial<ClipSettings> }) =>
    request<Project>("/projects", { method: "POST", body: JSON.stringify(input) }),

  getProject: (id: string) =>
    request<{ project: Project; sources: Source[]; jobs: Job[]; clips: Clip[] }>(`/projects/${id}`),

  deleteProject: (id: string) => request<unknown>(`/projects/${id}`, { method: "DELETE" }),

  /** The one-click automated path: YouTube URL → import → transcript → clips. */
  startFromYoutube: (projectId: string, url: string, settings: Partial<ClipSettings>) =>
    request<{ source: Source; job_id: string; metadata: { title: string } }>("/sources/youtube", {
      method: "POST",
      body: JSON.stringify({ project_id: projectId, url, rights_confirmed: true, settings, auto_start: true }),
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
