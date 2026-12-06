"""Unit tests for the publisher — no network, no database."""
import base64
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

os.environ.setdefault("CREDENTIAL_ENCRYPTION_KEY", base64.b64encode(os.urandom(32)).decode())
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_SERVICE_ROLE_KEY", "test")

from app.metadata import build_description, normalise_hashtags, validate_metadata  # noqa: E402
from app.retry import backoff_seconds, classify  # noqa: E402
from app.token_manager.crypto import decrypt_secret, encrypt_secret  # noqa: E402


def test_encryption_round_trip():
    secret = "EAAG-do-not-log-this-token"
    cipher, version = encrypt_secret(secret)
    assert version == 1
    assert secret not in cipher
    assert decrypt_secret(cipher) == secret


def test_encryption_is_randomised():
    a, _ = encrypt_secret("same-value")
    b, _ = encrypt_secret("same-value")
    assert a != b, "identical plaintext must not produce identical ciphertext (IV reuse)"
    assert decrypt_secret(a) == decrypt_secret(b) == "same-value"


def test_tampered_ciphertext_is_rejected():
    cipher, _ = encrypt_secret("token")
    parts = cipher.split(":")
    tampered = ":".join(parts[:3] + [base64.b64encode(b"evil").decode()])
    try:
        decrypt_secret(tampered)
        raise AssertionError("tampered ciphertext must not decrypt")
    except Exception as exc:
        assert "evil" not in str(exc)


def test_hashtags_are_cleaned_and_capped():
    tags = normalise_hashtags(["#AI", "ai", "machine learning!", "", "#ok_tag"] + [f"t{i}" for i in range(40)], "instagram")
    assert tags[0] == "#AI"
    assert "#ai" not in tags, "case-insensitive duplicates must be dropped"
    assert "#machinelearning" in tags
    assert len(tags) <= 30


def test_description_respects_platform_limit():
    long_text = "word " * 3000
    out = build_description(long_text, ["#ai", "#shorts"], "youtube")
    assert len(out) <= 5000
    assert out.endswith("#ai #shorts")


def test_metadata_validation():
    assert validate_metadata("youtube", {"title": "", "description": "x"})
    assert not validate_metadata("youtube", {"title": "A title", "description": "A description"})
    assert validate_metadata("instagram", {"title": "t", "description": ""})
    assert not validate_metadata("instagram", {"title": "t", "description": "caption"})
    assert validate_metadata("myspace", {"title": "t"})


def test_retry_classification():
    assert classify("yt_upload_failed") == "retryable"
    assert classify("ig_container_failed") == "retryable"
    assert classify("token_invalid") == "fatal"
    assert classify("ig_media_rejected") == "fatal"
    assert classify(None) == "fatal"
    assert classify("something_new") == "fatal", "unknown errors must not be retried blindly"


def test_backoff_grows_and_caps():
    assert backoff_seconds(1) == 15
    assert backoff_seconds(2) == 60
    assert backoff_seconds(3) == 240
    assert backoff_seconds(10) == 1800


def test_youtube_adapter_requires_local_file():
    from app.adapters.base import PublishContext
    from app.adapters.youtube import YouTubeAdapter

    res = YouTubeAdapter().publish(PublishContext(
        access_token="x", account_id="a", title="t", description="d", caption="c", video_path=None,
    ))
    assert not res.ok and res.error_code == "no_media"


def test_instagram_adapter_requires_public_url():
    from app.adapters.base import PublishContext
    from app.adapters.instagram import InstagramAdapter

    res = InstagramAdapter().publish(PublishContext(
        access_token="x", account_id="a", title="t", description="d", caption="c", video_url=None,
    ))
    assert not res.ok and res.error_code == "no_media_url"


def test_adapter_constraints_match_platform_docs():
    from app.adapters.registry import get_adapter, supported

    assert supported() == ["instagram", "youtube"]
    yt = get_adapter("youtube")
    ig = get_adapter("instagram")
    assert yt.max_duration_seconds == 180, "Shorts cap"
    assert yt.requires_public_url is False, "YouTube uploads bytes"
    assert ig.requires_public_url is True, "Meta fetches the media itself"
    assert ig.requires_professional_account is True
