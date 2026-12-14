"""Media pipeline: YouTube fetch, slow+reverb processing, MP4 composition.

All subprocesses are invoked as argument lists (never through a shell), run in
the job directory, capped by a timeout, and optionally niced to keep the
machine responsive.  Each step is appended to ``workspace/<job_id>/log.txt``.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import signal
import subprocess
import unicodedata
from datetime import datetime, timezone
from pathlib import Path
from typing import Sequence
from urllib.parse import parse_qs, urlparse

from .config import settings
from .ffmpeg_cmds import (
    OverlayRender,
    ReverbSpec,
    build_compose_cmd,
    build_placeholder_thumb_cmd,
    build_process_audio_cmd,
    preset_to_xy,
)
from .schemas import ReverbParams, TextOverlay

JOB_ID_RE = re.compile(r"^[a-f0-9]{12}$")
VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
ALLOWED_HOSTS = {
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtu.be",
    "www.youtu.be",
}
_JOB_FILES = {"thumb.jpg", "audio.mp3", "processed.mp3", "output.mp4", "log.txt"}
_ANSI_RE = re.compile(r"\x1b\[[0-9;]*m")


class PipelineError(Exception):
    """A failure that is safe to expose through the JSON API."""

    def __init__(self, code: str, message: str, detail: str = "") -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.detail = detail


# ---------------------------------------------------------------------------
# URL + filename helpers
# ---------------------------------------------------------------------------


def validate_youtube_url(url: str) -> str:
    """Validate a single-video YouTube URL and return a canonical watch URL."""
    raw = (url or "").strip()
    if not raw or len(raw) > 2048:
        raise PipelineError(
            "INVALID_URL",
            "Provide a single-video URL from youtube.com or youtu.be.",
        )
    try:
        parsed = urlparse(raw)
        port = parsed.port
    except ValueError as exc:
        raise PipelineError("INVALID_URL", "The URL could not be parsed.") from exc

    if parsed.scheme.lower() not in ("http", "https"):
        raise PipelineError("INVALID_URL", "Only http(s) YouTube URLs are accepted.")
    if parsed.username or parsed.password:
        raise PipelineError("INVALID_URL", "URLs containing credentials are not accepted.")
    if port not in (None, 80, 443):
        raise PipelineError("INVALID_URL", "Unexpected port in YouTube URL.")

    host = (parsed.hostname or "").lower().rstrip(".")
    if host not in ALLOWED_HOSTS:
        raise PipelineError(
            "INVALID_URL",
            "Only youtube.com and youtu.be domains are accepted.",
        )

    video_id: str | None = None
    if host in ("youtu.be", "www.youtu.be"):
        segments = [part for part in parsed.path.split("/") if part]
        if len(segments) == 1:
            video_id = segments[0]
    else:
        path = parsed.path.rstrip("/") or "/"
        if path == "/watch":
            values = parse_qs(parsed.query).get("v") or []
            video_id = values[0] if values else None
        elif path.startswith("/shorts/"):
            video_id = path.split("/shorts/", 1)[1].split("/", 1)[0]
        elif path.startswith("/live/"):
            video_id = path.split("/live/", 1)[1].split("/", 1)[0]
        elif path.startswith("/embed/"):
            video_id = path.split("/embed/", 1)[1].split("/", 1)[0]
        elif path.startswith("/v/"):
            video_id = path.split("/v/", 1)[1].split("/", 1)[0]

    if not video_id or not VIDEO_ID_RE.fullmatch(video_id):
        raise PipelineError(
            "INVALID_URL",
            "Unsupported YouTube URL. Use https://www.youtube.com/watch?v=VIDEO_ID or https://youtu.be/VIDEO_ID.",
        )
    return f"https://www.youtube.com/watch?v={video_id}"


def sanitize_filename(title: str | None, fallback: str = "slowverb", max_len: int = 80) -> str:
    """ASCII-safe filename stem (no directory separators/control characters)."""
    text = unicodedata.normalize("NFKD", str(title or "")).encode("ascii", "ignore").decode()
    text = re.sub(r"[^A-Za-z0-9 ._-]+", "_", text)
    text = re.sub(r"_+", "_", text)
    text = re.sub(r"[ ]+", " ", text).strip(" ._-")
    if not text or text in (".", ".."):
        return fallback
    return text[:max_len].strip(" ._-") or fallback


def unicode_filename(title: str | None, fallback: str = "slowverb", max_len: int = 80) -> str:
    """Human-friendly (UTF-8) filename stem used for RFC 5987 download names."""
    text = str(title or "")
    text = re.sub(r"[\x00-\x1f\x7f\"\\/:*?<>|]+", " ", text)
    text = re.sub(r"\s+", " ", text).strip(" ._-")
    if not text:
        text = fallback
    return text[:max_len].strip(" ._-") or fallback


# ---------------------------------------------------------------------------
# Paths, logging, subprocess helpers
# ---------------------------------------------------------------------------


def job_dir(job_id: str) -> Path:
    if not JOB_ID_RE.fullmatch(job_id):
        raise ValueError("invalid job id")
    return settings.workspace / job_id


def job_file(job_id: str, name: str) -> Path:
    if name not in _JOB_FILES:
        raise ValueError("invalid job file")
    return job_dir(job_id) / name


def display_path(path: Path) -> str:
    try:
        return path.relative_to(settings.root).as_posix()
    except ValueError:
        return path.as_posix()


def file_display(job_id: str, name: str) -> str:
    return display_path(job_file(job_id, name))


def _timestamp() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def log(job_id: str, message: str) -> None:
    """Append a line to the job log. Never raises."""
    try:
        directory = job_dir(job_id)
        directory.mkdir(parents=True, exist_ok=True)
        text = " ".join(str(message).replace("\r", " ").splitlines())
        if len(text) > 2000:
            text = text[:1997] + "..."
        with (directory / "log.txt").open("a", encoding="utf-8") as handle:
            handle.write(f"{_timestamp()} {text}\n")
    except (OSError, ValueError):
        pass


def _tail(text: str, limit: int = 2000) -> str:
    cleaned = _ANSI_RE.sub("", text or "").strip()
    return cleaned[-limit:] if cleaned else ""


def _friendly_error(stderr: str, fallback: str) -> str:
    lines = [line.strip() for line in _ANSI_RE.sub("", stderr or "").splitlines() if line.strip()]
    interesting = [
        line
        for line in lines
        if re.search(r"(error|invalid|failed|no such|unable|cannot|timed out)", line, re.I)
    ]
    line = (interesting[-1] if interesting else (lines[-1] if lines else fallback))
    line = re.sub(r"^ERROR:\s*", "", line)
    return line[:300]


def resolve_binary(value: str) -> str | None:
    """Resolve an executable name/path without invoking a shell."""
    candidate = Path(value).expanduser()
    if candidate.is_absolute() or os.sep in value or (os.altsep and os.altsep in value):
        if not candidate.is_absolute():
            candidate = settings.root / candidate
        return str(candidate) if candidate.is_file() and os.access(candidate, os.X_OK) else None
    return shutil.which(value)


def binary_available(value: str) -> bool:
    return resolve_binary(value) is not None


def require_binary(value: str, code: str, label: str) -> str:
    resolved = resolve_binary(value)
    if not resolved:
        raise PipelineError(
            code,
            f"{label} is not installed or not executable (configured as {value!r}).",
        )
    return resolved


def run_command(
    args: Sequence[str],
    *,
    cwd: Path,
    timeout: int,
    step: str,
) -> subprocess.CompletedProcess:
    """Run an argv list with timeout, process-group kill, and optional nice."""
    argv = list(args)
    nice = shutil.which("nice") if settings.nice_level > 0 else None
    if nice:
        argv = [nice, "-n", str(settings.nice_level), *argv]

    env = os.environ.copy()
    env.setdefault("PYTHONIOENCODING", "utf-8")
    env["AV_LOG_FORCE_NOCOLOR"] = "1"

    try:
        process = subprocess.Popen(
            argv,
            cwd=str(cwd),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=env,
            start_new_session=True,
        )
    except (OSError, ValueError) as exc:
        raise PipelineError("BINARY_MISSING", f"Could not start {step}: {exc}") from exc

    try:
        stdout, stderr = process.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        try:
            if os.name == "posix":
                os.killpg(os.getpgid(process.pid), signal.SIGKILL)
            else:  # pragma: no cover - Linux/Docker target
                process.kill()
        except (ProcessLookupError, PermissionError):
            pass
        try:
            process.communicate(timeout=5)
        except subprocess.TimeoutExpired:  # pragma: no cover
            pass
        raise PipelineError("TIMEOUT", f"{step} exceeded its {timeout}s timeout.")
    return subprocess.CompletedProcess(argv, process.returncode, stdout, stderr)


def probe_duration(path: Path, *, cwd: Path | None = None) -> float:
    ffprobe = require_binary(settings.ffprobe_bin, "FFPROBE_MISSING", "ffprobe")
    name = path.name if cwd else str(path)
    result = run_command(
        [
            ffprobe,
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
            name,
        ],
        cwd=cwd or settings.workspace,
        timeout=settings.probe_timeout,
        step="ffprobe",
    )
    try:
        duration = float((result.stdout or "").strip().splitlines()[-1])
    except (ValueError, IndexError) as exc:
        raise PipelineError(
            "PROBE_FAILED",
            _friendly_error(result.stderr, "ffprobe could not read the media duration."),
        ) from exc
    if duration <= 0:
        raise PipelineError("PROBE_FAILED", "Media duration is zero or invalid.")
    return duration


# ---------------------------------------------------------------------------
# Pane 1: fetch
# ---------------------------------------------------------------------------


def fetch_media(job_id: str, canonical_url: str) -> dict:
    directory = job_dir(job_id)
    directory.mkdir(parents=True, exist_ok=True)
    ytdlp = require_binary(settings.ytdlp_bin, "YTDLP_MISSING", "yt-dlp")
    ffmpeg = require_binary(settings.ffmpeg_bin, "FFMPEG_MISSING", "ffmpeg")

    log(job_id, f"fetch: start url={canonical_url}")
    args = [
        ytdlp,
        "--no-playlist",
        "--no-warnings",
        "--no-progress",
        "--no-mtime",
        "--socket-timeout",
        "30",
        "--retries",
        "3",
        "--fragment-retries",
        "3",
        "--max-filesize",
        settings.max_download_filesize,
        "-f",
        "bestaudio/best",
        "-x",
        "--audio-format",
        "mp3",
        "--audio-quality",
        "192K",
        "--write-thumbnail",
        "--convert-thumbnails",
        "jpg",
        "--write-info-json",
        "-o",
        "audio.%(ext)s",
        "-o",
        "thumbnail:thumb",
        "-o",
        "infojson:meta",
        canonical_url,
    ]
    result = run_command(
        args, cwd=directory, timeout=settings.download_timeout, step="yt-dlp download"
    )
    if result.returncode != 0:
        log(job_id, f"fetch: yt-dlp exit={result.returncode} stderr={_tail(result.stderr, 1200)}")

    audio_path = directory / "audio.mp3"
    if not audio_path.is_file() or audio_path.stat().st_size == 0:
        raise PipelineError(
            "DOWNLOAD_FAILED",
            _friendly_error(
                result.stderr,
                "yt-dlp did not produce audio.mp3. Check that the video is public and available.",
            ),
            _tail(result.stderr),
        )
    if result.returncode != 0:
        log(job_id, "fetch: audio present despite nonzero yt-dlp exit; continuing")

    info: dict = {}
    info_path = directory / "meta.info.json"
    if info_path.is_file():
        try:
            info = json.loads(info_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            log(job_id, "fetch: could not parse meta.info.json; falling back to ffprobe")
        finally:
            try:
                info_path.unlink()
            except OSError:
                pass

    title = str(info.get("title") or "Untitled").strip()[:500] or "Untitled"
    duration: float | None
    try:
        duration = float(info.get("duration")) if info.get("duration") is not None else None
    except (TypeError, ValueError):
        duration = None
    if not duration or duration <= 0:
        duration = probe_duration(audio_path, cwd=directory)

    if duration > settings.max_duration_seconds:
        raise PipelineError(
            "VIDEO_TOO_LONG",
            f"Video is {duration:.0f}s; the limit is {settings.max_duration_seconds}s.",
        )

    thumb_path = directory / "thumb.jpg"
    if not thumb_path.is_file() or thumb_path.stat().st_size == 0:
        log(job_id, "fetch: thumbnail missing, generating placeholder")
        try:
            thumb_result = run_command(
                build_placeholder_thumb_cmd(
                    ffmpeg=ffmpeg,
                    output_name="thumb.jpg",
                    width=settings.video_width,
                    height=settings.video_height,
                ),
                cwd=directory,
                timeout=settings.ffmpeg_timeout,
                step="thumbnail fallback",
            )
        except PipelineError:
            raise
        if thumb_result.returncode != 0 or not thumb_path.is_file():
            log(job_id, f"fetch: thumbnail fallback failed stderr={_tail(thumb_result.stderr, 1200)}")
            raise PipelineError(
                "THUMBNAIL_FAILED",
                "No video thumbnail was available and the fallback image could not be created.",
            )

    log(job_id, f"fetch: ok title={title!r} duration={duration:.3f}s")
    return {
        "title": title,
        "duration": duration,
        "source_id": str(info.get("id") or ""),
    }


# ---------------------------------------------------------------------------
# Pane 2: slow + reverb
# ---------------------------------------------------------------------------


def reverb_spec(value: ReverbParams | dict | None) -> ReverbSpec:
    if isinstance(value, ReverbParams):
        data = value.model_dump()
    elif isinstance(value, dict) and value:
        data = value
    else:
        data = {
            "in_gain": settings.default_in_gain,
            "out_gain": settings.default_out_gain,
            "delays": list(settings.default_delays),
            "decays": list(settings.default_decays),
        }
    return ReverbSpec(
        in_gain=float(data["in_gain"]),
        out_gain=float(data["out_gain"]),
        delays=tuple(int(d) for d in data["delays"]),
        decays=tuple(float(d) for d in data["decays"]),
    )


def process_audio(job_id: str, slow: float, reverb: ReverbParams | dict | None) -> float:
    directory = job_dir(job_id)
    directory.mkdir(parents=True, exist_ok=True)
    ffmpeg = require_binary(settings.ffmpeg_bin, "FFMPEG_MISSING", "ffmpeg")
    audio_path = directory / "audio.mp3"
    if not audio_path.is_file() or audio_path.stat().st_size == 0:
        raise PipelineError("AUDIO_MISSING", "audio.mp3 is missing; re-create the job.")

    spec = reverb_spec(reverb)
    log(
        job_id,
        "process-audio: start slow={:.3f} in={} out={} delays={} decays={}".format(
            slow, spec.in_gain, spec.out_gain, list(spec.delays), list(spec.decays)
        ),
    )
    temp_path = directory / "processed.tmp.mp3"
    try:
        temp_path.unlink(missing_ok=True)
    except OSError:
        pass

    args = build_process_audio_cmd(
        ffmpeg=ffmpeg,
        input_name="audio.mp3",
        output_name="processed.tmp.mp3",
        slow=slow,
        reverb=spec,
        sample_rate=settings.sample_rate,
        audio_bitrate=settings.audio_bitrate,
        threads=1,
    )
    try:
        result = run_command(
            args, cwd=directory, timeout=settings.ffmpeg_timeout, step="audio processing"
        )
        if result.returncode != 0 or not temp_path.is_file() or temp_path.stat().st_size == 0:
            log(job_id, f"process-audio: failed stderr={_tail(result.stderr, 1600)}")
            raise PipelineError(
                "AUDIO_PROCESS_FAILED",
                _friendly_error(result.stderr, "FFmpeg failed to process the audio."),
                _tail(result.stderr),
            )
        temp_path.replace(directory / "processed.mp3")
        duration = probe_duration(directory / "processed.mp3", cwd=directory)
    finally:
        try:
            temp_path.unlink(missing_ok=True)
        except OSError:
            pass

    log(job_id, f"process-audio: ok duration={duration:.3f}s")
    return duration


# ---------------------------------------------------------------------------
# Pane 3: compose static video
# ---------------------------------------------------------------------------


def _overlay_renders(
    directory: Path,
    overlays: Sequence[TextOverlay],
    duration: float,
) -> tuple[list[OverlayRender], list[Path]]:
    for stale in directory.glob("overlay_*.txt"):
        try:
            stale.unlink()
        except OSError:
            pass
    renders: list[OverlayRender] = []
    files: list[Path] = []
    for index, overlay in enumerate(overlays):
        end = duration
        if isinstance(overlay.end, (int, float)) and not isinstance(overlay.end, bool):
            end = min(float(overlay.end), duration)
        if overlay.start >= duration or end <= overlay.start:
            raise PipelineError(
                "INVALID_OVERLAY",
                f"overlay {index} has start/end outside the {duration:.1f}s video.",
            )
        if overlay.preset:
            x_expr, y_expr = preset_to_xy(overlay.preset, settings.overlay_margin)
        else:  # pragma: no cover - schemas guarantee one of preset/x+y
            x_expr, y_expr = str(overlay.x or 0), str(overlay.y or 0)
        text_file = directory / f"overlay_{index:03d}.txt"
        text_file.write_text(overlay.text, encoding="utf-8")
        files.append(text_file)
        renders.append(
            OverlayRender(
                text_file=text_file.name,
                x_expr=x_expr,
                y_expr=y_expr,
                size=overlay.size,
                color=overlay.color,
                start=overlay.start,
                end=end,
                box=overlay.box,
                box_color=overlay.box_color,
                box_border=overlay.box_border,
            )
        )
    return renders, files


def compose_video(
    job_id: str,
    overlays: Sequence[TextOverlay],
    duration: float,
) -> float:
    directory = job_dir(job_id)
    directory.mkdir(parents=True, exist_ok=True)
    ffmpeg = require_binary(settings.ffmpeg_bin, "FFMPEG_MISSING", "ffmpeg")
    for name in ("thumb.jpg", "processed.mp3"):
        path = directory / name
        if not path.is_file() or path.stat().st_size == 0:
            raise PipelineError("FILE_MISSING", f"{name} is missing; cannot compose.")

    log(job_id, f"compose: start overlays={len(overlays)} duration={duration:.3f}s")
    temp_path = directory / "output.tmp.mp4"
    try:
        temp_path.unlink(missing_ok=True)
    except OSError:
        pass

    text_files: list[Path] = []
    try:
        renders, text_files = _overlay_renders(directory, overlays, duration)
        args = build_compose_cmd(
            ffmpeg=ffmpeg,
            image_name="thumb.jpg",
            audio_name="processed.mp3",
            output_name="output.tmp.mp4",
            overlays=renders,
            duration=duration,
            width=settings.video_width,
            height=settings.video_height,
            fps=settings.video_fps,
            x264_preset=settings.x264_preset,
            crf=settings.x264_crf,
            audio_bitrate=settings.audio_bitrate,
            threads=settings.ffmpeg_threads,
            font_file=settings.font_file,
        )
        result = run_command(
            args, cwd=directory, timeout=settings.ffmpeg_timeout, step="video composition"
        )
        if result.returncode != 0 or not temp_path.is_file() or temp_path.stat().st_size == 0:
            log(job_id, f"compose: failed stderr={_tail(result.stderr, 2000)}")
            raise PipelineError(
                "COMPOSE_FAILED",
                _friendly_error(result.stderr, "FFmpeg failed to compose the video."),
                _tail(result.stderr),
            )
        temp_path.replace(directory / "output.mp4")
        try:
            video_duration = probe_duration(directory / "output.mp4", cwd=directory)
        except PipelineError:
            video_duration = duration
            log(job_id, "compose: output probe failed; using audio duration")
    finally:
        try:
            temp_path.unlink(missing_ok=True)
        except OSError:
            pass
        for text_file in text_files:
            try:
                text_file.unlink(missing_ok=True)
            except OSError:
                pass
        # Also remove partial files if overlay validation failed mid-loop.
        for stale in directory.glob("overlay_*.txt"):
            try:
                stale.unlink(missing_ok=True)
            except OSError:
                pass

    log(job_id, f"compose: ok duration={video_duration:.3f}s")
    return video_duration


# ---------------------------------------------------------------------------
# Workspace housekeeping
# ---------------------------------------------------------------------------


def delete_job_files(job_id: str) -> bool:
    directory = job_dir(job_id)
    try:
        if directory.is_symlink():
            directory.unlink()
            return True
        if directory.exists():
            shutil.rmtree(directory)
            return True
    except OSError as exc:
        raise PipelineError("CLEANUP_FAILED", f"Could not remove job files: {exc}") from exc
    return False


def job_files_present(job_id: str) -> dict[str, bool]:
    result = {}
    for name in ("thumb.jpg", "audio.mp3", "processed.mp3", "output.mp4", "log.txt"):
        try:
            result[name] = job_file(job_id, name).is_file()
        except ValueError:  # pragma: no cover
            result[name] = False
    return result
