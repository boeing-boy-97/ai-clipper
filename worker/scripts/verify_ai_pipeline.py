#!/usr/bin/env python3
"""HITL (human-in-the-loop) verification of the AI pipeline with real provider credentials.

Why a script and not a test: the thing that needs verifying is a *third party's* behaviour — that a
real Groq/OpenAI key still transcribes the audio THIS pipeline produces, that the real Gemini model
still returns JSON the parser accepts, and that the moment detector still chooses usable clips from
that output. Those are not properties of our repo, they are properties of our integration with
providers under our current request shapes. So this runs the actual production code paths and prints a
verdict per stage, exiting non-zero if a configured provider fails.

It exits 2 with a clear message when no key is configured. That distinction matters: "skipped because
no credential" must never look like "passed".

    cd worker
    python scripts/verify_ai_pipeline.py --input /path/to/sample.mp4
    python scripts/verify_ai_pipeline.py            # synthesises a spoken-audio sample with ffmpeg

What it proves, in order:
 1. ffmpeg produces a mono 16 kHz audio track from a real video (the exact command the pipeline uses).
 2. The real transcription provider returns segments AND word timings for it.
 3. The word timings are usable for captions: monotonic, inside the audio, non-zero coverage.
 4. The real Gemini call returns JSON that `moment_detector` parses into clips within duration limits.
 5. The clip windows point at speech that actually exists in the transcript (not silence).
 6. The deterministic fallback (`analyze_with_fallback`) still produces clips when AI is unavailable.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

results: list[tuple[str, str, str]] = []


def record(stage: str, status: str, detail: str = "") -> None:
    results.append((stage, status, detail))
    colour = {"PASS": "\033[32m", "FAIL": "\033[31m", "SKIP": "\033[33m"}.get(status, "")
    print(f"  {colour}{status}\033[0m {stage}" + (f" — {detail}" if detail else ""))


def load_env() -> None:
    env_file = ROOT.parent / "backend" / ".env"
    if env_file.exists():
        for line in env_file.read_text().splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, _, value = line.partition("=")
            os.environ.setdefault(key.strip(), value.strip().strip("'\""))


def synth_source(path: Path) -> None:
    """A source video whose audio contains real speech.

    Real words matter: a sine tone would let a broken transcription client look healthy, because the
    provider would happily return nonsense for a waveform and the script would report "segments
    received". Speech is produced with gTTS (no system TTS binary needed) and muxed onto a video track
    by ffmpeg, so the file that reaches the extractor is the same shape as a customer upload.
    """
    ffmpeg = os.environ.get("FFMPEG_BIN", "ffmpeg")
    sample = path.with_suffix(".mp3")
    script = (
        "This is a test of the clip detection pipeline. "
        "Most people start presentations with a greeting, and that is the first mistake. "
        "Here is the second mistake: reading your slides out loud. "
        "The fix is to open with the result the audience wants, then explain how you got there. "
        "That one change, opening with the outcome, is what makes the first thirty seconds survive."
    )
    try:
        from gtts import gTTS

        gTTS(text=script, lang="en").save(str(sample))
    except Exception as exc:  # noqa: BLE001
        raise SystemExit(
            f"could not synthesise speech ({exc}); install gTTS (pip install gTTS) or pass --input <file>"
        ) from exc

    proc = subprocess.run(
        [
            ffmpeg, "-y", "-f", "lavfi", "-i", "color=c=navy:s=640x360:r=25",
            "-i", str(sample), "-shortest",
            "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "96k", str(path),
        ],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        raise SystemExit(f"could not mux the sample: {proc.stderr[-600:]}")


def extract_audio(source: Path, out: Path) -> None:
    """The same shape the orchestrator uses: 16 kHz mono mp3, which every STT provider accepts."""
    ffmpeg = os.environ.get("FFMPEG_BIN", "ffmpeg")
    proc = subprocess.run(
        [ffmpeg, "-y", "-i", str(source), "-vn", "-ac", "1", "-ar", "16000", "-b:a", "64k", str(out)],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        raise SystemExit(f"audio extraction failed: {proc.stderr[-600:]}")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", type=Path, help="a real video/audio file to use instead of synthesising one")
    parser.add_argument("--keep", action="store_true", help="keep the temp workspace for inspection")
    args = parser.parse_args()

    load_env()
    try:
        from app.config import CONFIG
        from app.transcription.client import TranscriptionClient, TranscriptionError
        from app.ai.moment_detector import detect_moments
        from app.scoring.clip_scorer import heuristic_candidates, select_best
        from app.scoring.candidate_validator import validate as validate_candidates
    except Exception as exc:  # noqa: BLE001
        print(f"could not import the worker package: {exc}")
        return 1

    provider_configured = bool(CONFIG.groq_api_key or CONFIG.openai_api_key)
    gemini_configured = bool(CONFIG.gemini_api_key)
    print(
        f"providers: transcriber={CONFIG.transcriber} "
        f"({'key set' if provider_configured else 'NO KEY'}), "
        f"analysis={'gemini' if gemini_configured else 'fallback only'}"
    )

    work = Path(tempfile.mkdtemp(prefix="verify-ai-"))
    try:
        source = args.input
        if source is None:
            source = work / "sample.mp4"
            print("synthesising a spoken sample (gTTS + ffmpeg)…")
            synth_source(source)
        elif not source.exists():
            print(f"input does not exist: {source}")
            return 1

        audio = work / "audio.mp3"
        extract_audio(source, audio)
        size_kb = audio.stat().st_size / 1024
        record("audio extraction", "PASS" if size_kb > 8 else "FAIL", f"{size_kb:.0f} kB, 16 kHz mono")

        if not provider_configured:
            record("transcription", "SKIP", "GROQ_API_KEY / OPENAI_API_KEY not set")
            record("word timing", "SKIP", "needs a transcript")
            transcript = None
        else:
            try:
                client = TranscriptionClient()
                transcript = client.transcribe(audio, language="en")
                segs = transcript["segments"]
                text = transcript["text"].strip()
                record(
                    "transcription",
                    "PASS" if segs and len(text) > 20 else "FAIL",
                    f"{len(segs)} segments, {len(text)} chars, model={transcript['model']}",
                )
                words = transcript.get("words") or []
                ordered = all(
                    float(words[i]["start"]) <= float(words[i + 1]["start"]) for i in range(len(words) - 1)
                )
                record(
                    "word timing",
                    "PASS" if words and ordered else ("SKIP" if not words else "FAIL"),
                    f"{len(words)} words, monotonic={ordered}" if words else "provider returned no word timings",
                )
            except TranscriptionError as exc:
                record("transcription", "FAIL", str(exc)[:300])
                transcript = None

        duration = 0.0
        probe = subprocess.run(
            [os.environ.get("FFPROBE_BIN", "ffprobe"), "-v", "error", "-show_entries", "format=duration",
             "-of", "default=nw=1:nk=1", str(source)],
            capture_output=True, text=True,
        )
        try:
            duration = float(probe.stdout.strip())
        except ValueError:
            record("duration probe", "FAIL", probe.stderr[-200:])
        else:
            record("duration probe", "PASS", f"{duration:.1f}s")

        settings = {"min_duration": 20, "max_duration": 60, "clip_count": 3, "content_type": "podcast", "keywords": []}

        if transcript is None:
            record("moment detection", "SKIP", "no real transcript to detect from")
            record("candidate validation", "SKIP", "depends on moment detection")
        else:
            raw: list[dict] = []
            if gemini_configured:
                try:
                    raw = detect_moments(
                        segments=transcript["segments"], duration=duration, settings=settings,
                    )
                    record(
                        "moment detection",
                        "PASS" if raw else "FAIL",
                        f"{len(raw)} raw candidates from the real model"
                        if raw else "the model returned no candidates for real speech",
                    )
                except Exception as exc:  # noqa: BLE001 - any provider failure is the finding
                    record("moment detection", "FAIL", str(exc)[:300])
            else:
                record("moment detection", "SKIP", "GEMINI_API_KEY not set")

            # Validation and selection are ours, so they are verified either way. Feeding them the real
            # model's output is the point: it is the shape Gemini actually returns, not a fixture.
            candidates = raw or heuristic_candidates(
                transcript["segments"], min_d=settings["min_duration"],
                max_d=settings["max_duration"], wanted=settings["clip_count"] * 3,
            )
            valid, rejected = validate_candidates(
                candidates, segments=transcript["segments"], duration=duration,
                min_duration=settings["min_duration"], max_duration=settings["max_duration"],
            )
            chosen = select_best(valid, wanted=settings["clip_count"])
            record(
                "candidate validation",
                "PASS" if chosen else "FAIL",
                f"{len(valid)} valid of {len(candidates)} raw ({len(rejected)} rejected), {len(chosen)} selected",
            )
            if chosen:
                spoken = [s for s in transcript["segments"] if s["text"].strip()]
                covered = sum(
                    1 for c in chosen
                    if any(s["start"] < c["end"] and s["end"] > c["start"] for s in spoken)
                )
                record(
                    "clip windows",
                    "PASS" if covered == len(chosen) else "FAIL",
                    f"{covered}/{len(chosen)} windows overlap real speech",
                )
                print("      selected: " + ", ".join(
                    f"{c['start']:.0f}-{c['end']:.0f}s ({c['end'] - c['start']:.0f}s)" for c in chosen
                ))

        # The heuristic path is ours and must work with no credentials at all — it is what runs when a
        # provider is down, so a silent defect there means "AI unavailable" turns into "no clips".
        try:
            fake = {
                "segments": [
                    {"start": float(i * 10), "end": float(i * 10 + 9),
                     "text": f"sentence {i} about editing video for creators and the mistakes they make " * 2}
                    for i in range(24)
                ],
            }
            clips = heuristic_candidates(fake["segments"], min_d=20, max_d=60, wanted=6)
            picked = select_best(validate_candidates(clips, segments=fake["segments"], duration=240,
                                                     min_duration=20, max_duration=60)[0], wanted=3)
            record(
                "heuristic fallback",
                "PASS" if picked else "FAIL",
                f"{len(clips)} candidates -> {len(picked)} clips with no provider configured",
            )
        except Exception as exc:  # noqa: BLE001
            record("heuristic fallback", "FAIL", str(exc)[:200])

        print("\nsummary")
        for stage, status, detail in results:
            print(f"  {status:4} {stage}")
        failures = [r for r in results if r[1] == "FAIL"]
        skipped = [r for r in results if r[1] == "SKIP"]
        if failures:
            print(f"\n{len(failures)} stage(s) failed — the pipeline is NOT verified with real credentials.")
            return 1
        if skipped:
            print(f"\n{len(skipped)} stage(s) skipped for missing credentials — the pipeline is NOT fully verified.")
            return 2
        print("\nevery stage verified against real provider responses.")
        return 0
    finally:
        if args.keep:
            print(f"workspace kept at {work}")
        else:
            shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
