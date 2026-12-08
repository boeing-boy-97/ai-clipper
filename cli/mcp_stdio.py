#!/usr/bin/env python3
"""Zero-dependency Stdio transport bridge for the ClipForgeAI MCP server (`/mcp`).

Inspired by OpenShorts `mcp_stdio.py`. Lets local MCP clients that launch subprocesses
(Claude Code, Claude Desktop, Cursor, Glama) talk to any hosted or self-hosted
ClipForgeAI instance without installing any third-party SDK:

    export CLIPFORGE_API_URL="https://ai-clipper-nye3.onrender.com"
    export CLIPFORGE_API_KEY="cf_live_..."
    claude mcp add clipforgeai -- python3 cli/mcp_stdio.py

Stdout is strictly reserved for newline-delimited JSON-RPC 2.0 protocol responses;
diagnostic logs always go to stderr.
"""
from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.request

_PROTOCOL_OUT = sys.stdout
sys.stdout = sys.stderr


def _mcp_endpoint() -> str:
    raw = (os.environ.get("CLIPFORGE_API_URL") or "http://localhost:4000").strip().rstrip("/")
    if raw.lower().endswith("/api/v1"):
        raw = raw[:-7]
    if raw.lower().endswith("/mcp"):
        return raw
    return f"{raw}/mcp"


def _write(obj: dict) -> None:
    _PROTOCOL_OUT.write(json.dumps(obj, ensure_ascii=False) + "\n")
    _PROTOCOL_OUT.flush()


def _forward(payload: dict, endpoint: str, api_key: str, timeout: float = 120.0) -> dict:
    body = json.dumps(payload).encode("utf-8")
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": "clipforgeai-mcp-stdio/1.1",
    }
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    req = urllib.request.Request(endpoint, data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        raw_err = exc.read().decode("utf-8", errors="replace")[:400]
        return {
            "jsonrpc": "2.0",
            "id": payload.get("id"),
            "error": {"code": -32000, "message": f"HTTP {exc.code}: {raw_err}"},
        }
    except Exception as exc:  # noqa: BLE001
        return {
            "jsonrpc": "2.0",
            "id": payload.get("id"),
            "error": {"code": -32001, "message": f"Transport error: {exc}"},
        }


def main() -> int:
    if "--help" in sys.argv or "-h" in sys.argv:
        sys.stderr.write(
            "ClipForgeAI Stdio MCP Bridge\n"
            "Env: CLIPFORGE_API_URL (default http://localhost:4000), CLIPFORGE_API_KEY (cf_live_...)\n"
            "Usage: claude mcp add clipforgeai -- python3 cli/mcp_stdio.py\n"
        )
        return 0

    endpoint = _mcp_endpoint()
    api_key = (os.environ.get("CLIPFORGE_API_KEY") or "").strip()

    for line in sys.stdin:
        trimmed = line.strip()
        if not trimmed:
            continue
        try:
            msg = json.loads(trimmed)
        except json.JSONDecodeError as exc:
            _write({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": f"Parse error: {exc}"}})
            continue
        if not isinstance(msg, dict):
            _write({"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Invalid Request"}})
            continue
        response = _forward(msg, endpoint, api_key)
        # JSON-RPC notifications without an `id` do not expect a response
        if "id" in msg:
            _write(response)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
