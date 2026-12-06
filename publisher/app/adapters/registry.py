from __future__ import annotations

from app.adapters.base import Adapter
from app.adapters.instagram import InstagramAdapter
from app.adapters.youtube import YouTubeAdapter

_ADAPTERS: dict[str, Adapter] = {
    "youtube": YouTubeAdapter(),
    "instagram": InstagramAdapter(),
}


def get_adapter(platform: str) -> Adapter:
    adapter = _ADAPTERS.get(platform)
    if not adapter:
        raise KeyError(f'No publisher adapter for platform "{platform}"')
    return adapter


def supported() -> list[str]:
    return sorted(_ADAPTERS)
