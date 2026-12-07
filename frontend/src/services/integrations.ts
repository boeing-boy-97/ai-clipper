import { apiCall } from "./api";

export type Credential = {
  id: string;
  provider: "openai" | "gemini" | "groq" | "anthropic";
  scope: "platform_owner" | "user";
  label: string | null;
  masked_hint: string;
  status: "pending" | "valid" | "invalid" | "disabled";
  enabled: boolean;
  last_verified_at: string | null;
  last_error_code?: string | null;
};

export type ProviderInfo = {
  provider: Credential["provider"];
  label: string;
  use: string;
  doc: string;
  platform_credential: Credential | null;
  user_credential: Credential | null;
};

export type PipelineStatus = {
  role: string;
  byok_allowed: boolean;
  api_public_url: string;
  storage_driver: "supabase" | "r2";
  storage_bucket: string;
  encryption_key_configured: boolean;
  redis_configured: boolean;
  youtube_api_key_configured: boolean;
  youtube_download_enabled: boolean;
  drive_download_enabled: boolean;
  in_process_publisher_enabled: boolean;
  internal_scheduler_enabled: boolean;
  oauth: { youtube: boolean; instagram: boolean; google_drive: boolean };
  oauth_callback_urls?: { youtube: string; google_drive: string; instagram: string };
  connected_accounts: { youtube: number; instagram: number; google_drive: number };
  ai: { groq: boolean; openai: boolean; gemini: boolean; anthropic: boolean };
  worker: {
    seen: boolean;
    online?: boolean;
    status?: "online" | "degraded" | "offline";
    active_workers?: number;
    degraded_workers?: number;
    ffmpeg_available?: boolean | null;
    queue_connected?: boolean | null;
    storage_ready?: boolean | null;
    current_job_id?: string | null;
    last_error?: string | null;
    last_heartbeat_at: string | null;
  };
};

export const integrationsApi = {
  status: () => apiCall<PipelineStatus>("/integrations/status"),
  providers: () =>
    apiCall<{ role: string; byok_allowed: boolean; providers: ProviderInfo[] }>("/integrations/providers"),
  addPlatformKey: (provider: string, api_key: string) =>
    apiCall<Credential>("/integrations/credentials", {
      method: "POST",
      body: JSON.stringify({ provider, api_key }),
    }),
  addPersonalKey: (provider: string, api_key: string) =>
    apiCall<Credential>("/integrations/credentials/personal", {
      method: "POST",
      body: JSON.stringify({ provider, api_key }),
    }),
  verify: (id: string) =>
    apiCall<{ ok: boolean; status: number; errorCode?: string; message?: string }>(
      `/integrations/credentials/${id}/verify`, { method: "POST" },
    ),
  disable: (id: string) => apiCall<unknown>(`/integrations/credentials/${id}/disable`, { method: "POST" }),
  remove: (id: string) => apiCall<unknown>(`/integrations/credentials/${id}`, { method: "DELETE" }),
};

export type SocialAccount = {
  id: string;
  platform: "youtube" | "instagram" | "tiktok" | "facebook" | "linkedin" | "google_drive";
  external_account_id: string;
  display_name: string | null;
  username: string | null;
  avatar_url: string | null;
  account_type: string | null;
  status: "connected" | "needs_reconnect" | "disconnected" | "error";
  scopes: string[];
  publishing_enabled: boolean;
  last_verified_at: string | null;
  last_error: string | null;
  token_expires_at?: string | null;
  has_refresh_token?: boolean;
};

export const socialApi = {
  list: () => apiCall<SocialAccount[]>("/social/accounts"),
  connectUrl: (platform: "youtube" | "instagram" | "google-drive") =>
    apiCall<{ authorize_url: string }>(`/social/${platform}/connect`),
  verify: (id: string) => apiCall<{ ok: boolean; display_name?: string; error?: string }>(`/social/accounts/${id}/verify`, { method: "POST" }),
  refresh: (id: string) => apiCall<unknown>(`/social/accounts/${id}/refresh`, { method: "POST" }),
  togglePublishing: (id: string, publishing_enabled: boolean) =>
    apiCall<SocialAccount>(`/social/accounts/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ publishing_enabled }),
    }),
  disconnect: (id: string) => apiCall<unknown>(`/social/accounts/${id}`, { method: "DELETE" }),
};

export type PublishingJob = {
  id: string;
  platform: string;
  status: string;
  title: string | null;
  description: string | null;
  caption: string | null;
  hashtags: string[];
  privacy: string;
  scheduled_at: string | null;
  published_at: string | null;
  external_post_url: string | null;
  external_post_id: string | null;
  attempt_count: number;
  max_attempts: number;
  last_error_code: string | null;
  last_error_message: string | null;
  thumbnail_url?: string | null;
  preview_url?: string | null;
  ac_social_accounts?: { display_name: string | null; platform: string };
  ac_clips?: { title: string | null };
};

export type MetadataSuggestion = {
  source: "ai" | "fallback";
  cached?: boolean;
  youtube?: { title: string; description: string; hashtags: string[]; tags: string[] };
  instagram?: { caption: string; hashtags: string[] };
  tiktok?: { caption: string; hashtags: string[] };
};

export const publishingApi = {
  /** Suggested per-platform copy. `source: "fallback"` means no AI key was available. */
  suggestMetadata: (clip_id: string, platforms: ("youtube" | "instagram" | "tiktok")[], regenerate = false) =>
    apiCall<MetadataSuggestion>("/publishing/suggest-metadata", {
      method: "POST", body: JSON.stringify({ clip_id, platforms, regenerate }),
    }),
  list: (params: { status?: string; platform?: string } = {}) => {
    const q = new URLSearchParams(params as Record<string, string>).toString();
    return apiCall<PublishingJob[]>(`/publishing/jobs${q ? `?${q}` : ""}`);
  },
  create: (input: {
    clip_ids: string[];
    social_account_ids: string[];
    when: "now" | "schedule";
    scheduled_at?: string;
    privacy: "private" | "unlisted" | "public";
    metadata?: Record<string, unknown>;
  }) => apiCall<PublishingJob[]>("/publishing/jobs", { method: "POST", body: JSON.stringify(input) }),
  approve: (id: string, scheduledAt?: string) =>
    apiCall<PublishingJob>(`/publishing/jobs/${id}/approve`, {
      method: "POST", body: JSON.stringify(scheduledAt ? { scheduled_at: scheduledAt } : {}),
    }),
  publishNow: (id: string) =>
    apiCall<{ job: PublishingJob; outcome: Record<string, unknown> }>(`/publishing/jobs/${id}/publish-now`, {
      method: "POST",
    }),
  bulkApprove: (ids: string[]) =>
    apiCall<{ approved: number; failed: unknown[] }>("/publishing/jobs/bulk-approve", {
      method: "POST", body: JSON.stringify({ job_ids: ids }),
    }),
  cancel: (id: string) => apiCall<PublishingJob>(`/publishing/jobs/${id}/cancel`, { method: "POST" }),
  retry: (id: string) => apiCall<PublishingJob>(`/publishing/jobs/${id}/retry`, { method: "POST" }),
  schedule: (id: string, iso: string) =>
    apiCall<PublishingJob>(`/publishing/jobs/${id}/schedule`, {
      method: "PATCH", body: JSON.stringify({ scheduled_at: iso }),
    }),
  calendar: (from?: string, to?: string) =>
    apiCall<unknown[]>(`/publishing/calendar?from=${from ?? ""}&to=${to ?? ""}`),
};

/**
 * Metrics are platform-specific: YouTube reports `viewCount`, Instagram reports `plays`
 * and `reach`. The UI normalises them and shows "not provided" where a platform genuinely
 * does not expose a number, rather than rendering a misleading zero.
 */
export type MetricRow = {
  id: string;
  platform: string;
  external_post_id: string;
  fetched_at: string;
  publishing_job_id: string | null;
  metrics: Record<string, number> | null;
};

export type TopPost = MetricRow & {
  engagement: number;
  ac_publishing_jobs?: { title: string | null; external_post_url: string | null } | null;
};

export const analyticsApi = {
  overview: () =>
    apiCall<{
      clips_generated: number; posts_published: number; posts_scheduled: number;
      posts_failed: number; accounts_connected: number; accounts_needing_reconnect: number;
      minutes_processed: number; estimated_cost_usd: number;
    }>("/analytics/overview"),
  /** One row per published post, with whatever the platform actually reports. */
  posts: () => apiCall<MetricRow[]>("/analytics/posts"),
  topPerforming: () => apiCall<TopPost[]>("/analytics/top-performing"),
  /** Pulls fresh numbers from the platforms' official APIs. */
  syncMetrics: () =>
    apiCall<{ checked: number; updated: number; skipped: number; failed: number; errors: { jobId: string; platform: string; message: string }[] }>(
      "/analytics/sync", { method: "POST" },
    ),
  platformComparison: () =>
    apiCall<Record<string, { posts: number; likes: number; comments: number; views: number }>>(
      "/analytics/platform-comparison",
    ),
};

/** Every notification kind the backend can emit (mirrors the DB check constraint). */
export type NotificationKind =
  | "processing_completed" | "processing_failed" | "processing_retrying"
  | "clips_generated" | "approval_required" | "publish_success" | "publish_failed"
  | "schedule_reminder" | "integration_expired" | "quota_warning" | "system" | "info";

export type AppNotification = {
  id: string;
  kind: NotificationKind;
  type: NotificationKind;
  title: string;
  body: string | null;
  severity: "info" | "success" | "warning" | "error";
  read_at: string | null;
  created_at: string;
  link: string | null;
  job_id: string | null;
};

export const notificationsApi = {
  list: () => apiCall<AppNotification[]>("/notifications"),
  markRead: (id: string) => apiCall<unknown>(`/notifications/${id}/read`, { method: "PATCH" }),
  markUnread: (id: string) => apiCall<unknown>(`/notifications/${id}/unread`, { method: "PATCH" }),
  markAllRead: () => apiCall<unknown>("/notifications/read-all", { method: "POST" }),
};

// ─────────────────────────── user settings ───────────────────────────
export type UserSettings = {
  ai_provider: "platform" | "openai" | "gemini" | "groq" | "anthropic";
  transcription_provider: "platform" | "groq" | "openai";
  analysis_provider: "platform" | "gemini" | "openai";
  transcription_model: string | null;
  analysis_model: string | null;
  min_quality_score: number;
  default_clip_count: number;
  default_min_duration: number;
  default_max_duration: number;
  default_aspect_ratio: "9:16" | "1:1" | "16:9";
  default_language: string;
  default_content_type: string;
  caption_style: "clean" | "bold_keyword" | "minimal" | "large_social";
  caption_font: string;
  caption_size: number;
  caption_color: string;
  caption_background: string;
  keyword_highlight_color: string;
  generate_metadata: boolean;
  metadata_language: string;
  default_publishing_mode: "manual_approval" | "schedule_approved" | "auto_publish";
  default_privacy: "private" | "unlisted" | "public";
  notify_on_complete: boolean;
  notify_on_failure: boolean;
  notify_on_approval_required: boolean;
  clip_detection_prompt: string | null;
};

export type EffectiveProvider = {
  provider: string;
  source: "user" | "platform_owner" | "unavailable";
  available: boolean;
};

export type EffectiveSettings = {
  settings: UserSettings;
  byok_allowed: boolean;
  role: string;
  transcription: EffectiveProvider & { model: string | null };
  analysis: EffectiveProvider & { model: string | null };
};

export type Profile = {
  id: string;
  display_name: string | null;
  role: "user" | "admin" | "owner";
  plan_tier: string;
  byok_allowed: boolean;
  clips_quota: number;
  minutes_quota: number;
  suspended_at: string | null;
  created_at: string;
};

export const settingsApi = {
  profile: () => apiCall<Profile>("/settings/profile"),
  updateProfile: (display_name: string) =>
    apiCall<Profile>("/settings/profile", { method: "PATCH", body: JSON.stringify({ display_name }) }),
  get: () => apiCall<UserSettings>("/settings"),
  patch: (patch: Partial<UserSettings>) =>
    apiCall<UserSettings>("/settings", { method: "PATCH", body: JSON.stringify(patch) }),
  effective: () => apiCall<EffectiveSettings>("/settings/effective"),
};

// ─────────────────────────── automations ───────────────────────────
export type AutomationMode = "manual" | "bulk" | "auto";

export type AutomationRun = {
  id: string;
  workflow_id: string;
  project_id: string | null;
  job_id: string | null;
  status: "running" | "completed" | "failed" | "cancelled";
  checkpoint: string | null;
  started_at: string;
  finished_at: string | null;
};

export type AutomationSchedule = {
  intervalMinutes?: number;
  timezone?: string;
  maxPerDay?: number;
  minIntervalMinutes?: number;
};

export type Automation = {
  id: string;
  name: string;
  project_id: string | null;
  enabled: boolean;
  mode: AutomationMode;
  auto_approve: boolean;
  auto_publish: boolean;
  target_account_ids: string[];
  settings: Record<string, unknown>;
  schedule: AutomationSchedule | null;
  next_run_at?: string | null;
  created_at: string;
  updated_at: string;
  last_run?: AutomationRun | null;
  runs?: AutomationRun[];
};

export type AutomationRunDetail = AutomationRun & {
  workflow: { id: string; name: string };
  job: {
    id: string; status: string; stage: string; progress: number; message: string;
    checkpoint: string | null; error_code: string | null; error_message: string | null;
    created_at: string; finished_at: string | null;
  } | null;
};

export const automationApi = {
  list: () => apiCall<Automation[]>("/automation"),
  get: (id: string) => apiCall<Automation>(`/automation/${id}`),
  create: (input: {
    name: string;
    project_id?: string | null;
    source_id?: string | null;
    settings?: Record<string, unknown>;
    target_account_ids?: string[];
    mode?: AutomationMode;
    enabled?: boolean;
    schedule?: AutomationSchedule | null;
  }) => apiCall<Automation>("/automation", { method: "POST", body: JSON.stringify(input) }),
  update: (id: string, patch: Partial<{
    name: string; enabled: boolean; mode: AutomationMode;
    settings: Record<string, unknown>; target_account_ids: string[]; source_id: string;
    schedule: AutomationSchedule | null;
  }>) => apiCall<Automation>(`/automation/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
  remove: (id: string) => apiCall<unknown>(`/automation/${id}`, { method: "DELETE" }),
  run: (id: string) => apiCall<{ run_id: string; job_id: string; status: string }>(
    `/automation/${id}/run`, { method: "POST" },
  ),
  pause: (id: string) => apiCall<Automation>(`/automation/${id}/pause`, { method: "POST" }),
  resume: (id: string) => apiCall<Automation>(`/automation/${id}/resume`, { method: "POST" }),
  cancelRun: (id: string, run_id: string) => apiCall<unknown>(
    `/automation/${id}/cancel`, { method: "POST", body: JSON.stringify({ run_id }) },
  ),
  runDetail: (runId: string) => apiCall<AutomationRunDetail>(`/automation/runs/${runId}`),
};

// ─────────────────────────── owner / admin ───────────────────────────
export type AdminUser = {
  id: string;
  display_name: string | null;
  role: "user" | "admin" | "owner";
  plan_tier: string;
  byok_allowed: boolean;
  clips_quota: number;
  minutes_quota: number;
  created_at: string;
  suspended_at: string | null;
  suspended_reason: string | null;
  projects: number;
  failed_jobs: number;
};

export type AdminJob = {
  id: string;
  user_id: string;
  project_id: string | null;
  kind: string;
  status: string;
  stage: string | null;
  progress: number | null;
  message: string | null;
  attempts: number;
  max_attempts: number;
  error_code: string | null;
  error_message: string | null;
  locked_by: string | null;
  created_at: string;
  heartbeat_at: string | null;
  finished_at: string | null;
};

export type WorkerHeartbeat = {
  worker_id: string;
  status: "online" | "degraded" | "offline";
  raw_status: string;
  processing_status: string;
  current_job_id: string | null;
  queue_channel: string;
  queue_connected: boolean;
  ffmpeg_available: boolean;
  storage_ready: boolean;
  redis_connected: boolean;
  concurrency: number;
  active_jobs: number;
  jobs_completed: number;
  jobs_failed: number;
  youtube_enabled: boolean;
  drive_enabled: boolean;
  last_error: string | null;
  started_at: string | null;
  last_heartbeat_at: string;
  stale_seconds: number;
};

/** Live system state the owner panel shows. Every field is measured, none are guesses. */
export type AdminHealth = {
  database_latency_ms: number;
  queued_jobs: number;
  processing_jobs: number;
  completed_jobs?: number;
  failed_jobs?: number;
  due_publishing: number;
  oldest_queued_seconds?: number | null;
  queue_channel?: string;
  redis_configured?: boolean;
  redis_connected?: boolean;
  last_job_at: string | null;
  last_worker_heartbeat_at?: string | null;
  worker_seen: boolean;
  worker_online?: boolean;
  worker_status?: "online" | "degraded" | "offline";
  active_workers?: number;
  degraded_workers?: number;
  ffmpeg_available?: boolean | null;
  queue_connected?: boolean | null;
  storage_ready?: boolean | null;
  current_job_id?: string | null;
  last_worker_error?: string | null;
  workers?: WorkerHeartbeat[];
};

export type AdminPublishingRow = {
  id: string;
  user_id: string;
  platform: string;
  status: string;
  attempt_count: number;
  last_error_code: string | null;
  last_error_message: string | null;
  scheduled_at: string | null;
  published_at: string | null;
  created_at: string;
};

export type AdminAuditRow = {
  id: string;
  actor_user_id: string | null;
  actor_role: string | null;
  action: string;
  target_type: string | null;
  target_id: string | null;
  metadata: Record<string, unknown> | null;
  ip: string | null;
  created_at: string;
};

export const adminApi = {
  users: (params?: { q?: string; limit?: number; offset?: number }) => {
    const qs = new URLSearchParams();
    if (params?.q) qs.set("q", params.q);
    if (params?.limit) qs.set("limit", String(params.limit));
    if (params?.offset) qs.set("offset", String(params.offset));
    const suffix = qs.toString() ? `?${qs}` : "";
    return apiCall<AdminUser[]>(`/admin/users${suffix}`);
  },
  updateUser: (id: string, patch: {
    role?: AdminUser["role"]; plan_tier?: string; byok_allowed?: boolean;
    clips_quota?: number; minutes_quota?: number;
  }) => apiCall<AdminUser>(`/admin/users/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
  suspend: (id: string, suspended: boolean, reason?: string) =>
    apiCall<AdminUser>(`/admin/users/${id}/suspend`, {
      method: "POST", body: JSON.stringify({ suspended, reason }),
    }),
  jobs: (params?: { status?: string; limit?: number }) => {
    const qs = new URLSearchParams();
    if (params?.status) qs.set("status", params.status);
    if (params?.limit) qs.set("limit", String(params.limit));
    const suffix = qs.toString() ? `?${qs}` : "";
    return apiCall<AdminJob[]>(`/admin/jobs${suffix}`);
  },
  /** One slow or spinning worker shows up here as a stale lease count. */
  staleLeases: (status?: string) => {
    const qs = new URLSearchParams();
    if (status) qs.set("status", status);
    const suffix = qs.toString() ? `?${qs}` : "";
    return apiCall<AdminJob[]>(`/admin/jobs${suffix}`);
  },
  requeueJob: (id: string) => apiCall<unknown>(`/admin/jobs/${id}/requeue`, { method: "POST" }),
  publishing: () => apiCall<AdminPublishingRow[]>("/admin/publishing"),
  health: () => apiCall<AdminHealth>("/admin/health"),
  runPublishingTick: () =>
    apiCall<{ recovered: number; released: number; claimed: number; results: unknown[] }>("/admin/ticks/publishing", {
      method: "POST",
    }),
  runAutomationTick: () =>
    apiCall<{ due: number; started: string[]; skipped: Array<{ id: string; reason: string }> }>("/admin/ticks/automation", {
      method: "POST",
    }),
  auditLogs: (limit = 50, action?: string) =>
    apiCall<AdminAuditRow[]>(`/admin/audit-logs?limit=${limit}${action ? `&action=${encodeURIComponent(action)}` : ""}`),
};

// ─────────────────────────── developer API keys & webhooks ───────────────────────────
export type DeveloperApiKey = {
  id: string;
  name: string;
  key_prefix: string;
  scopes: ("read" | "write")[];
  last_used_at: string | null;
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
  api_key?: string; // returned ONCE at creation time
};

export type WebhookEventName =
  | "job.completed"
  | "job.failed"
  | "clip.rendered"
  | "publish.completed"
  | "publish.failed";

export type DeveloperWebhook = {
  id: string;
  name: string;
  url: string;
  events: WebhookEventName[];
  secret_prefix: string;
  enabled: boolean;
  last_status_code: number | null;
  last_delivered_at: string | null;
  last_error: string | null;
  failure_count: number;
  created_at: string;
  updated_at: string;
  signing_secret?: string; // returned ONCE at creation time
};

export const developerApi = {
  listApiKeys: () => apiCall<DeveloperApiKey[]>("/developer/api-keys"),
  createApiKey: (input: { name: string; scopes: ("read" | "write")[]; expires_in_days?: number | null }) =>
    apiCall<DeveloperApiKey>("/developer/api-keys", { method: "POST", body: JSON.stringify(input) }),
  revokeApiKey: (id: string) =>
    apiCall<DeveloperApiKey>(`/developer/api-keys/${id}`, { method: "DELETE" }),
  listWebhooks: () => apiCall<DeveloperWebhook[]>("/developer/webhooks"),
  createWebhook: (input: { name: string; url: string; events: WebhookEventName[] }) =>
    apiCall<DeveloperWebhook>("/developer/webhooks", { method: "POST", body: JSON.stringify(input) }),
  updateWebhook: (id: string, patch: Partial<{ name: string; url: string; events: WebhookEventName[]; enabled: boolean }>) =>
    apiCall<DeveloperWebhook>(`/developer/webhooks/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
  deleteWebhook: (id: string) =>
    apiCall<unknown>(`/developer/webhooks/${id}`, { method: "DELETE" }),
  testWebhook: (id: string) =>
    apiCall<{ delivery_id: string; ok: boolean; status_code: number | null; duration_ms: number; error: string | null }>(
      `/developer/webhooks/${id}/test`,
      { method: "POST" },
    ),
};
