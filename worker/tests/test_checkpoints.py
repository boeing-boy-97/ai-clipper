"""Checkpoint ordering and resume logic.

The cost of a broken checkpoint is real money: a resumed job that forgot it had already
transcribed a two-hour video would pay for transcription twice. These tests pin the ordering
contract the orchestrator relies on.
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.pipeline import checkpoints  # noqa: E402


def test_checkpoints_are_ordered_from_cheap_to_expensive():
    assert checkpoints.CHECKPOINTS[0] == "SOURCE_READY"
    assert checkpoints.CHECKPOINTS[-1] == "PUBLISHING_QUEUED"
    # Transcription must come before analysis, which must come before rendering.
    order = checkpoints.CHECKPOINTS
    assert order.index("TRANSCRIPTION_COMPLETED") < order.index("ANALYSIS_COMPLETED")
    assert order.index("ANALYSIS_COMPLETED") < order.index("CANDIDATES_SELECTED")
    assert order.index("CANDIDATES_SELECTED") < order.index("CLIPS_RENDERED")


def test_no_checkpoint_means_run_everything():
    assert checkpoints.rank(None) == -1
    assert checkpoints.reached(None, "SOURCE_READY") is False
    assert checkpoints.reached("", "MEDIA_INSPECTED") is False


def test_reached_is_inclusive_and_monotonic():
    assert checkpoints.reached("TRANSCRIPTION_COMPLETED", "TRANSCRIPTION_COMPLETED") is True
    assert checkpoints.reached("TRANSCRIPTION_COMPLETED", "MEDIA_INSPECTED") is True
    assert checkpoints.reached("TRANSCRIPTION_COMPLETED", "CANDIDATES_SELECTED") is False


def test_unknown_checkpoint_is_not_treated_as_progress():
    # A typo or a checkpoint from a future version must never skip a real stage.
    assert checkpoints.rank("TRANSCRIPTION_COMPLETE") == -1
    assert checkpoints.reached("NONSENSE", "MEDIA_INSPECTED") is False


def test_current_picks_the_furthest_of_job_and_run():
    job = {"checkpoint": "TRANSCRIPTION_COMPLETED"}
    run = {"checkpoint": "CANDIDATES_SELECTED"}
    assert checkpoints.current(job, run) == "CANDIDATES_SELECTED"
    assert checkpoints.current(run, job) == "CANDIDATES_SELECTED"
    assert checkpoints.current(job, None) == "TRANSCRIPTION_COMPLETED"
    assert checkpoints.current({}, {}) is None


def test_save_ignores_unknown_checkpoints_and_never_raises():
    calls = []

    class FakeRepo:
        def update(self, table, match, values):
            calls.append((table, values))

    original = checkpoints.repository
    checkpoints.repository = FakeRepo()
    try:
        checkpoints.save(job_id="j1", workflow_run_id=None, checkpoint="NOT_A_STAGE")
        assert calls == []  # unknown names are rejected, not persisted

        checkpoints.save(job_id="j1", workflow_run_id="r1", checkpoint="CLIPS_RENDERED")
        tables = [c[0] for c in calls]
        assert tables == ["ac_jobs", "ac_workflow_runs"]
        assert calls[0][1] == {"checkpoint": "CLIPS_RENDERED"}
    finally:
        checkpoints.repository = original


def test_save_swallows_database_errors():
    class Boom:
        def update(self, *_a, **_k):
            raise RuntimeError("db down")

    original = checkpoints.repository
    checkpoints.repository = Boom()
    try:
        # Must not propagate: a checkpoint write failure cannot fail a healthy job.
        checkpoints.save(job_id="j1", workflow_run_id="r1", checkpoint="MEDIA_INSPECTED")
    finally:
        checkpoints.repository = original
