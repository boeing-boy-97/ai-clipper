#!/usr/bin/env python3
"""ClipForgeAI zero-dependency Python CLI for creators, CI pipelines & AI agents.

Usage:
  export CLIPFORGE_API_URL="https://ai-clipper-nye3.onrender.com"
  export CLIPFORGE_API_KEY="cf_live_..."

  python cli/clipforge.py projects
  python cli/clipforge.py jobs --status queued
  python cli/clipforge.py clips --project-id <uuid>
  python cli/clipforge.py export-captions <clip-uuid> --format srt -o clip.srt
  python cli/clipforge.py export-all <project-uuid> --out-dir ./downloads
  python cli/clipforge.py studio-titles --project-id <uuid>
  python cli/clipforge.py studio-chapters <project-uuid>
  python cli/clipforge.py retry-job <job-uuid>
  python cli/clipforge.py cancel-job <job-uuid>
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any


def _api_base(cli_url: str | None) -> str:
    raw = (cli_url or os.getenv("CLIPFORGE_API_URL") or "").strip().rstrip("/")
    if not raw:
        sys.exit("Error: set CLIPFORGE_API_URL or pass --api-url")
    return raw


def _api_key(cli_key: str | None) -> str:
    raw = (cli_key or os.getenv("CLIPFORGE_API_KEY") or "").strip()
    if not raw:
        sys.exit("Error: set CLIPFORGE_API_KEY (cf_live_...) or pass --api-key")
    return raw


def _request(
    base: str,
    key: str,
    method: str,
    path: str,
    *,
    body: dict[str, Any] | None = None,
    raw_text: bool = False,
) -> Any:
    url = f"{base}{path}"
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {
        "Authorization": f"Bearer {key}",
        "User-Agent": "ClipForgeAI-CLI/1.0",
    }
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            payload = resp.read().decode("utf-8")
            return payload if raw_text else json.loads(payload)
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")[:500]
        sys.exit(f"HTTP {exc.code} {method} {path}: {detail}")
    except urllib.error.URLError as exc:
        sys.exit(f"Network error calling {url}: {exc.reason}")


def _print_json(obj: Any) -> None:
    print(json.dumps(obj, indent=2, ensure_ascii=False))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="clipforge", description="ClipForgeAI command-line client")
    parser.add_argument("--api-url", help="Backend API origin (or CLIPFORGE_API_URL)")
    parser.add_argument("--api-key", help="Scoped cf_live_... API key (or CLIPFORGE_API_KEY)")

    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("projects", help="List projects")

    p_jobs = sub.add_parser("jobs", help="List jobs")
    p_jobs.add_argument("--status", choices=["queued", "processing", "retrying", "completed", "failed", "cancelled"])
    p_jobs.add_argument("--limit", type=int, default=25)

    p_retry = sub.add_parser("retry-job", help="Retry a failed or cancelled job")
    p_retry.add_argument("job_id")

    p_cancel = sub.add_parser("cancel-job", help="Cancel an active job")
    p_cancel.add_argument("job_id")

    p_clips = sub.add_parser("clips", help="List clips")
    p_clips.add_argument("--project-id")
    p_clips.add_argument("--status", choices=["queued", "rendering", "completed", "failed"])
    p_clips.add_argument("--limit", type=int, default=50)

    p_caps = sub.add_parser("export-captions", help="Download clip captions (srt/vtt/txt/json)")
    p_caps.add_argument("clip_id")
    p_caps.add_argument("--format", choices=["srt", "vtt", "txt", "json"], default="srt")
    p_caps.add_argument("-o", "--output", help="Write to file instead of stdout")

    p_exp = sub.add_parser("export-all", help="Fetch signed batch export manifest (and optionally download MP4s)")
    p_exp.add_argument("project_id")
    p_exp.add_argument("--out-dir", help="Optional directory to download all ready MP4 files into")

    p_titles = sub.add_parser("studio-titles", help="Generate 10 YouTube titles + thumbnail text")
    p_titles.add_argument("--project-id")
    p_titles.add_argument("--clip-id")
    p_titles.add_argument("--refine", help="Optional refinement instruction")

    p_chap = sub.add_parser("studio-chapters", help="Generate YouTube timestamped chapter markers")
    p_chap.add_argument("project_id")
    p_chap.add_argument("--max-chapters", type=int, default=10)

    args = parser.parse_args(argv)
    base = _api_base(args.api_url)
    key = _api_key(args.api_key)

    if args.cmd == "projects":
        _print_json(_request(base, key, "GET", "/api/v1/projects"))
    elif args.cmd == "jobs":
        qs = urllib.parse.urlencode({k: v for k, v in [("status", args.status), ("limit", args.limit)] if v})
        _print_json(_request(base, key, "GET", f"/api/v1/jobs?{qs}"))
    elif args.cmd == "retry-job":
        _print_json(_request(base, key, "POST", f"/api/v1/jobs/{args.job_id}/retry"))
    elif args.cmd == "cancel-job":
        _print_json(_request(base, key, "POST", f"/api/v1/jobs/{args.job_id}/cancel"))
    elif args.cmd == "clips":
        qs = urllib.parse.urlencode(
            {k: v for k, v in [("project_id", args.project_id), ("status", args.status), ("limit", args.limit)] if v}
        )
        _print_json(_request(base, key, "GET", f"/api/v1/clips?{qs}"))
    elif args.cmd == "export-captions":
        text = _request(base, key, "GET", f"/api/v1/clips/{args.clip_id}/captions?format={args.format}", raw_text=True)
        if args.output:
            Path(args.output).write_text(text, encoding="utf-8")
            print(f"Saved {args.output}")
        else:
            print(text)
    elif args.cmd == "export-all":
        res = _request(base, key, "GET", f"/api/v1/projects/{args.project_id}/clips/export")
        if not args.out_dir:
            _print_json(res)
            return 0
        out_dir = Path(args.out_dir)
        out_dir.mkdir(parents=True, exist_ok=True)
        for item in (res.get("data") or {}).get("items", []):
            dl = item.get("download_url")
            if not dl:
                continue
            fname = Path(str(item.get("filename") or f"{item['clip_id']}.mp4")).name
            dest = out_dir / fname
            urllib.request.urlretrieve(dl, dest)
            print(f"Downloaded {dest}")
    elif args.cmd == "studio-titles":
        payload = {
            k: v
            for k, v in [
                ("project_id", args.project_id),
                ("clip_id", args.clip_id),
                ("refinement_prompt", args.refine),
            ]
            if v
        }
        _print_json(_request(base, key, "POST", "/api/v1/studio/titles", body=payload))
    elif args.cmd == "studio-chapters":
        _print_json(
            _request(
                base,
                key,
                "POST",
                "/api/v1/studio/chapters",
                body={"project_id": args.project_id, "max_chapters": args.max_chapters},
            )
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
