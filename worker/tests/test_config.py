"""Worker configuration defaults.

The YouTube-download flag must agree with the backend: the API advertises
`youtube_download: true` only when YOUTUBE_DOWNLOAD_ENABLED=true, and the
worker must default to the same off-state. A deployment that never sets the
variable must not silently download YouTube media on one side while the
other reports the feature as disabled.
"""
import importlib
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import app.config as config_module  # noqa: E402


def test_youtube_download_defaults_to_disabled():
    """Without the variable, downloads are off — matching the backend default."""
    os.environ.pop("YOUTUBE_DOWNLOAD_ENABLED", None)
    importlib.reload(config_module)
    assert config_module.CONFIG.youtube_download_enabled is False


def test_youtube_download_enabled_by_explicit_env(monkeypatch):
    monkeypatch.setenv("YOUTUBE_DOWNLOAD_ENABLED", "true")
    importlib.reload(config_module)
    assert config_module.CONFIG.youtube_download_enabled is True
    monkeypatch.undo()


def test_youtube_download_accepts_common_truthy_values(monkeypatch):
    for value in ("1", "TRUE", "Yes", "on"):
        monkeypatch.setenv("YOUTUBE_DOWNLOAD_ENABLED", value)
        importlib.reload(config_module)
        assert config_module.CONFIG.youtube_download_enabled is True, value
    monkeypatch.undo()


def test_youtube_download_stays_off_for_falsy_values(monkeypatch):
    for value in ("0", "false", "no", "off", "", "maybe"):
        monkeypatch.setenv("YOUTUBE_DOWNLOAD_ENABLED", value)
        importlib.reload(config_module)
        assert config_module.CONFIG.youtube_download_enabled is False, value
    monkeypatch.undo()


def test_backend_and_worker_agree_on_default():
    """The API's default (env.ts) and this worker's default must both be off."""
    backend_default_is_off = (
        "process.env.YOUTUBE_DOWNLOAD_ENABLED ?? \"false\"" in Path(
            Path(__file__).resolve().parents[2] / "backend/src/config/env.ts"
        ).read_text()
    )
    assert backend_default_is_off, "backend must default YOUTUBE_DOWNLOAD_ENABLED to false"
    os.environ.pop("YOUTUBE_DOWNLOAD_ENABLED", None)
    importlib.reload(config_module)
    assert config_module.CONFIG.youtube_download_enabled is False
