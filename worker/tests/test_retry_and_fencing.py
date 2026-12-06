"""Retry/backoff and lease-fencing contracts.

These lock down the behaviour changed in the production-hardening pass. They are pure unit tests:
no network, no database, no ffmpeg.

The important property is *agreement*: the worker, the publisher and the API each decide when a
retry becomes claimable. If their backoff curves diverge, one of them claims the job early and the
other's schedule is silently meaningless — so the numbers are asserted against the same table in
`worker/tests/test_retry_and_fencing.py` and `publisher/tests/test_publisher_units.py`.
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.database.repository import backoff_seconds, humanise  # noqa: E402

# The single source of truth for the retry curve, mirrored in the other two runtimes.
EXPECTED = [(1, 15), (2, 60), (3, 240), (4, 960), (5, 1800), (9, 1800)]


def test_backoff_curve_is_capped_and_monotonic():
    for attempt, seconds in EXPECTED:
        assert backoff_seconds(attempt) == seconds, f"attempt {attempt}"


def test_backoff_never_returns_zero_or_negative():
    # A zero delay would make a failing job claimable immediately — the bug this replaced.
    assert backoff_seconds(0) >= 15
    assert backoff_seconds(-3) >= 15


def test_backoff_is_strictly_growing_until_the_cap():
    seq = [backoff_seconds(n) for n in range(1, 10)]
    assert seq == sorted(seq)
    assert seq[0] < seq[1] < seq[2]


def test_humanise_is_readable():
    assert humanise(15) == "15s"
    assert humanise(60) == "1m"
    assert humanise(240) == "4m"
    assert humanise(1800) == "30m"


# ── workflow-run bookkeeping ────────────────────────────────────────────────
def test_completing_a_job_closes_its_workflow_run():
    """A finished job must not leave its run `running` forever.

    `startRun` refuses to start while another run of the same workflow is running, so a run that is
    never closed bricks its automation permanently — the workflow looks busy on every tick and the
    Run button fails with "already running" forever.
    """
    from app.database import repository as repo_module

    calls = []

    class FakeRepo(repo_module.Repository):
        def update(self, table, match, values):  # type: ignore[override]
            calls.append((table, dict(match), dict(values)))
            return [{}]

    FakeRepo().complete_job("job-1", {"clips": 3})

    run_writes = [c for c in calls if c[0] == "ac_workflow_runs"]
    assert run_writes, "complete_job must close the workflow run"
    _, match, values = run_writes[0]
    assert match["job_id"] == "eq.job-1"
    assert match["status"] == "eq.running", "only a running run may be closed"
    assert values["status"] == "completed"


def test_a_failed_job_closes_the_run_as_failed():
    from app.database import repository as repo_module

    calls = []

    class FakeRepo(repo_module.Repository):
        def update(self, table, match, values):  # type: ignore[override]
            calls.append((table, dict(match), dict(values)))
            return [{}]

    repo = FakeRepo()
    status = repo.fail_job({"id": "job-2", "attempts": 3, "max_attempts": 3}, "media_error", "bad file")
    assert status == "failed"
    run_writes = [c for c in calls if c[0] == "ac_workflow_runs"]
    assert run_writes and run_writes[0][2]["status"] == "failed"


def test_a_retry_does_not_close_the_run():
    """A retry is not an outcome: the run must stay running so the guarded start still holds."""
    from app.database import repository as repo_module

    calls = []

    class FakeRepo(repo_module.Repository):
        def update(self, table, match, values):  # type: ignore[override]
            calls.append((table, dict(match), dict(values)))
            return [{}]

    status = FakeRepo().fail_job(
        {"id": "job-3", "attempts": 1, "max_attempts": 3}, "provider_timeout", "timed out"
    )
    assert status == "retrying"
    assert not [c for c in calls if c[0] == "ac_workflow_runs"], "a retry must leave the run open"
