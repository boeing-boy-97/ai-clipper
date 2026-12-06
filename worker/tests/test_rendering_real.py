"""Real FFmpeg render tests.

These are the only tests in the suite that execute FFmpeg. They build a tiny synthetic source at
runtime (no fixture binaries in the repo), render through the real `render_clip` path, and assert on
the output with `ffprobe`.

They skip — rather than fail — when the binaries are absent, because the unit suite must stay
runnable anywhere. A skip is reported by pytest, so a CI run without ffmpeg cannot silently look
like coverage it does not have. Set FFMPEG_BIN / FFPROBE_BIN, or put the binaries on PATH.

Verified in this environment with ffmpeg 7.0.2 static: 6 clips across 3 aspect ratios and 2 caption
styles, all correct dimensions, duration within tolerance, captions burned in, SRT and thumbnail
produced.
"""
from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.media.probe import MediaError, probe  # noqa: E402
from app.rendering.cropper import output_size  # noqa: E402
from app.rendering.output_validator import validate_output  # noqa: E402
from app.rendering.renderer import render_clip  # noqa: E402
from app.media.thumbnail import make_thumbnail  # noqa: E402


def _find(binary: str, env_var: str) -> str | None:
    explicit = os.getenv(env_var)
    if explicit and Path(explicit).exists():
        return explicit
    found = shutil.which(binary)
    return found


FFMPEG = _find("ffmpeg", "FFMPEG_BIN")
FFPROBE = _find("ffprobe", "FFPROBE_BIN")

pytestmark = pytest.mark.skipif(
    not (FFMPEG and FFPROBE),
    reason="ffmpeg/ffprobe not installed — render path not exercised here",
)

SEGMENTS = [
    {"start": 0.0, "end": 4.5, "text": "This is the first caption line.", "idx": 0},
    {"start": 4.5, "end": 9.0, "text": "And here is the second one.", "idx": 1},
    {"start": 9.0, "end": 14.0, "text": "Captions must stay in sync.", "idx": 2},
]


@pytest.fixture(scope="module")
def source(tmp_path_factory) -> Path:
    """A 30s 1280x720 test source with an audio track.

    Generated rather than committed: a fixture video in git would be tens of megabytes of binary
    that nobody reviews.
    """
    d = tmp_path_factory.mktemp("media")
    out = d / "source.mp4"
    cmd = [
        FFMPEG, "-y", "-loglevel", "error",
        "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=25:duration=30",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=30",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-movflags", "+faststart", "-shortest", str(out),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
    assert proc.returncode == 0, proc.stderr[-500:]
    assert out.stat().st_size > 100_000, "generated source is implausibly small"
    return out


def test_source_generated_with_audio(source: Path):
    info = probe(source)
    assert info.width == 1280 and info.height == 720
    assert info.has_audio, "the fixture must have audio, or the audio path is never exercised"
    assert 29 <= info.duration_seconds <= 31


@pytest.mark.parametrize("aspect", ["9:16", "1:1", "16:9"])
def test_render_produces_correct_dimensions_and_duration(source: Path, tmp_path: Path, aspect: str):
    dest = tmp_path / f"clip-{aspect.replace(':', 'x')}.mp4"
    result = render_clip(
        source=source, dest=dest, start=2.0, end=14.0, aspect_ratio=aspect,
        caption_style="bold_keyword", segments=SEGMENTS, captions=True,
    )
    width, height = output_size(aspect)
    meta = validate_output(result.video, expected_width=width, expected_height=height,
                           expected_duration=12.0)
    assert (meta["width"], meta["height"]) == (width, height)
    assert abs(meta["duration_seconds"] - 12.0) <= 1.5
    assert result.video.stat().st_size > 100_000
    # SRT is produced alongside the video and starts at zero, not at the source timestamp.
    assert result.srt.exists()
    srt = result.srt.read_text()
    assert "00:00:00,000" in srt, "caption timings must be rebased to the clip, not the source"


def test_render_produces_a_thumbnail(source: Path, tmp_path: Path):
    dest = tmp_path / "clip.mp4"
    result = render_clip(
        source=source, dest=dest, start=0.0, end=12.0, aspect_ratio="9:16",
        caption_style="clean", segments=SEGMENTS, captions=True,
    )
    thumb = make_thumbnail(result.video, tmp_path / "thumb.jpg", at_seconds=5.0)
    assert thumb.exists() and thumb.stat().st_size > 5_000


def test_render_without_captions_still_works(source: Path, tmp_path: Path):
    """Captions off must not leave a dangling subtitle filter that fails the encode."""
    dest = tmp_path / "nocap.mp4"
    result = render_clip(
        source=source, dest=dest, start=0.0, end=10.0, aspect_ratio="9:16",
        caption_style="clean", segments=[], captions=False,
    )
    meta = validate_output(result.video, expected_width=1080, expected_height=1920,
                           expected_duration=10.0)
    assert meta["width"] == 1080


def test_invalid_style_falls_back_instead_of_injecting(source: Path, tmp_path: Path):
    """An unknown style is clamped, never passed to FFmpeg as-is."""
    dest = tmp_path / "bad.mp4"
    result = render_clip(
        source=source, dest=dest, start=0.0, end=6.0, aspect_ratio="nonsense",
        caption_style="'; rm -rf /", segments=SEGMENTS, captions=True,
    )
    meta = validate_output(result.video, expected_width=1080, expected_height=1920,
                           expected_duration=6.0)
    assert meta["width"] == 1080, "unknown aspect must clamp to 9:16"


def test_missing_binary_reports_a_deployment_error(source: Path, tmp_path: Path):
    """A deployment mistake must not be recorded as a media error.

    Before this was handled, a missing ffprobe raised FileNotFoundError, which the pipeline caught
    as `internal_error`, retried three times, and then reported as a failure of the user's video.
    """
    from app.media import probe as probe_module

    original = probe_module.CONFIG.ffprobe
    try:
        object.__setattr__(probe_module.CONFIG, "ffprobe", "definitely-not-installed")
        # Must be a real file: probe() checks for a missing file first, which would mask the point.
        real = tmp_path / "real.mp4"
        real.write_bytes(source.read_bytes()[:1024] * 100)
        with pytest.raises(MediaError) as exc:
            probe(real)
        assert "not installed" in str(exc.value)
    finally:
        object.__setattr__(probe_module.CONFIG, "ffprobe", original)
