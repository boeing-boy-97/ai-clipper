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

export const integrationsApi = {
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
  platform: "youtube" | "instagram" | "tiktok" | "facebook" | "linkedin";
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
};

export const socialApi = {
  list: () => apiCall<SocialAccount[]>("/social/accounts"),
  connectUrl: (platform: "youtube" | "instagram") =>
    apiCall<{ authorize_url: string }>(`/social/${platform}/connect`),
  verify: (id: string) => apiCall<{ ok: boolean; display_name?: string; error?: string }>(`/social/accounts/${id}/verify`, { method: "POST" }),
  refresh: (id: string) => apiCall<unknown>(`/social/accounts/${id}/refresh`, { method: "POST" }),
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

export const publishingApi = {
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

export const analyticsApi = {
  overview: () =>
    apiCall<{
      clips_generated: number; posts_published: number; posts_scheduled: number;
      posts_failed: number; accounts_connected: number; accounts_needing_reconnect: number;
      minutes_processed: number; estimated_cost_usd: number;
    }>("/analytics/overview"),
  posts: () => apiCall<unknown[]>("/analytics/posts"),
  topPerforming: () => apiCall<unknown[]>("/analytics/top-performing"),
  platformComparison: () =>
    apiCall<Record<string, { posts: number; likes: number; comments: number; views: number }>>(
      "/analytics/platform-comparison",
    ),
};

export const notificationsApi = {
  list: () => apiCall<{ id: string; title: string; body: string | null; severity: string; read_at: string | null; created_at: string; link: string | null }[]>("/notifications"),
  markRead: (id: string) => apiCall<unknown>(`/notifications/${id}/read`, { method: "PATCH" }),
  markAllRead: () => apiCall<unknown>("/notifications/read-all", { method: "POST" }),
};
