export type PublishContext = {
  accessToken: string;
  videoUrl?: string;   // signed URL the platform can fetch (Instagram)
  videoPath?: string;  // local file (YouTube upload, handled by publisher worker)
  title: string;
  description: string;
  /** Instagram uses a single caption field instead of description */
  captionOrDescription?: string;
  /** platform account id (Instagram business account id) */
  accountId?: string;
  hashtags: string[];
  tags: string[];
  privacy: "private" | "unlisted" | "public";
  categoryId?: string;
};

export type PublishResult = {
  ok: boolean;
  externalPostId?: string;
  externalPostUrl?: string;
  containerId?: string;
  stage?: string;
  retryable?: boolean;
  errorCode?: string;
  errorMessage?: string;
  /** true when the platform accepted the post but has not finished processing it */
  pending?: boolean;
};

export interface PublishingAdapter {
  platform: string;
  /** Media constraints the API enforces, used by QC before we call the platform. */
  constraints: {
    maxDurationSeconds: number;
    minDurationSeconds: number;
    aspectRatios: string[];
    requiresPublicUrl: boolean;
    requiresProfessionalAccount: boolean;
  };
  publish(ctx: PublishContext): Promise<PublishResult>;
  fetchMetrics?(ctx: PublishContext & { externalPostId: string }): Promise<Record<string, unknown>>;
}
