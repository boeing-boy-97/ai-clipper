import type { Clip, ClipSettings, Job, Project, Source } from "../types";

/**
 * One API client for both modes:
 *  - "live":  talks to the Express backend with the Supabase access token
 *  - "demo":  no backend configured → in-memory simulation so the whole flow is clickable
 */
/**
 * Demo mode is an explicit opt-in in a production build.
 *
 * It used to be implied by missing configuration, which meant a production deploy with an unset
 * `VITE_SUPABASE_URL` silently ran the `localStorage` simulation: fabricated clips, fabricated
 * "completed" jobs and fabricated success messages, presented to a real user as if the product had
 * processed their video. For a product whose whole promise is honest publishing, that is the worst
 * possible failure mode, so a misconfigured production build now says so instead.
 *
 * Development behaviour is unchanged (no backend configured ⇒ demo), and `VITE_ALLOW_DEMO=true`
 * keeps the documented public-preview deployment working.
 */
function isValidHttpUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

const rawSupabaseUrl = import.meta.env.VITE_SUPABASE_URL;
const rawSupabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY;

const hasBackendConfig = Boolean(
  isValidHttpUrl(rawSupabaseUrl) &&
    typeof rawSupabaseAnonKey === "string" &&
    rawSupabaseAnonKey.trim().length > 0 &&
    rawSupabaseAnonKey.trim() !== "undefined",
);

export const DEMO =
  !hasBackendConfig &&
  (!import.meta.env.PROD || import.meta.env.VITE_ALLOW_DEMO === "true");

/** True when this is a production build that has no backend configured and no demo opt-in. */
export const MISSING_CONFIG = import.meta.env.PROD && !hasBackendConfig && !DEMO;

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
  if (DEMO) throw new Error("This feature needs the live backend (Supabase + API keys configured).");
  return request<T>(path, init);
}

// ─────────────────────────── demo store ───────────────────────────
const DEMO_KEY = "clipforge-demo";
type DemoState = { projects: Project[]; sources: Source[]; jobs: Job[]; clips: Clip[] };
const load = (): DemoState =>
  JSON.parse(localStorage.getItem(DEMO_KEY) ?? '{"projects":[],"sources":[],"jobs":[],"clips":[]}');
const save = (s: DemoState) => localStorage.setItem(DEMO_KEY, JSON.stringify(s));

const STAGES: [string, number, string][] = [
  ["validating", 4, "Checking the link and permissions"],
  ["importing", 14, "Importing the original video"],
  ["probing", 20, "Inspecting video and audio streams"],
  ["extracting_audio", 26, "Extracting the audio track"],
  ["transcribing", 42, "Transcribing speech"],
  ["analyzing", 64, "AI is finding the best moments"],
  ["scoring", 72, "Scoring and ranking candidates"],
  ["rendering", 86, "Rendering vertical clips with captions"],
  ["uploading", 96, "Uploading finished clips"],
];

const RUNNING = new Set<string>();

/** Advances one demo job by a single pipeline stage; safe to call repeatedly. */
function demoAdvance(jobId: string) {
  if (RUNNING.has(jobId)) return;
  const s = load();
  const job = s.jobs.find((j) => j.id === jobId);
  if (!job || job.status === "completed" || job.status === "failed" || job.status === "cancelled") return;

  RUNNING.add(jobId);
  const current = job.stage === "queued" ? -1 : STAGES.findIndex(([name]) => name === job.stage);
  const next = current + 1;

  if (next >= STAGES.length) {
    job.status = "completed"; job.stage = "completed"; job.progress = 100;
    job.message = "Your clips are ready";
    s.clips.filter((c) => c.project_id === job.project_id).forEach((c) => (c.status = "completed"));
    const project = s.projects.find((p) => p.id === job.project_id);
    if (project) project.status = "completed";
    save(s); RUNNING.delete(jobId);
    return;
  }

  const [stage, progress, message] = STAGES[next];
  job.stage = stage; job.progress = progress; job.message = message; job.status = "processing";

  if (stage === "rendering") {
    const project = s.projects.find((p) => p.id === job.project_id);
    const count = Math.min(6, project?.settings.clip_count ?? 3);
    const existing = s.clips.filter((c) => c.project_id === job.project_id).length;
    const titles = [
      "The mistake almost everyone makes",
      "How to actually learn faster",
      "A niche skill quietly printing money",
      "Why your first draft is always wrong",
      "The 20-minute rule that changed my week",
      "Nobody talks about this part",
    ];
    for (let i = existing; i < count; i++) {
      s.clips.push({
        id: `demo-clip-${Date.now()}-${i}`,
        project_id: job.project_id,
        title: titles[i % titles.length],
        caption_text: "Here is the part most people skip, and it costs them months of progress…",
        start_seconds: 12.5 + i * 47, end_seconds: 12.5 + i * 47 + 42, duration_seconds: 42,
        aspect_ratio: project?.settings.aspect_ratio ?? "9:16",
        caption_style: project?.settings.caption_style ?? "bold_keyword",
        status: "rendering", score: Number((9.1 - i * 0.4).toFixed(1)),
        preview_url: null, thumbnail_url: null, version: 1,
      });
    }
  }

  save(s); RUNNING.delete(jobId);
  setTimeout(() => demoAdvance(jobId), 1200);
}

setInterval(() => {
  load().jobs.forEach((j) => {
    if (["queued", "processing"].includes(j.status)) demoAdvance(j.id);
  });
}, 3000);

const demo = {
  async listProjects() { return load().projects; },
  async createProject(input: { name: string; youtube_url?: string | null; settings?: Partial<ClipSettings> }) {
    const s = load();
    const id = `demo-${Date.now()}`;
    const vid = (input.youtube_url ?? "").match(/(?:v=|shorts\/|youtu\.be\/|embed\/)([A-Za-z0-9_-]{11})/)?.[1];
    const project: Project = {
      id, name: input.name, status: "draft",
      youtube_url: input.youtube_url ?? null, youtube_video_id: vid ?? null,
      youtube_title: vid ? "Imported YouTube video" : null,
      youtube_channel: vid ? "Your channel" : null,
      youtube_thumbnail: vid ? `https://i.ytimg.com/vi/${vid}/hqdefault.jpg` : null,
      youtube_duration: 3_600, settings: { ...DEFAULTS_SAFE, ...(input.settings ?? {}) },
      created_at: new Date().toISOString(),
    };
    s.projects.unshift(project); save(s); return project;
  },
  async startYoutube(projectId: string, settings: Partial<ClipSettings>) {
    const s = load();
    const project = s.projects.find((p) => p.id === projectId)!;
    const source: Source = {
      id: `src-${Date.now()}`, project_id: projectId, provider: "youtube",
      import_status: "importing", authorization_status: "verified", duration_seconds: 3600,
    };
    s.sources.push(source);
    const job: Job = {
      id: `job-${Date.now()}`, project_id: projectId, status: "queued", stage: "queued",
      progress: 0, message: "Waiting for a worker",
    };
    s.jobs.push(job);
    project.status = "processing";
    project.settings = { ...project.settings, ...settings };
    save(s);
    return { source, job_id: job.id, metadata: { title: project.youtube_title } };
  },
  async getJob(jobId: string) {
    const job = load().jobs.find((j) => j.id === jobId);
    if (!job) throw new Error("Job not found");
    const clips = load().clips.filter((c) => c.project_id === job.project_id);
    return { ...job, completed_clips: clips.length, clips };
  },
  async listClips(projectId: string) { return load().clips.filter((c) => c.project_id === projectId); },
  async updateClip(clipId: string, patch: Partial<Clip>) {
    const s = load(); const c = s.clips.find((x) => x.id === clipId);
    if (!c) throw new Error("Clip not found");
    Object.assign(c, patch); save(s); return c;
  },
  async deleteClip(clipId: string) {
    const s = load(); s.clips = s.clips.filter((c) => c.id !== clipId); save(s);
  },
  async downloadClip(clipId: string) {
    return { url: `data:text/plain;charset=utf-8,${encodeURIComponent("Demo mode: connect the backend and R2 to download the real MP4.")}`, filename: `${clipId}.mp4` };
  },
  async getProject(projectId: string) {
    const s = load();
    return {
      project: s.projects.find((p) => p.id === projectId),
      sources: s.sources.filter((x) => x.project_id === projectId),
      jobs: s.jobs.filter((j) => j.project_id === projectId).reverse(),
      clips: s.clips.filter((c) => c.project_id === projectId),
    };
  },
  async deleteProject(projectId: string) {
    const s = load();
    s.projects = s.projects.filter((p) => p.id !== projectId);
    s.clips = s.clips.filter((c) => c.project_id !== projectId);
    save(s);
  },
};

import { DEFAULTS as DEFAULTS_SAFE } from "../types";

// ─────────────────────────── public API ───────────────────────────
export const api = {
  validateYoutube: (url: string) =>
    request<{ video_id: string; title: string; channel: string; thumbnail: string; duration_seconds: number | null; embed_url: string }>(
      "/youtube/validate", { method: "POST", body: JSON.stringify({ url }) },
    ),

  listProjects: () => (DEMO ? demo.listProjects() : request<Project[]>("/projects")),

  createProject: (input: { name: string; youtube_url?: string | null; settings?: Partial<ClipSettings> }) =>
    DEMO ? demo.createProject(input) : request<Project>("/projects", { method: "POST", body: JSON.stringify(input) }),

  getProject: (id: string) =>
    DEMO ? demo.getProject(id) : request<{ project: Project; sources: Source[]; jobs: Job[]; clips: Clip[] }>(`/projects/${id}`),

  deleteProject: (id: string) => (DEMO ? demo.deleteProject(id) : request<unknown>(`/projects/${id}`, { method: "DELETE" })),

  /** The one-click automated path: YouTube URL → import → transcript → clips. */
  startFromYoutube: (projectId: string, url: string, settings: Partial<ClipSettings>) =>
    DEMO
      ? demo.startYoutube(projectId, settings)
      : request<{ source: Source; job_id: string; metadata: { title: string } }>("/sources/youtube", {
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

  getJob: (id: string) => (DEMO ? demo.getJob(id) : request<Job>(`/jobs/${id}`)),

  listClips: (projectId: string) => (DEMO ? demo.listClips(projectId) : request<Clip[]>(`/projects/${projectId}/clips`)),

  getTranscript: (projectId: string) =>
    request<{ language: string; full_text: string; segments: { idx: number; start_seconds: number; end_seconds: number; text: string }[] }>(
      `/projects/${projectId}/transcript`,
    ),

  getClip: (clipId: string) =>
    DEMO
      ? (() => {
          const found = load().clips.find((c) => c.id === clipId);
          if (!found) throw new Error("Clip not found in this demo workspace");
          return Promise.resolve(found);
        })()
      : request<Clip>(`/clips/${clipId}`),
  updateClip: (clipId: string, patch: Partial<Clip>) =>
    DEMO ? demo.updateClip(clipId, patch) : request<Clip>(`/clips/${clipId}`, { method: "PATCH", body: JSON.stringify(patch) }),

  renderClip: (clipId: string, overrides: Record<string, unknown>) =>
    request<{ job_id: string }>(`/clips/${clipId}/render`, { method: "POST", body: JSON.stringify(overrides) }),

  downloadClip: (clipId: string) =>
    DEMO ? demo.downloadClip(clipId) : request<{ url: string; filename: string }>(`/clips/${clipId}/download`),

  deleteClip: (clipId: string) => (DEMO ? demo.deleteClip(clipId) : request<unknown>(`/clips/${clipId}`, { method: "DELETE" })),

  usage: () =>
    request<{ plan_tier: string; clips_used: number; clips_quota: number; minutes_used: number; minutes_quota: number }>("/usage"),
};
