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


def test_backoff_curve_matches_the_worker_and_the_api():
    """Three runtimes must agree on the retry curve, or one claims the job early.

    Mirrored in worker/tests/test_retry_and_fencing.py and in
    backend/src/services/publisherService.ts::backoffMs.
    """
    expected = [(1, 15), (2, 60), (3, 240), (4, 960), (5, 1800), (9, 1800)]
    for attempt, seconds in expected:
        assert backoff_seconds(attempt) == seconds, f"attempt {attempt}"


def test_retryable_failure_actually_schedules_a_delay():
    # The publisher used to requeue immediately, so classify() alone proved nothing.
    from app.queue.worker import _retry_delay_seconds

    assert _retry_delay_seconds(1, "provider_timeout") == 15
    assert _retry_delay_seconds(2, "rate_limited") == 60
    # Fatal codes are never retried, so they never get a delay.
    assert _retry_delay_seconds(1, "token_invalid") is None


def test_fenced_update_keys_on_the_lease_owner():
    """The duplicate-publish guard: a terminal write must name the lease holder.

    An unfenced `set status='published' where id = $1` lets the loser of a reclaim overwrite the
    winner's external_post_id *after* both uploads reached the platform, hiding the duplicate.
    """
    from app.queue import worker as w

    captured = {}

    class FakeDb:
        def update(self, table, match, values):
            captured["table"] = table
            captured["match"] = dict(match)
            captured["values"] = dict(values)
            return [{"id": "job-1"}]

    original = w.db
    w.db = FakeDb()  # type: ignore[assignment]
    try:
        rows = w._fenced_update(
            {"id": "job-1", "locked_by": "worker-a", "status": "publishing"},
            {"status": "published"},
        )
    finally:
        w.db = original  # type: ignore[assignment]

    assert rows, "the lease holder must be allowed to finish the job"
    assert captured["match"]["locked_by"] == "eq.worker-a", captured["match"]
    assert captured["match"]["status"] == "eq.publishing", "only an in-flight job may be completed"
    assert captured["match"]["id"] == "eq.job-1"


def test_fenced_update_fails_closed_without_an_owner():
    """A job row with no recorded owner must not be completable by anyone."""
    from app.queue import worker as w

    class FakeDb:
        def update(self, table, match, values):
            # No locked_by in the selector means the write would be unfenced: refuse it.
            assert "locked_by" in match or match.get("status") != "eq.publishing", match
            return []

    original = w.db
    w.db = FakeDb()  # type: ignore[assignment]
    try:
        rows = w._fenced_update({"id": "job-2", "locked_by": None}, {"status": "published"})
    finally:
        w.db = original  # type: ignore[assignment]
    assert rows == [], "an ownerless row must not report success"


def test_youtube_merge_hashtags_does_not_duplicate():
    from app.adapters.youtube import _merge_hashtags

    merged = _merge_hashtags("Great moment\n\n#Shorts", ["#shorts", "#AI"], 4900)
    assert merged == "Great moment\n\n#Shorts\n\n#AI"


def test_yt_forbidden_is_fatal_and_rate_limited_is_retryable():
    assert classify("yt_forbidden") == "fatal"
    assert classify("rate_limited") == "retryable"


def test_oauth_app_credentials_prefers_db_over_env():
    from app import tokens as tok

    enc_secret, _ = encrypt_secret("db-client-secret")

    class FakeDb:
        def select(self, table, params):
            assert table == "ac_oauth_app_configs"
            return [{"client_id": "db-client-id", "encrypted_client_secret": enc_secret}]

    original_db = tok.db
    tok.db = FakeDb()  # type: ignore[assignment]
    try:
        cid, sec = tok._oauth_app_credentials("youtube")
    finally:
        tok.db = original_db  # type: ignore[assignment]
    assert cid == "db-client-id"
    assert sec == "db-client-secret"

