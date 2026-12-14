"""Application configuration loaded from environment / .env.

No paths are hardcoded: every path is derived from the repository root, the
workspace directory, or an environment variable.  Relative values in the
environment are resolved against the project root.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def _load_dotenv(path: Path) -> None:
    """Minimal .env loader (KEY=VALUE). Existing environment wins."""
    if not path.is_file():
        return
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return
    for raw in lines:
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        if line.startswith("export "):
            line = line[len("export ") :].strip()
        key, _, value = line.partition("=")
        key = key.strip()
        if not key or not key.replace("_", "").isalnum():
            continue
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        # Do not override values that were already exported by the caller.
        os.environ.setdefault(key, value)


_load_dotenv(ROOT / ".env")


def _env_str(name: str, default: str) -> str:
    value = os.environ.get(name)
    return default if value is None or value.strip() == "" else value.strip()


def _env_int(name: str, default: int, minimum: int | None = None) -> int:
    raw = os.environ.get(name)
    if raw is None or raw.strip() == "":
        return default
    try:
        value = int(raw.strip())
    except ValueError as exc:
        raise RuntimeError(f"{name} must be an integer, got {raw!r}") from exc
    if minimum is not None and value < minimum:
        raise RuntimeError(f"{name} must be >= {minimum}, got {value}")
    return value


def _env_float(
    name: str,
    default: float,
    minimum: float | None = None,
    maximum: float | None = None,
) -> float:
    raw = os.environ.get(name)
    if raw is None or raw.strip() == "":
        return default
    try:
        value = float(raw.strip())
    except ValueError as exc:
        raise RuntimeError(f"{name} must be a number, got {raw!r}") from exc
    if minimum is not None and value < minimum:
        raise RuntimeError(f"{name} must be >= {minimum}, got {value}")
    if maximum is not None and value > maximum:
        raise RuntimeError(f"{name} must be <= {maximum}, got {value}")
    return value


def _env_bool(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None or raw.strip() == "":
        return default
    return raw.strip().lower() in ("1", "true", "yes", "on")


def _env_path(name: str, default: str, base: Path = ROOT) -> Path:
    raw = os.environ.get(name)
    raw = default if raw is None or raw.strip() == "" else raw.strip()
    path = Path(raw).expanduser()
    if not path.is_absolute():
        path = base / path
    return path.resolve()


def _env_float_list(name: str, default: str, cast=float) -> tuple:
    raw = os.environ.get(name, default)
    parts = [p.strip() for p in str(raw).split("|") if p.strip() != ""]
    try:
        return tuple(cast(float(p)) if cast is int else cast(p) for p in parts)
    except ValueError as exc:
        raise RuntimeError(f"{name} must contain numeric values separated by '|'") from exc


_DEFAULT_FONT_CANDIDATES = (
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
    "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf",
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
    "C:/Windows/Fonts/arialbd.ttf",
)


def detect_font() -> str | None:
    """Return a usable font file path, or None to let drawtext use fontconfig."""
    explicit = os.environ.get("FONT_FILE", "").strip()
    if explicit:
        candidate = Path(explicit).expanduser()
        if not candidate.is_absolute():
            candidate = ROOT / candidate
        return str(candidate)
    for candidate in _DEFAULT_FONT_CANDIDATES:
        if Path(candidate).is_file():
            return candidate
    return None


@dataclass(frozen=True)
class Settings:
    # Paths
    root: Path
    workspace: Path
    db_path: Path
    index_path: Path
    agents_path: Path

    # External binaries
    ffmpeg_bin: str
    ffprobe_bin: str
    ytdlp_bin: str
    font_file: str | None

    # Audio defaults (Pane 2)
    default_slow: float
    default_in_gain: float
    default_out_gain: float
    default_delays: tuple[int, ...]
    default_decays: tuple[float, ...]
    sample_rate: int
    audio_bitrate: str

    # Video defaults (Pane 3)
    video_width: int
    video_height: int
    video_fps: int
    x264_preset: str
    x264_crf: int
    max_overlays: int
    overlay_margin: int

    # Limits and timeouts (seconds)
    download_timeout: int
    ffmpeg_timeout: int
    probe_timeout: int
    max_duration_seconds: int
    max_download_filesize: str
    ffmpeg_threads: int
    nice_level: int
    max_concurrent_jobs: int

    # Rate limits
    rate_limit_enabled: bool
    rate_limit_per_minute: int
    job_create_limit_per_hour: int

    # Housekeeping
    retention_days: float
    cleanup_interval_minutes: int

    # Server
    host: str
    port: int
    trust_proxy: bool


def load_settings() -> Settings:
    workspace = _env_path("WORKSPACE_DIR", "./workspace")
    db_path = _env_path("DB_PATH", str(workspace / "jobs.db"))

    default_slow = _env_float("DEFAULT_SLOW", 0.85, 0.5, 1.0)
    in_gain = _env_float("DEFAULT_REVERB_IN_GAIN", 0.8, 0.0, 1.0)
    out_gain = _env_float("DEFAULT_REVERB_OUT_GAIN", 0.9, 0.0, 1.0)
    delays = _env_float_list("DEFAULT_REVERB_DELAYS", "1000|1800", int)
    decays = _env_float_list("DEFAULT_REVERB_DECAYS", "0.3|0.25", float)
    if not delays or len(delays) != len(decays):
        raise RuntimeError("DEFAULT_REVERB_DELAYS and DEFAULT_REVERB_DECAYS must have the same non-zero length")
    if any(not (0 <= d <= 5000) for d in delays):
        raise RuntimeError("DEFAULT_REVERB_DELAYS values must be between 0 and 5000 ms")
    if any(not (0.0 <= d <= 1.0) for d in decays):
        raise RuntimeError("DEFAULT_REVERB_DECAYS values must be between 0 and 1")

    threads = _env_int("FFMPEG_THREADS", 2, 1)
    nice_level = _env_int("NICE_LEVEL", 10, 0)

    return Settings(
        root=ROOT,
        workspace=workspace,
        db_path=db_path,
        index_path=ROOT / "app" / "static" / "index.html",
        agents_path=ROOT / "AGENTS.md",
        ffmpeg_bin=_env_str("FFMPEG_BIN", "ffmpeg"),
        ffprobe_bin=_env_str("FFPROBE_BIN", "ffprobe"),
        ytdlp_bin=_env_str("YTDLP_BIN", "yt-dlp"),
        font_file=detect_font(),
        default_slow=default_slow,
        default_in_gain=in_gain,
        default_out_gain=out_gain,
        default_delays=delays,
        default_decays=decays,
        sample_rate=_env_int("SAMPLE_RATE", 44100, 8000),
        audio_bitrate=_env_str("AUDIO_BITRATE", "192k"),
        video_width=_env_int("VIDEO_WIDTH", 1920, 16),
        video_height=_env_int("VIDEO_HEIGHT", 1080, 16),
        video_fps=_env_int("VIDEO_FPS", 30, 1),
        x264_preset=_env_str("X264_PRESET", "veryfast"),
        x264_crf=_env_int("X264_CRF", 23, 0),
        max_overlays=_env_int("MAX_OVERLAYS", 10, 1),
        overlay_margin=_env_int("OVERLAY_MARGIN", 40, 0),
        download_timeout=_env_int("DOWNLOAD_TIMEOUT", 600, 1),
        ffmpeg_timeout=_env_int("FFMPEG_TIMEOUT", 600, 1),
        probe_timeout=_env_int("PROBE_TIMEOUT", 30, 1),
        max_duration_seconds=_env_int("MAX_DURATION_SECONDS", 7200, 1),
        max_download_filesize=_env_str("MAX_DOWNLOAD_FILESIZE", "500M"),
        ffmpeg_threads=threads,
        nice_level=nice_level,
        max_concurrent_jobs=_env_int("MAX_CONCURRENT_JOBS", 1, 1),
        rate_limit_enabled=_env_bool("RATE_LIMIT_ENABLED", True),
        rate_limit_per_minute=_env_int("RATE_LIMIT_PER_MINUTE", 240, 1),
        job_create_limit_per_hour=_env_int("JOB_CREATE_LIMIT_PER_HOUR", 20, 1),
        retention_days=_env_float("RETENTION_DAYS", 7.0, 0.0),
        cleanup_interval_minutes=_env_int("CLEANUP_INTERVAL_MINUTES", 60, 1),
        host=_env_str("APP_HOST", "0.0.0.0"),
        port=_env_int("APP_PORT", 8000, 1),
        trust_proxy=_env_bool("TRUST_PROXY", False),
    )


settings = load_settings()
