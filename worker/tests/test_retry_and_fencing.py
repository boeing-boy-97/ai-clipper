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
