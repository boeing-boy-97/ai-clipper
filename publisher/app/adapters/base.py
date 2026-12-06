from __future__ import annotations

from dataclasses import dataclass, field


@dataclass
class PublishContext:
    access_token: str
    account_id: str
    title: str
    description: str
    caption: str
    hashtags: list[str] = field(default_factory=list)
    tags: list[str] = field(default_factory=list)
    privacy: str = "private"
    category_id: str = "22"
    video_path: str | None = None
    video_url: str | None = None


@dataclass
class PublishResult:
    ok: bool
    external_post_id: str | None = None
    external_post_url: str | None = None
    container_id: str | None = None
    stage: str | None = None
    pending: bool = False
    retryable: bool = False
    error_code: str | None = None
    error_message: str | None = None


class Adapter:
    platform = "base"
    max_duration_seconds = 180
    min_duration_seconds = 1
    requires_public_url = False
    requires_professional_account = False

    def publish(self, ctx: PublishContext) -> PublishResult:  # pragma: no cover
        raise NotImplementedError

    def fetch_metrics(self, ctx: PublishContext, external_post_id: str) -> dict:
        return {}
