"""Comprehensive worker reliability, security, state-machine, YouTube import, and E2E pipeline tests."""
from __future__ import annotations

import base64
import json
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "worker"))

from app.config import (  # noqa: E402
    CONFIG,
    inspect_supabase_config,
    safe_redis_target,
    supabase_auth_headers,
)
from app.database.repository import Repository  # noqa: E402
from app.ingestion.youtube_importer import ImportError_, download_youtube  # noqa: E402
from app.logging_config import redact_secrets  # noqa: E402
from app.pipeline import orchestrator  # noqa: E402
from app.pipeline.state_manager import (  # noqa: E402
    STAGE_ORDER,
    JobCancelled,
    StateManager,
    normalize_stage,
)
from app.queue.job_handler import handle_job  # noqa: E402


from contextlib import contextmanager


@contextmanager
def _patch_config(**kwargs):
    prev = {k: getattr(CONFIG, k) for k in kwargs}
    for k, v in kwargs.items():
        object.__setattr__(CONFIG, k, v)
    try:
        yield
    finally:
        for k, v in prev.items():
            object.__setattr__(CONFIG, k, v)


def _make_jwt(payload: dict) -> str:
    def _enc(obj: dict) -> str:
        return base64.urlsafe_b64encode(json.dumps(obj).encode()).decode().rstrip("=")

    return f"{_enc({'alg': 'HS256', 'typ': 'JWT'})}.{_enc(payload)}.fakesignature0123456789"


# ── 1. Supabase config inspection & header handling ──────────────────────────
def test_supabase_config_accepts_matching_service_role_jwt():
    token = _make_jwt({"role": "service_role", "ref": "vvglctljptwqbmktwyai", "exp": int(time.time()) + 3600})
    info = inspect_supabase_config('"https://vvglctljptwqbmktwyai.supabase.co/"', f"  {token}\n")
    assert info["configured"] is True
    assert info["url_project_ref"] == "vvglctljptwqbmktwyai"
    assert info["key_format"] == "jwt"
    assert info["key_role"] == "service_role"
    assert info["errors"] == []
    assert len(info["warnings"]) == 2  # quotes/whitespace stripped


def test_supabase_config_rejects_bad_keys():
    url = "https://vvglctljptwqbmktwyai.supabase.co"
    # Publishable key
    pub = inspect_supabase_config(url, "sb_publishable_abc123")
    assert not pub["configured"] and any("publishable" in e for e in pub["errors"])

    # Masked dashboard preview
    masked = inspect_supabase_config(url, "sb_secret_••••••1234")
    assert not masked["configured"] and any("masked" in e for e in masked["errors"])

    # Wrong JWT role (anon)
    anon_jwt = _make_jwt({"role": "anon", "ref": "vvglctljptwqbmktwyai", "exp": int(time.time()) + 3600})
    wrong_role = inspect_supabase_config(url, anon_jwt)
    assert not wrong_role["configured"] and any('"anon"' in e for e in wrong_role["errors"])

    # Project ref mismatch
    other_jwt = _make_jwt({"role": "service_role", "ref": "otherprojectref1234", "exp": int(time.time()) + 3600})
    mismatch = inspect_supabase_config(url, other_jwt)
    assert not mismatch["configured"] and mismatch["project_ref_mismatch"] is True

    # Expired JWT
    expired_jwt = _make_jwt({"role": "service_role", "ref": "vvglctljptwqbmktwyai", "exp": 1000})
    exp = inspect_supabase_config(url, expired_jwt)
    assert not exp["configured"] and exp["key_expired"] is True

    # Internal whitespace
    ws = inspect_supabase_config(url, "eyJabc.def ghi.jkl")
    assert not ws["configured"] and any("whitespace" in e for e in ws["errors"])


def test_supabase_auth_headers_omit_bearer_for_sb_secret():
    jwt_headers = supabase_auth_headers("eyJhbGciOiJIUzI1NiJ9.e30.sig")
    assert jwt_headers["apikey"].startswith("eyJ")
    assert jwt_headers["Authorization"].startswith("Bearer eyJ")

    secret_headers = supabase_auth_headers("sb_secret_opaque_key_example")
    assert secret_headers == {"apikey": "sb_secret_opaque_key_example"}
    assert "Authorization" not in secret_headers


# ── 2. Secret redaction & safe Redis URL formatting ──────────────────────────
def test_secret_redaction_scrubs_credentials_and_tokens():
    jwt = _make_jwt({"role": "service_role"})
    sample = (
        f"Authorization: Bearer superSecretToken12345 "
        f"jwt={jwt} sb=sb_secret_abcdef123456 "
        f"oai=sk-proj-1234567890abcdef groq=gsk_1234567890abcdef "
        f"gem=AIzaSyDummyKeyValue1234567890 "
        f"redis=rediss://default:myTopSecretPass@example.upstash.io:6379/0"
    )
    redacted = redact_secrets(sample)
    for leaked in ("superSecretToken12345", jwt, "sb_secret_abcdef123456", "sk-proj-1234567890abcdef", "myTopSecretPass"):
        assert leaked not in redacted
    assert "example.upstash.io:6379/0" in redacted


def test_safe_redis_target_hides_password():
    assert safe_redis_target("") == "disabled"
    assert safe_redis_target("rediss://default:s3cr3t@redis.example.com:6379/0") == "rediss://redis.example.com:6379/0"
    assert "s3cr3t" not in safe_redis_target("redis://:s3cr3t@localhost:6379")


# ── 3. HTTP retry policy & startup probe ─────────────────────────────────────
def test_repository_does_not_retry_401_invalid_api_key():
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(401, json={"message": "Invalid API key"})

    repo = Repository()
    repo.client = httpx.Client(base_url="https://example.supabase.co/rest/v1", transport=httpx.MockTransport(handler))

    with pytest.raises(httpx.HTTPStatusError):
        repo.select("ac_jobs", {"limit": "1"})
    assert calls == 1, "401 Invalid API key must fail immediately without retry storm"

    ok, err, fatal = repo.probe_connection()
    assert ok is False and fatal is True and "401" in (err or "")


def test_repository_retries_transient_503_then_succeeds():
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if calls == 1:
            return httpx.Response(503, text="temporarily unavailable")
        return httpx.Response(200, json=[{"id": "job-ok"}])

    repo = Repository()
    repo.client = httpx.Client(base_url="https://example.supabase.co/rest/v1", transport=httpx.MockTransport(handler))

    rows = repo.select("ac_jobs", {"limit": "1"})
    assert rows == [{"id": "job-ok"}]
    assert calls == 2


def test_get_project_and_get_source_return_none_when_missing():
    class EmptyRepo(Repository):
        def select(self, table, params):  # type: ignore[override]
            return []

    repo = EmptyRepo()
    assert repo.get_project("missing-id") is None
    assert repo.get_source("missing-id") is None
    assert repo.get_source("") is None


# ── 4. Stale-job crash recovery ──────────────────────────────────────────────
def test_requeue_stale_jobs_preserves_attempts_and_closes_exhausted_jobs():
    updates: list[tuple[str, dict, dict]] = []

    class FakeRepo(Repository):
        def select(self, table, params):  # type: ignore[override]
            assert "heartbeat_at.is.null" in params["or"]
            return [
                {"id": "j-retry", "project_id": "p-1", "attempts": 1, "max_attempts": 3},
                {"id": "j-exhausted", "project_id": "p-2", "attempts": 3, "max_attempts": 3},
            ]

        def update(self, table, match, values):  # type: ignore[override]
            updates.append((table, dict(match), dict(values)))
            return [{}]

    count = FakeRepo().requeue_stale_jobs(stale_minutes=20)
    assert count == 2

    retry_patch = next(v for t, m, v in updates if t == "ac_jobs" and m.get("id") == "eq.j-retry")
    assert retry_patch["status"] == "retrying"
    assert "attempts" not in retry_patch, "crash recovery must not double-charge an attempt"
    assert retry_patch["locked_by"] is None

    exhausted_patch = next(v for t, m, v in updates if t == "ac_jobs" and m.get("id") == "eq.j-exhausted")
    assert exhausted_patch["status"] == "failed"
    assert any(t == "ac_projects" and m.get("id") == "eq.p-2" and v["status"] == "failed" for t, m, v in updates)
    assert any(t == "ac_workflow_runs" and m.get("job_id") == "eq.j-exhausted" and v["status"] == "failed" for t, m, v in updates)


# ── 5. Canonical state machine & cancellation ────────────────────────────────
def test_stage_order_aliases_monotonic_progress_and_cancellation(monkeypatch):
    names = [name for name, _ in STAGE_ORDER]
    assert names == [
        "queued",
        "validating",
        "importing",
        "inspecting",
        "extracting_audio",
        "transcribing",
        "detecting_moments",
        "scoring",
        "rendering",
        "uploading",
        "completed",
    ]
    assert normalize_stage("probing") == "inspecting"
    assert normalize_stage("analyzing") == "detecting_moments"
    with pytest.raises(ValueError):
        normalize_stage("bogus_stage")

    recorded: list[tuple[str, int, str]] = []
    cancelled_flag = False

    monkeypatch.setattr("app.pipeline.state_manager.repository.cancelled", lambda _jid: cancelled_flag)
    monkeypatch.setattr(
        "app.pipeline.state_manager.repository.set_progress",
        lambda _jid, s, p, m: recorded.append((s, p, m)),
    )

    sm = StateManager({"id": "job-sm", "stage": "queued", "progress": 0})
    sm.stage("validating", "ok")
    sm.stage("importing", "dl")
    sm.intra("importing", 0.8, "dl 80%")
    sm.intra("importing", 0.2, "stale callback must not move backward")
    sm.stage("probing", "legacy alias")
    assert [r[0] for r in recorded] == ["validating", "importing", "importing", "importing", "inspecting"]
    progresses = [r[1] for r in recorded]
    assert progresses == sorted(progresses), "progress must be monotonically non-decreasing"

    cancelled_flag = True
    with pytest.raises(JobCancelled):
        sm.stage("transcribing", "should abort")


# ── 6. YouTube importer validation & failure classification ──────────────────
def test_youtube_importer_validation_and_error_classification(tmp_path, monkeypatch):
    # Disabled flag
    with _patch_config(youtube_download_enabled=False):
        with pytest.raises(ImportError_) as exc_disabled:
            download_youtube("yZOnv1MBTX4", tmp_path)
        assert exc_disabled.value.retryable is False

    # Invalid ID
    with _patch_config(youtube_download_enabled=True):
        with pytest.raises(ImportError_) as exc_bad_id:
            download_youtube("not-valid!", tmp_path)
        assert exc_bad_id.value.retryable is False

        # Invalid base64 cookies
        fake_yt = SimpleNamespace(
            utils=SimpleNamespace(DownloadError=type("DownloadError", (Exception,), {})),
            YoutubeDL=lambda _opts: None,
        )
        monkeypatch.setitem(sys.modules, "yt_dlp", fake_yt)
        with _patch_config(youtube_cookies_b64="%%%not-base64%%%"):
            with pytest.raises(ImportError_) as exc_cookie:
                download_youtube("yZOnv1MBTX4", tmp_path)
            assert exc_cookie.value.retryable is False

        # Fatal vs transient yt-dlp DownloadError
        class _DL(Exception):
            pass

        def _run_with_err(msg: str) -> ImportError_:
            class _FakeYDL:
                def __init__(self, _opts):
                    pass

                def __enter__(self):
                    return self

                def __exit__(self, *a):
                    return False

                def extract_info(self, _url, download=True):
                    raise _DL(msg)

            monkeypatch.setitem(
                sys.modules,
                "yt_dlp",
                SimpleNamespace(utils=SimpleNamespace(DownloadError=_DL), YoutubeDL=_FakeYDL),
            )
            with pytest.raises(ImportError_) as exc:
                download_youtube("yZOnv1MBTX4", tmp_path)
            return exc.value

        assert _run_with_err("ERROR: Private video. Sign in").retryable is False
        assert _run_with_err("ERROR: Video unavailable").retryable is False
        assert _run_with_err("ERROR: Sign in to confirm you're not a bot").retryable is False
        assert _run_with_err("ERROR: Unable to download webpage: timed out").retryable is True


# ── 7. Full end-to-end processing pipeline test (in-memory DB state) ─────────
class _InMemoryRepo:
    """Faithful in-memory Postgres ac_* state for deterministic end-to-end job tests."""

    def __init__(self) -> None:
        self.projects: dict[str, dict] = {}
        self.sources: dict[str, dict] = {}
        self.jobs: dict[str, dict] = {}
        self.workflow_runs: dict[str, dict] = {}
        self.transcripts: list[dict] = []
        self.candidates: list[dict] = []
        self.clips: list[dict] = []
        self.usage: list[dict] = []
        self.stage_history: list[tuple[str, int]] = []
        self.heartbeats: int = 0

    def claim_job(self, worker_id: str) -> dict | None:
        for j in self.jobs.values():
            if j["status"] in {"queued", "retrying"}:
                j["status"] = "processing"
                j["attempts"] = int(j.get("attempts") or 0) + 1
                j["locked_by"] = worker_id
                j["stage"] = "validating"
                j["progress"] = 2
                j["message"] = "Starting job"
                self.stage_history.append(("validating", 2))
                return dict(j)
        return None

    def heartbeat_job(self, job_id: str, worker_id: str) -> bool:
        j = self.jobs.get(job_id)
        if j and j["status"] == "processing" and j.get("locked_by") == worker_id:
            self.heartbeats += 1
            return True
        return False

    def cancelled(self, job_id: str) -> bool:
        return self.jobs[job_id]["status"] == "cancelled"

    def set_progress(self, job_id: str, stage: str, progress: int, message: str) -> None:
        j = self.jobs[job_id]
        j.update({"stage": stage, "progress": progress, "message": message})
        self.stage_history.append((stage, progress))

    def complete_job(self, job_id: str, result: dict) -> None:
        j = self.jobs[job_id]
        j.update({"status": "completed", "stage": "completed", "progress": 100, "result": result, "locked_by": None})
        self.stage_history.append(("completed", 100))
        self.release_workflow_run(job_id, "completed")

    def fail_job(self, job: dict, code: str, message: str) -> str:
        from app.database.repository import RETRYABLE_ERROR_CODES, backoff_seconds

        j = self.jobs[job["id"]]
        attempts = int(j.get("attempts") or 1)
        max_attempts = int(j.get("max_attempts") or 3)
        if code in RETRYABLE_ERROR_CODES and attempts < max_attempts:
            j.update({
                "status": "retrying",
                "error_code": code,
                "error_message": message,
                "locked_by": None,
                "next_attempt_in": backoff_seconds(attempts),
            })
            return "retrying"
        j.update({"status": "failed", "error_code": code, "error_message": message, "locked_by": None})
        self.release_workflow_run(job["id"], "failed")
        return "failed"

    def release_workflow_run(self, job_id: str, status: str) -> None:
        for run in self.workflow_runs.values():
            if run["job_id"] == job_id and run["status"] == "running":
                run["status"] = status

    def get_project(self, pid: str) -> dict | None:
        return self.projects.get(pid)

    def get_source(self, sid: str) -> dict | None:
        return self.sources.get(sid)

    def update_source(self, sid: str, values: dict) -> None:
        self.sources[sid].update(values)

    def update_project(self, pid: str, values: dict) -> None:
        self.projects[pid].update(values)

    def select(self, table: str, params: dict) -> list[dict]:
        return []

    def update(self, table: str, match: dict, values: dict) -> list[dict]:
        return []

    def save_transcript(self, row: dict, segments: list[dict]) -> str:
        tid = f"tr-{len(self.transcripts) + 1}"
        self.transcripts.append({"id": tid, **row, "segments": segments})
        return tid

    def replace_candidates(self, project_id: str, rows: list[dict]) -> list[dict]:
        self.candidates = [{"id": f"cand-{i + 1}", **r} for i, r in enumerate(rows)]
        return self.candidates

    def upsert_clip(self, row: dict) -> dict:
        cid = f"clip-{len(self.clips) + 1}"
        entry = {"id": cid, **row}
        self.clips.append(entry)
        return entry

    def record_usage(self, row: dict) -> None:
        self.usage.append(row)


def _wire_repo(monkeypatch, repo: _InMemoryRepo) -> None:
    monkeypatch.setattr(orchestrator, "repository", repo)
    monkeypatch.setattr("app.pipeline.state_manager.repository", repo)
    monkeypatch.setattr("app.queue.job_handler.repository", repo)
    monkeypatch.setattr(orchestrator.checkpoints, "save", lambda **_kw: None)
    monkeypatch.setattr(orchestrator, "resolve_user_ai_config", lambda _uid: {
        "transcriber": "groq", "transcription_key": "test", "transcription_model": "whisper-large-v3",
        "gemini_key": "", "analysis_model": "gemini-2.5-flash", "source": {},
    })
    monkeypatch.setattr(orchestrator, "job_completed", lambda **_kw: None)
    monkeypatch.setattr(orchestrator, "job_failed", lambda **_kw: None)
    monkeypatch.setattr(orchestrator, "job_retrying", lambda **_kw: None)
    monkeypatch.setattr(orchestrator, "_handoff_to_publishing", lambda _job: None)


def test_e2e_authorized_youtube_job_transitions_all_stages_to_completed(tmp_path, monkeypatch):
    repo = _InMemoryRepo()
    repo.projects["proj-1"] = {"id": "proj-1", "name": "Authorized demo", "status": "processing", "settings": {"clip_count": 1, "min_duration": 15, "max_duration": 45}}
    repo.sources["src-1"] = {
        "id": "src-1",
        "provider": "youtube",
        "external_file_id": "yZOnv1MBTX4",
        "object_key": None,
        "import_status": "ready",
        "authorization_status": "verified",
    }
    repo.jobs["job-1"] = {
        "id": "job-1",
        "project_id": "proj-1",
        "user_id": "user-1",
        "source_id": "src-1",
        "kind": "process",
        "status": "queued",
        "stage": "queued",
        "progress": 0,
        "attempts": 0,
        "max_attempts": 3,
        "workflow_run_id": "run-1",
        "payload": {},
    }
    repo.workflow_runs["run-1"] = {"id": "run-1", "job_id": "job-1", "status": "running"}

    _wire_repo(monkeypatch, repo)

    def fake_dl(vid: str, dest: Path, on_progress=None) -> Path:
        assert vid == "yZOnv1MBTX4"
        dest.mkdir(parents=True, exist_ok=True)
        p = dest / "source.mp4"
        p.write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"0" * 1024)
        if on_progress:
            on_progress(0.5)
            on_progress(1.0)
        return p

    monkeypatch.setattr(orchestrator, "download_youtube", fake_dl)
    monkeypatch.setattr(orchestrator, "validate_landed_file", lambda _p: {
        "duration_seconds": 120.0, "width": 1920, "height": 1080, "frame_rate": 30.0,
        "video_codec": "h264", "audio_codec": "aac", "has_audio": True, "size_bytes": 1048,
    })
    monkeypatch.setattr(orchestrator, "extract_audio", lambda _src, out: (out.parent.mkdir(parents=True, exist_ok=True), out.write_bytes(b"mp3"), out)[2])
    monkeypatch.setattr(orchestrator, "transcribe_audio", lambda *_a, **kw: (
        kw["on_chunk"](1, 1) if kw.get("on_chunk") else None,
        {
            "language": "en",
            "full_text": "Here is the key insight about building reliable video workers that never stall in queue.",
            "word_count": 16,
            "model": "whisper-large-v3",
            "segments": [
                {"idx": 0, "start": 0.0, "end": 12.0, "text": "Here is the key insight about reliable workers."},
                {"idx": 1, "start": 12.0, "end": 28.0, "text": "Why do background jobs stay queued at zero percent?"},
                {"idx": 2, "start": 28.0, "end": 55.0, "text": "Because the API only writes to Postgres and needs a separate worker."},
                {"idx": 3, "start": 55.0, "end": 90.0, "text": "Always deploy a background worker with matching Supabase credentials."},
            ],
        },
    )[1])
    monkeypatch.setattr(orchestrator, "detect_moments", lambda **_kw: [
        {
            "start": 10.0, "end": 42.0, "hook": "Why jobs stay queued at 0%",
            "title": "Fix stuck queued jobs", "reason": "Clear hook and takeaway",
            "category": "insight", "transcript_excerpt": "Why do background jobs stay queued?",
            "score": 9.1, "scores": {"hook": 9.2, "clarity": 9.0},
        }
    ])

    def fake_render(**kw):
        dest: Path = kw["dest"]
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(b"rendered-mp4")
        srt = dest.with_suffix(".srt")
        srt.write_text("1\n00:00:00,000 --> 00:00:02,000\nHello\n", encoding="utf-8")
        return SimpleNamespace(video=dest, srt=srt, thumbnail_from=1.0)

    def fake_thumb(_video, out: Path, at_seconds=1.0):
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_bytes(b"thumb-jpg")
        return out

    uploaded_keys: list[str] = []
    monkeypatch.setattr(orchestrator, "render_clip", fake_render)
    monkeypatch.setattr(orchestrator, "validate_output", lambda _p, expected_width, expected_height, expected_duration: {
        "size_bytes": 12, "width": expected_width, "height": expected_height, "duration_seconds": expected_duration,
    })
    monkeypatch.setattr(orchestrator, "make_thumbnail", fake_thumb)
    monkeypatch.setattr(orchestrator.storage, "upload", lambda _p, key, _ct: (uploaded_keys.append(key), key)[1])

    # Duplicate-prevention: first worker wins claim; second gets None.
    with _patch_config(temp_root=tmp_path, heartbeat_interval_seconds=1):
        claimed = repo.claim_job("worker-a")
        assert claimed is not None
        assert repo.claim_job("worker-b") is None

        handle_job(claimed)

    job = repo.jobs["job-1"]
    assert job["status"] == "completed"
    assert job["stage"] == "completed"
    assert job["progress"] == 100
    assert job["result"]["clips"] == 1
    assert repo.projects["proj-1"]["status"] == "completed"
    assert repo.sources["src-1"]["import_status"] == "ready"
    assert repo.sources["src-1"]["object_key"] is None  # remote YouTube keeps NULL object_key
    assert repo.workflow_runs["run-1"]["status"] == "completed"
    assert len(repo.transcripts) == 1
    assert len(repo.clips) == 1
    assert len(repo.usage) == 1

    # Verify every canonical active stage ran in order & progress never moved backward
    seen_stages = []
    for stage_name, _ in repo.stage_history:
        if not seen_stages or seen_stages[-1] != stage_name:
            seen_stages.append(stage_name)
    for expected_stage in (
        "validating", "importing", "inspecting", "extracting_audio",
        "transcribing", "detecting_moments", "scoring", "rendering", "uploading", "completed",
    ):
        assert expected_stage in seen_stages, f"missing stage {expected_stage} in {seen_stages}"
    progresses = [p for _, p in repo.stage_history]
    assert progresses == sorted(progresses)


def test_e2e_unverified_rights_fails_permanently_without_downloading(tmp_path, monkeypatch):
    repo = _InMemoryRepo()
    repo.projects["p"] = {"id": "p", "status": "processing", "settings": {}}
    repo.sources["s"] = {
        "id": "s", "provider": "youtube", "external_file_id": "yZOnv1MBTX4",
        "object_key": None, "import_status": "ready", "authorization_status": "pending",
    }
    repo.jobs["j"] = {
        "id": "j", "project_id": "p", "user_id": "u", "source_id": "s",
        "kind": "process", "status": "queued", "stage": "queued", "progress": 0,
        "attempts": 0, "max_attempts": 3, "payload": {},
    }
    _wire_repo(monkeypatch, repo)
    monkeypatch.setattr(orchestrator, "download_youtube", lambda *_a, **_kw: pytest.fail("must not download unverified source"))

    with _patch_config(temp_root=tmp_path):
        claimed = repo.claim_job("worker-a")
        assert claimed is not None
        handle_job(claimed)

    assert repo.jobs["j"]["status"] == "failed"
    assert repo.jobs["j"]["error_code"] == "media_error"
    assert repo.projects["p"]["status"] == "failed"
    assert repo.sources["s"]["import_status"] == "failed"


def test_e2e_transient_import_error_retries_and_invalid_fails_fast(tmp_path, monkeypatch):
    repo = _InMemoryRepo()
    repo.projects["p"] = {"id": "p", "status": "processing", "settings": {}}
    repo.sources["s"] = {
        "id": "s", "provider": "youtube", "external_file_id": "yZOnv1MBTX4",
        "object_key": None, "import_status": "ready", "authorization_status": "verified",
    }
    repo.jobs["j"] = {
        "id": "j", "project_id": "p", "user_id": "u", "source_id": "s",
        "kind": "process", "status": "queued", "stage": "queued", "progress": 0,
        "attempts": 0, "max_attempts": 3, "workflow_run_id": "r1", "payload": {},
    }
    repo.workflow_runs["r1"] = {"id": "r1", "job_id": "j", "status": "running"}
    _wire_repo(monkeypatch, repo)

    with _patch_config(temp_root=tmp_path):
        # Attempt 1: transient timeout -> retrying (15s backoff), workflow run stays running
        monkeypatch.setattr(
            orchestrator, "download_youtube",
            lambda *_a, **_kw: (_ for _ in ()).throw(ImportError_("network timeout", retryable=True)),
        )
        handle_job(repo.claim_job("worker-a"))  # type: ignore[arg-type]
        assert repo.jobs["j"]["status"] == "retrying"
        assert repo.jobs["j"]["next_attempt_in"] == 15
        assert repo.workflow_runs["r1"]["status"] == "running"

        # Attempt 2: permanent invalid video -> failed immediately, closes workflow run & source
        monkeypatch.setattr(
            orchestrator, "download_youtube",
            lambda *_a, **_kw: (_ for _ in ()).throw(ImportError_("Video unavailable", retryable=False)),
        )
        handle_job(repo.claim_job("worker-a"))  # type: ignore[arg-type]
    assert repo.jobs["j"]["status"] == "failed"
    assert repo.jobs["j"]["error_code"] == "import_error"
    assert repo.projects["p"]["status"] == "failed"
    assert repo.sources["s"]["import_status"] == "failed"
    assert repo.workflow_runs["r1"]["status"] == "failed"


def test_consumer_loop_survives_db_blip_claims_job_and_writes_heartbeat(tmp_path, monkeypatch):
    from app.queue import consumer

    handled: list[str] = []
    hb_statuses: list[str] = []
    stale_scans = 0
    claim_calls = 0

    def fake_requeue(_minutes=None):
        nonlocal stale_scans
        stale_scans += 1
        return 0

    def fake_claim(_worker_id):
        nonlocal claim_calls
        claim_calls += 1
        if claim_calls == 1:
            raise httpx.ConnectError("transient dns hiccup")
        if claim_calls == 2:
            return {"id": "job-loop-1", "project_id": "p-1", "kind": "process", "attempts": 1, "max_attempts": 3}
        consumer._stop = True
        return None

    monkeypatch.setattr(consumer.repository, "requeue_stale_jobs", fake_requeue)
    monkeypatch.setattr(consumer.repository, "claim_job", fake_claim)
    monkeypatch.setattr(
        consumer.repository,
        "upsert_worker_heartbeat",
        lambda **kw: (hb_statuses.append(kw["status"]), True)[1],
    )
    monkeypatch.setattr(consumer, "handle_job", lambda j: (handled.append(j["id"]), (True, None))[1])
    monkeypatch.setattr(consumer, "_sleep_interruptible", lambda _s: None)
    monkeypatch.setattr(consumer, "_check_ffmpeg_available", lambda: True)
    monkeypatch.setattr(consumer.storage, "probe", lambda: (True, None))

    # Patch consumer.CONFIG directly (test_config.py reloads app.config earlier in the session).
    prev = {
        "temp_root": consumer.CONFIG.temp_root,
        "redis_url": consumer.CONFIG.redis_url,
        "supabase_url": consumer.CONFIG.supabase_url,
        "worker_poll_seconds": consumer.CONFIG.worker_poll_seconds,
        "max_concurrent_jobs": consumer.CONFIG.max_concurrent_jobs,
    }
    try:
        object.__setattr__(consumer.CONFIG, "temp_root", tmp_path)
        object.__setattr__(consumer.CONFIG, "redis_url", "")
        object.__setattr__(consumer.CONFIG, "supabase_url", "https://example.supabase.co")
        object.__setattr__(consumer.CONFIG, "worker_poll_seconds", 0.1)
        object.__setattr__(consumer.CONFIG, "max_concurrent_jobs", 1)
        consumer.run_forever()
    finally:
        for k, v in prev.items():
            object.__setattr__(consumer.CONFIG, k, v)

    assert stale_scans >= 1
    assert handled == ["job-loop-1"]
    assert "online" in hb_statuses and "busy" in hb_statuses and hb_statuses[-1] == "offline"
    assert (tmp_path / "worker.heartbeat").is_file()


def test_consumer_heartbeat_reports_degraded_when_ffmpeg_or_storage_fails(tmp_path, monkeypatch):
    from app.queue import consumer

    beats: list[dict] = []
    calls = 0

    def fake_claim(_worker_id):
        nonlocal calls
        calls += 1
        if calls == 1:
            return {"id": "job-fail-1", "project_id": "p-1", "kind": "process", "attempts": 1, "max_attempts": 3}
        consumer._stop = True
        return None

    monkeypatch.setattr(consumer.repository, "requeue_stale_jobs", lambda _m=None: 0)
    monkeypatch.setattr(consumer.repository, "claim_job", fake_claim)
    monkeypatch.setattr(consumer.repository, "upsert_worker_heartbeat", lambda **kw: (beats.append(kw), True)[1])
    monkeypatch.setattr(consumer, "handle_job", lambda _j: (False, "failed with Bearer secretToken999999"))
    monkeypatch.setattr(consumer, "_sleep_interruptible", lambda _s: None)
    monkeypatch.setattr(consumer, "_check_ffmpeg_available", lambda: False)
    monkeypatch.setattr(consumer.storage, "probe", lambda: (True, None))

    prev_root = consumer.CONFIG.temp_root
    prev_redis = consumer.CONFIG.redis_url
    try:
        object.__setattr__(consumer.CONFIG, "temp_root", tmp_path)
        object.__setattr__(consumer.CONFIG, "redis_url", "")
        consumer.run_forever()
    finally:
        object.__setattr__(consumer.CONFIG, "temp_root", prev_root)
        object.__setattr__(consumer.CONFIG, "redis_url", prev_redis)

    assert any(b["status"] == "degraded" and b["ffmpeg_available"] is False for b in beats)
    busy_beat = next(b for b in beats if b["current_job_id"] == "job-fail-1")
    assert busy_beat["processing_status"] == "processing"
    final_beat = beats[-1]
    assert final_beat["status"] == "offline"
    assert final_beat["jobs_failed"] == 1
    assert "secretToken999999" not in (final_beat["last_error"] or "")


def test_transcription_and_gemini_clients_do_not_retry_permanent_4xx_and_use_header(tmp_path, monkeypatch):
    from app.ai import gemini_client
    from app.transcription.client import TranscriptionClient, TranscriptionError

    # 1. OpenAI transcription 401 fails in 1 call (no retry storm)
    audio = tmp_path / "chunk.mp3"
    audio.write_bytes(b"fake-mp3")
    t_calls = 0

    class _FakeOpenAIClient:
        def __init__(self, *a, **k):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def post(self, url, headers=None, data=None, files=None):
            nonlocal t_calls
            t_calls += 1
            assert "openai.com" in url
            assert data["model"] == "whisper-1"
            return httpx.Response(401, text="Incorrect API key")

    monkeypatch.setattr("app.transcription.client.httpx.Client", _FakeOpenAIClient)
    tc = TranscriptionClient(provider="openai", api_key="sk-test-fake")
    with pytest.raises(TranscriptionError) as exc_t:
        tc.transcribe(audio)
    assert exc_t.value.retryable is False
    assert t_calls == 1

    # 2. Gemini sends x-goog-api-key header (never ?key= query param) and does not retry 403
    g_calls = 0

    class _FakeGeminiClient:
        def __init__(self, *a, **k):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def post(self, url, headers=None, params=None, json=None):
            nonlocal g_calls
            g_calls += 1
            assert params is None, "Gemini API key must not be passed in URL query params"
            assert headers and headers.get("x-goog-api-key") == "test-gem-key"
            return httpx.Response(403, text="PERMISSION_DENIED")

    monkeypatch.setattr("app.ai.gemini_client.httpx.Client", _FakeGeminiClient)
    with pytest.raises(gemini_client.AIError) as exc_g:
        gemini_client.generate_json("hello", schema_hint="test", api_key="test-gem-key")
    assert exc_g.value.retryable is False
    assert g_calls == 1


def test_e2e_generates_and_persists_clip_metadata(tmp_path, monkeypatch):
    repo = _InMemoryRepo()
    updated_clips: list[dict] = []
    orig_update = repo.update

    def capture_update(table: str, match: dict, values: dict) -> list[dict]:
        if table == "ac_clips":
            updated_clips.append(dict(values))
        return orig_update(table, match, values)

    repo.update = capture_update  # type: ignore[method-assign]
    repo.projects["p"] = {"id": "p", "name": "Demo", "status": "processing", "settings": {"clip_count": 1, "min_duration": 15, "max_duration": 45, "generate_metadata": True}}
    repo.sources["s"] = {"id": "s", "provider": "youtube", "external_file_id": "yZOnv1MBTX4", "object_key": None, "import_status": "ready", "authorization_status": "verified"}
    repo.jobs["j"] = {"id": "j", "project_id": "p", "user_id": "u", "source_id": "s", "kind": "process", "status": "queued", "stage": "queued", "progress": 0, "attempts": 0, "max_attempts": 3, "payload": {}}
    _wire_repo(monkeypatch, repo)
    monkeypatch.setattr(orchestrator, "download_youtube", lambda _v, d, on_progress=None: (d.mkdir(parents=True, exist_ok=True), (d / "source.mp4").write_bytes(b"mp4"), d / "source.mp4")[2])
    monkeypatch.setattr(orchestrator, "validate_landed_file", lambda _p: {"duration_seconds": 90.0, "width": 1920, "height": 1080, "frame_rate": 30.0, "video_codec": "h264", "audio_codec": "aac", "has_audio": True, "size_bytes": 100})
    monkeypatch.setattr(orchestrator, "extract_audio", lambda _s, o: (o.parent.mkdir(parents=True, exist_ok=True), o.write_bytes(b"mp3"), o)[2])
    monkeypatch.setattr(orchestrator, "transcribe_audio", lambda *_a, **_k: {
        "language": "en",
        "full_text": "Why do background jobs stay queued? Because you need a dedicated worker writing heartbeats.",
        "word_count": 15,
        "model": "whisper-1",
        "segments": [
            {"idx": 0, "start": 0.0, "end": 12.0, "text": "Here is the key insight about reliable workers."},
            {"idx": 1, "start": 12.0, "end": 28.0, "text": "Why do background jobs stay queued?"},
            {"idx": 2, "start": 28.0, "end": 55.0, "text": "Because you need a dedicated worker writing heartbeats."},
            {"idx": 3, "start": 55.0, "end": 90.0, "text": "Always deploy a background worker with matching credentials."},
        ],
    })
    monkeypatch.setattr(orchestrator, "detect_moments", lambda **_k: [{
        "start": 10.0, "end": 42.0, "hook": "Why heartbeats matter",
        "title": "Raw title", "reason": "Good", "category": "tip",
        "transcript_excerpt": "Why do background jobs stay queued?",
        "score": 8.8, "scores": {"hook": 9.0, "clarity": 8.6},
    }])

    def fake_render(**kw):
        dest: Path = kw["dest"]
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(b"mp4")
        srt = dest.with_suffix(".srt")
        srt.write_text("1\n00:00:00,000 --> 00:00:01,000\nHi\n", encoding="utf-8")
        return SimpleNamespace(video=dest, srt=srt, thumbnail_from=0.5)

    monkeypatch.setattr(orchestrator, "render_clip", fake_render)
    monkeypatch.setattr(orchestrator, "validate_output", lambda _p, expected_width, expected_height, expected_duration: {"size_bytes": 3, "width": expected_width, "height": expected_height, "duration_seconds": expected_duration})
    monkeypatch.setattr(orchestrator, "make_thumbnail", lambda _v, o, at_seconds=0.5: (o.parent.mkdir(parents=True, exist_ok=True), o.write_bytes(b"jpg"), o)[2])
    monkeypatch.setattr(orchestrator.storage, "upload", lambda _p, k, _ct: k)
    monkeypatch.setattr(orchestrator, "generate_metadata", lambda **_k: {
        "source": "ai",
        "youtube": {"title": "Gemini Shorts Title", "description": "Sharper description", "hashtags": ["ai"], "tags": ["shorts"]},
        "instagram": {"caption": "IG caption", "hashtags": ["ai"]},
    })

    with _patch_config(temp_root=tmp_path):
        ok, err = handle_job(repo.claim_job("w-meta"))  # type: ignore[arg-type]
    assert ok is True and err is None
    assert updated_clips and updated_clips[-1]["title"] == "Gemini Shorts Title"
    assert updated_clips[-1]["metadata"]["source"] == "ai"
    assert updated_clips[-1]["metadata_generated_at"] == "now()"


# ── 8. Render Blueprint & Docker image contract checks ───────────────────────
def test_render_yaml_declares_api_and_background_worker_with_matching_queue():
    text = (ROOT / "render.yaml").read_text(encoding="utf-8")
    assert "type: web" in text
    assert "name: ai-clipper-api" in text
    assert "rootDir: backend" in text
    assert "type: worker" in text
    assert "name: ai-clipper-worker" in text
    assert "rootDir: worker" in text
    assert "dockerfilePath: ./Dockerfile" in text
    assert text.count("key: QUEUE_CHANNEL") >= 2
    assert text.count("value: ac:jobs:new") >= 2
    dockerfile = (ROOT / "worker" / "Dockerfile").read_text(encoding="utf-8")
    assert "ffmpeg" in dockerfile
    assert "ffprobe -version" in dockerfile
    assert "deno --version" in dockerfile
    assert 'CMD ["python", "-m", "app.main"]' in dockerfile
    reqs = (ROOT / "worker" / "requirements.txt").read_text(encoding="utf-8")
    assert "yt-dlp[default,deno]==" in reqs
    assert "faster-whisper" not in reqs, "faster-whisper belongs in requirements-local.txt to keep Docker builds lean"
    assert (ROOT / "worker" / "requirements-local.txt").is_file()
    assert (ROOT / "database" / "migrations" / "012_worker_heartbeats.sql").is_file()


def test_iso_timestamps_use_utc_z_suffix_without_plus_sign():
    from app.database.repository import _iso_in_seconds, _iso_minutes_ago, _iso_now

    for ts in (_iso_now(), _iso_in_seconds(60), _iso_minutes_ago(20)):
        assert ts.endswith("Z"), ts
        assert "+" not in ts, ts


def test_validate_accepts_openai_or_groq_fallback_key_symmetrically(monkeypatch):
    import app.config as cfg

    fake_jwt = _make_jwt({"role": "service_role", "ref": "vvglctljptwqbmktwyai", "exp": 4102444800})
    monkeypatch.setenv("SUPABASE_URL", "https://vvglctljptwqbmktwyai.supabase.co")
    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", fake_jwt)
    prev = {
        "transcriber": cfg.CONFIG.transcriber,
        "openai_api_key": cfg.CONFIG.openai_api_key,
        "groq_api_key": cfg.CONFIG.groq_api_key,
        "credential_encryption_key": cfg.CONFIG.credential_encryption_key,
    }
    try:
        object.__setattr__(cfg.CONFIG, "transcriber", "openai")
        object.__setattr__(cfg.CONFIG, "openai_api_key", "")
        object.__setattr__(cfg.CONFIG, "groq_api_key", "gsk_test_fallback")
        object.__setattr__(cfg.CONFIG, "credential_encryption_key", "")
        assert cfg.validate() == []

        object.__setattr__(cfg.CONFIG, "groq_api_key", "")
        errs = cfg.validate()
        assert any("No transcription key" in e for e in errs)
    finally:
        for k, v in prev.items():
            object.__setattr__(cfg.CONFIG, k, v)


def test_supabase_storage_upload_retries_transient_503_and_fails_fast_on_403(tmp_path):
    from app.storage.r2_client import Storage, StorageError

    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"mp4-bytes")

    st = Storage.__new__(Storage)
    st.driver = "supabase"
    st.bucket = "ac-media"
    st._s3 = None

    attempts = 0

    def flaky_handler(_request: httpx.Request) -> httpx.Response:
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            return httpx.Response(503, text="storage restarting")
        return httpx.Response(200, json={"Key": "ac-media/test.mp4"})

    st._http = httpx.Client(base_url="https://example.supabase.co/storage/v1", transport=httpx.MockTransport(flaky_handler))
    assert st.upload(clip, "users/u/test.mp4", "video/mp4") == "users/u/test.mp4"
    assert attempts == 2

    perm_attempts = 0

    def forbidden_handler(_request: httpx.Request) -> httpx.Response:
        nonlocal perm_attempts
        perm_attempts += 1
        return httpx.Response(403, text="Forbidden")

    st._http = httpx.Client(base_url="https://example.supabase.co/storage/v1", transport=httpx.MockTransport(forbidden_handler))
    with pytest.raises(StorageError) as exc:
        st.upload(clip, "users/u/test.mp4", "video/mp4")
    assert exc.value.retryable is False
    assert perm_attempts == 1


def test_main_preflight_check_reports_pass_and_fail_cleanly(monkeypatch):
    import app.main as main_mod
    from app.database import repository as repo_mod
    from app.storage import r2_client as storage_mod

    fake_jwt = _make_jwt({"role": "service_role", "ref": "vvglctljptwqbmktwyai", "exp": 4102444800})
    monkeypatch.setenv("SUPABASE_URL", "https://vvglctljptwqbmktwyai.supabase.co")
    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", fake_jwt)
    monkeypatch.setattr(main_mod, "validate", lambda: [])
    monkeypatch.setattr(main_mod, "_binary_version_line", lambda b, _f="-version": f"{b} version 7.0")
    monkeypatch.setattr(main_mod, "_yt_dlp_version", lambda: "2026.12.06")
    monkeypatch.setattr(repo_mod.repository, "probe_connection", lambda: (True, None, False))
    monkeypatch.setattr(repo_mod.repository, "count_queued_jobs", lambda: 4)
    monkeypatch.setattr(repo_mod.repository, "probe_heartbeat_table", lambda: (True, None))
    monkeypatch.setattr(storage_mod.storage, "probe", lambda: (True, None))
    assert main_mod.main(["--check"]) == 0

    monkeypatch.setattr(storage_mod.storage, "probe", lambda: (False, "HTTP 403"))
    assert main_mod.main(["--check"]) == 1
