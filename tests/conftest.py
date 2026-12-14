"""Test configuration: isolated workspace, no network, fake pipeline stages."""

from __future__ import annotations

import os
import pathlib
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

TEST_WORKSPACE = pathlib.Path(tempfile.mkdtemp(prefix="slowverb-tests-", dir="/tmp"))
os.environ["WORKSPACE_DIR"] = str(TEST_WORKSPACE)
os.environ["DB_PATH"] = str(TEST_WORKSPACE / "jobs.db")
os.environ["RATE_LIMIT_ENABLED"] = "false"
os.environ["RETENTION_DAYS"] = "7"
os.environ["NICE_LEVEL"] = "0"
os.environ["FFMPEG_BIN"] = "ffmpeg"
os.environ["YTDLP_BIN"] = "yt-dlp"

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app import pipeline, store  # noqa: E402
from app.main import app  # noqa: E402


@pytest.fixture(scope="session")
def client():
    with TestClient(app) as test_client:
        yield test_client


@pytest.fixture()
def fake_pipeline(monkeypatch):
    """Replace network/FFmpeg stages with tiny fake files and metadata."""

    def fake_fetch(job_id: str, url: str) -> dict:
        directory = pipeline.job_dir(job_id)
        directory.mkdir(parents=True, exist_ok=True)
        (directory / "audio.mp3").write_bytes(b"ID3\x04\x00\x00")
        (directory / "thumb.jpg").write_bytes(b"\xff\xd8\xff\xd9")
        pipeline.log(job_id, "test: fake fetch")
        return {"title": "Test Song: A/B", "duration": 20.0, "source_id": "jNQXAC9IVRw"}

    def fake_process(job_id: str, slow: float, reverb) -> float:
        directory = pipeline.job_dir(job_id)
        (directory / "processed.mp3").write_bytes(b"ID3\x04\x00\x00")
        pipeline.log(job_id, f"test: fake process slow={slow}")
        return round(20.0 / (float(slow) ** 2), 3)

    def fake_compose(job_id: str, overlays, duration: float) -> float:
        directory = pipeline.job_dir(job_id)
        (directory / "output.mp4").write_bytes(b"\x00\x00\x00\x18ftypmp42test-bytes")
        pipeline.log(job_id, "test: fake compose")
        return float(duration)

    monkeypatch.setattr(pipeline, "fetch_media", fake_fetch)
    monkeypatch.setattr(pipeline, "process_audio", fake_process)
    monkeypatch.setattr(pipeline, "compose_video", fake_compose)
    return {"fetch": fake_fetch, "process": fake_process, "compose": fake_compose}


@pytest.fixture(autouse=True)
def _ensure_db():
    store.init_db()
    yield
