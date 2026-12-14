"""SlowVerb Studio — FastAPI application and JSON/agent API.

Every JSON response uses the same envelope::

    {"ok": bool, "job_id": str|null, "status": str|null, "data": {...},
     "error": null | {"code": str, "message": str}, "next_action": str}

Binary endpoints (/preview, /download, /audio, /thumbnail) support HTTP Range
requests.  /health uses the same envelope with tool availability in ``data``,
and /guide returns AGENTS.md.
"""

from __future__ import annotations

import logging
import re
import threading
import time
from collections import deque
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Literal
from urllib.parse import quote

from fastapi import Body, FastAPI, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from . import pipeline, store
from .config import settings
from .schemas import ComposeRequest, JobCreateRequest, ProcessAudioRequest, ReverbParams

logger = logging.getLogger("slowverb")

JobStatus = Literal[
    "created",
    "fetched",
    "awaiting_review",
    "approved",
    "composing",
    "ready",
    "failed",
]

PIPELINE_HTTP_STATUS = {
    "INVALID_URL": 400,
    "INVALID_OVERLAY": 400,
    "VIDEO_TOO_LONG": 422,
    "JOB_NOT_FOUND": 404,
    "FILE_NOT_FOUND": 404,
    "AUDIO_MISSING": 409,
    "FILE_MISSING": 409,
    "YTDLP_MISSING": 500,
    "FFMPEG_MISSING": 500,
    "FFPROBE_MISSING": 500,
    "BINARY_MISSING": 500,
    "DOWNLOAD_FAILED": 502,
    "THUMBNAIL_FAILED": 502,
    "AUDIO_PROCESS_FAILED": 500,
    "COMPOSE_FAILED": 500,
    "PROBE_FAILED": 500,
    "CLEANUP_FAILED": 500,
    "TIMEOUT": 504,
}

_heavy_sem = threading.BoundedSemaphore(settings.max_concurrent_jobs)
_locks: dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()


# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------


def envelope(
    *,
    ok: bool,
    job_id: str | None = None,
    status: str | None = None,
    data: dict | None = None,
    error: dict | None = None,
    next_action: str,
) -> dict:
    return {
        "ok": bool(ok),
        "job_id": job_id,
        "status": status,
        "data": data or {},
        "error": error,
        "next_action": next_action,
    }


def error_obj(code: str, message: str) -> dict:
    return {"code": code, "message": message}


def _round(value) -> float | None:
    if value is None:
        return None
    try:
        return round(float(value), 3)
    except (TypeError, ValueError):
        return None


def _get_lock(job_id: str) -> threading.Lock:
    with _locks_guard:
        lock = _locks.get(job_id)
        if lock is None:
            lock = threading.Lock()
            _locks[job_id] = lock
        return lock


def _try_job_lock(job_id: str) -> threading.Lock | None:
    lock = _get_lock(job_id)
    return lock if lock.acquire(blocking=False) else None


def _busy_body(job_id: str | None, status: str | None = None, *, compose: bool = False) -> dict:
    if job_id and compose:
        next_action = f"GET /jobs/{job_id} then retry POST /jobs/{job_id}/compose"
    elif job_id:
        next_action = f"GET /jobs/{job_id} then retry the same request"
    else:
        next_action = "Wait a few seconds, then retry POST /jobs."
    return envelope(
        ok=False,
        job_id=job_id,
        status=status,
        error=error_obj("BUSY", "Another heavy media job is running; try again shortly."),
        next_action=next_action,
    )


def _pipeline_status(exc: pipeline.PipelineError) -> int:
    return PIPELINE_HTTP_STATUS.get(exc.code, 500)


def _next_action_for(job: dict, present: dict[str, bool] | None = None) -> str:
    job_id = job["id"]
    status = job["status"]
    if status == "created":
        return f"GET /jobs/{job_id} until status is fetched or awaiting_review."
    if status == "fetched":
        return f"POST /jobs/{job_id}/process-audio"
    if status == "awaiting_review":
        return (
            f"POST /jobs/{job_id}/approve-audio (or POST /jobs/{job_id}/process-audio "
            "to change slow/reverb first)"
        )
    if status == "approved":
        return f"POST /jobs/{job_id}/compose with optional overlays"
    if status == "composing":
        return f"GET /jobs/{job_id} until status is ready"
    if status == "ready":
        return f"GET /jobs/{job_id}/download"
    if status == "failed":
        if job.get("approved_at"):
            return f"POST /jobs/{job_id}/compose to retry, or DELETE /jobs/{job_id}"
        present = present if present is not None else pipeline.job_files_present(job_id)
        if present.get("audio.mp3"):
            return f"POST /jobs/{job_id}/process-audio to retry, or DELETE /jobs/{job_id}"
        return f"DELETE /jobs/{job_id}, then POST /jobs with a valid YouTube URL"
    return "GET /guide"


def document_job(job: dict) -> dict:
    job_id = job["id"]
    present = pipeline.job_files_present(job_id)
    files = {
        "thumbnail": pipeline.file_display(job_id, "thumb.jpg") if present["thumb.jpg"] else None,
        "audio": pipeline.file_display(job_id, "audio.mp3") if present["audio.mp3"] else None,
        "processed_audio": (
            pipeline.file_display(job_id, "processed.mp3") if present["processed.mp3"] else None
        ),
        "video": pipeline.file_display(job_id, "output.mp4") if present["output.mp4"] else None,
        "log": pipeline.file_display(job_id, "log.txt") if present["log.txt"] else None,
    }
    data = {
        "url": job["url"],
        "title": job.get("title"),
        "duration": _round(job.get("duration")),
        "processed_duration": _round(job.get("processed_duration")),
        "approved": bool(job.get("approved_at")),
        "ready_for_upload": bool(present["output.mp4"]),
        "slow": job.get("slow"),
        "reverb": job.get("reverb") or {},
        "overlays": job.get("overlays") or [],
        "files": files,
        "created_at": job.get("created_at"),
        "updated_at": job.get("updated_at"),
    }
    return data


def job_envelope(job: dict) -> dict:
    present = pipeline.job_files_present(job["id"])
    failed = job["status"] == "failed"
    error = None
    if failed:
        error = error_obj(
            job.get("error_code") or "FAILED",
            job.get("error_message") or "The job failed. See log.txt.",
        )
    return envelope(
        ok=not failed,
        job_id=job["id"],
        status=job["status"],
        data=document_job(job),
        error=error,
        next_action=_next_action_for(job, present),
    )


def failure_response(
    job: dict,
    *,
    code: str,
    message: str,
    http_status: int,
) -> JSONResponse:
    present = pipeline.job_files_present(job["id"])
    return JSONResponse(
        status_code=http_status,
        content=envelope(
            ok=False,
            job_id=job["id"],
            status=job["status"],
            data=document_job(job),
            error=error_obj(code, message),
            next_action=_next_action_for(job, present),
        ),
    )


def mark_failed(job_id: str, exc: pipeline.PipelineError) -> dict | None:
    pipeline.log(job_id, f"error {exc.code}: {exc.message}")
    if exc.detail:
        pipeline.log(job_id, f"error detail: {exc.detail}")
    store.update_job(
        job_id,
        status="failed",
        error_code=exc.code,
        error_message=exc.message,
    )
    return store.get_job(job_id)


def json_error(
    code: str,
    message: str,
    *,
    http_status: int,
    job: dict | None = None,
    next_action: str | None = None,
) -> JSONResponse:
    if job is not None:
        return failure_response(job, code=code, message=message, http_status=http_status)
    return JSONResponse(
        status_code=http_status,
        content=envelope(
            ok=False,
            error=error_obj(code, message),
            next_action=next_action or "GET /guide",
        ),
    )


# Rate limiting -----------------------------------------------------------------


class SlidingWindowLimiter:
    def __init__(self, limit: int, window_seconds: float) -> None:
        self.limit = limit
        self.window = window_seconds
        self._events: dict[str, deque[float]] = {}
        self._guard = threading.Lock()

    def check(self, key: str) -> tuple[bool, int]:
        now = time.monotonic()
        cutoff = now - self.window
        with self._guard:
            events = self._events.setdefault(key, deque())
            while events and events[0] <= cutoff:
                events.popleft()
            if len(events) >= self.limit:
                retry = int(events[0] + self.window - now) + 1
                return False, max(1, retry)
            events.append(now)
            if len(self._events) > 4096:
                for stale_key in [k for k, v in self._events.items() if not v]:
                    self._events.pop(stale_key, None)
            return True, 0


_request_limiter = SlidingWindowLimiter(settings.rate_limit_per_minute, 60)
_job_create_limiter = SlidingWindowLimiter(settings.job_create_limit_per_hour, 3600)

_EXEMPT_PATHS = {"/", "/health", "/guide"}
_MEDIA_SUFFIXES = ("/preview", "/download", "/audio", "/thumbnail")


def _client_ip(request: Request) -> str:
    if settings.trust_proxy:
        forwarded = request.headers.get("x-forwarded-for", "")
        if forwarded:
            return forwarded.split(",", 1)[0].strip() or "unknown"
    return request.client.host if request.client else "unknown"


# Housekeeping ------------------------------------------------------------------


_cleanup_lock = threading.Lock()
_last_cleanup = 0.0


def run_cleanup() -> int:
    """Delete jobs whose updated_at is older than RETENTION_DAYS."""
    global _last_cleanup
    if settings.retention_days <= 0:
        _last_cleanup = time.monotonic()
        return 0
    if not _cleanup_lock.acquire(blocking=False):
        return 0
    try:
        cutoff = (
            datetime.now(timezone.utc) - timedelta(days=settings.retention_days)
        ).isoformat(timespec="seconds")
        deleted = 0
        for job in store.list_expired(cutoff):
            lock = _get_lock(job["id"])
            if not lock.acquire(blocking=False):
                continue
            try:
                pipeline.delete_job_files(job["id"])
                if store.delete_job(job["id"]):
                    deleted += 1
                    logger.info("cleanup: deleted expired job %s", job["id"])
            except pipeline.PipelineError as exc:
                logger.warning("cleanup: %s failed: %s", job["id"], exc.message)
            finally:
                lock.release()
        _last_cleanup = time.monotonic()
        return deleted
    finally:
        _cleanup_lock.release()


def maybe_cleanup() -> None:
    if time.monotonic() - _last_cleanup >= settings.cleanup_interval_minutes * 60:
        try:
            run_cleanup()
        except Exception:  # pragma: no cover - never block job creation
            logger.exception("cleanup failed")


# Binary streaming --------------------------------------------------------------


_RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")


def _iter_file(path: Path, start: int, length: int, chunk_size: int = 256 * 1024):
    with path.open("rb") as handle:
        handle.seek(start)
        remaining = length
        while remaining > 0:
            chunk = handle.read(min(chunk_size, remaining))
            if not chunk:
                break
            remaining -= len(chunk)
            yield chunk


def _download_disposition(title: str | None) -> str:
    ascii_stem = pipeline.sanitize_filename(title, fallback="slowverb")
    ascii_stem = re.sub(r"\.mp4$", "", ascii_stem, flags=re.I) or "slowverb"
    unicode_stem = pipeline.unicode_filename(title, fallback="slowverb")
    unicode_stem = re.sub(r"\.mp4$", "", unicode_stem, flags=re.I) or "slowverb"
    ascii_name = f"{ascii_stem}.mp4"
    unicode_name = f"{unicode_stem}.mp4"
    return (
        f'attachment; filename="{ascii_name}"; '
        f"filename*=UTF-8''{quote(unicode_name, safe='')}"
    )


def serve_file(
    path: Path,
    request: Request,
    *,
    media_type: str,
    disposition: str | None = None,
) -> Response:
    if not path.is_file():
        return JSONResponse(
            status_code=404,
            content=envelope(
                ok=False,
                error=error_obj("FILE_NOT_FOUND", "Requested media file does not exist."),
                next_action="GET /guide",
            ),
        )
    size = path.stat().st_size
    headers = {
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
    }
    if disposition:
        headers["Content-Disposition"] = disposition

    range_header = request.headers.get("range")
    if range_header:
        match = _RANGE_RE.fullmatch(range_header.strip())
        if not match or (not match.group(1) and not match.group(2)):
            return Response(
                status_code=416,
                headers={**headers, "Content-Range": f"bytes */{size}"},
            )
        first, last = match.group(1), match.group(2)
        if first:
            start = int(first)
            end = int(last) if last else size - 1
        else:
            suffix = int(last)
            if suffix <= 0:
                return Response(
                    status_code=416,
                    headers={**headers, "Content-Range": f"bytes */{size}"},
                )
            start = max(0, size - suffix)
            end = size - 1
        if start >= size or start > end:
            return Response(
                status_code=416,
                headers={**headers, "Content-Range": f"bytes */{size}"},
            )
        end = min(end, size - 1)
        length = end - start + 1
        headers.update(
            {
                "Content-Range": f"bytes {start}-{end}/{size}",
                "Content-Length": str(length),
            }
        )
        return StreamingResponse(
            _iter_file(path, start, length),
            status_code=206,
            media_type=media_type,
            headers=headers,
        )

    headers["Content-Length"] = str(size)
    return StreamingResponse(
        _iter_file(path, 0, size),
        media_type=media_type,
        headers=headers,
    )


# Application -------------------------------------------------------------------


@asynccontextmanager
async def lifespan(_app: FastAPI):
    settings.workspace.mkdir(parents=True, exist_ok=True)
    store.init_db()
    try:
        deleted = run_cleanup()
        if deleted:
            logger.info("startup cleanup removed %s expired jobs", deleted)
    except Exception:  # pragma: no cover - startup must not fail on cleanup
        logger.exception("startup cleanup failed")
    yield


app = FastAPI(
    title="SlowVerb Studio",
    version="1.0.0",
    summary="YouTube -> slowed + reverbed static MP4, with an agent-friendly JSON API.",
    description=(
        "Four-pane pipeline: fetch, slow+reverb review, compose, download. "
        "Read GET /guide (AGENTS.md) for the exact agent happy path. "
        "Every JSON response has {ok, job_id, status, data, error, next_action}."
    ),
    lifespan=lifespan,
)


@app.middleware("http")
async def rate_limit_and_headers(request: Request, call_next):
    path = request.url.path
    if settings.rate_limit_enabled:
        media = path.endswith(_MEDIA_SUFFIXES)
        if path not in _EXEMPT_PATHS and not path.startswith(("/docs", "/redoc", "/openapi", "/static")):
            if not media:
                allowed, retry = _request_limiter.check(_client_ip(request))
                if not allowed:
                    return JSONResponse(
                        status_code=429,
                        headers={"Retry-After": str(retry)},
                        content=envelope(
                            ok=False,
                            error=error_obj(
                                "RATE_LIMITED",
                                f"Too many requests; limit is {settings.rate_limit_per_minute}/minute.",
                            ),
                            next_action=f"Wait {retry}s, then retry the same request.",
                        ),
                    )
            if request.method == "POST" and path == "/jobs":
                allowed, retry = _job_create_limiter.check(_client_ip(request))
                if not allowed:
                    return JSONResponse(
                        status_code=429,
                        headers={"Retry-After": str(retry)},
                        content=envelope(
                            ok=False,
                            error=error_obj(
                                "RATE_LIMITED",
                                "Job creation limit reached "
                                f"({settings.job_create_limit_per_hour}/hour).",
                            ),
                            next_action=f"Wait {retry}s before POST /jobs again.",
                        ),
                    )
    response = await call_next(request)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("Referrer-Policy", "no-referrer")
    response.headers.setdefault("X-Frame-Options", "DENY")
    return response


@app.exception_handler(RequestValidationError)
async def validation_exception_handler(_request: Request, exc: RequestValidationError):
    parts = []
    for item in exc.errors()[:3]:
        location = ".".join(str(part) for part in item.get("loc", []) if part != "body")
        message = item.get("msg", "Invalid value")
        parts.append(f"{location}: {message}" if location else message)
    return JSONResponse(
        status_code=422,
        content=envelope(
            ok=False,
            error=error_obj("INVALID_PARAMS", "; ".join(parts) or "Invalid request."),
            next_action="Fix the request body (GET /openapi.json or /guide), then retry.",
        ),
    )


@app.exception_handler(StarletteHTTPException)
async def http_exception_handler(_request: Request, exc: StarletteHTTPException):
    code = {404: "NOT_FOUND", 405: "METHOD_NOT_ALLOWED"}.get(exc.status_code, "HTTP_ERROR")
    detail = exc.detail if isinstance(exc.detail, str) else "Request failed."
    return JSONResponse(
        status_code=exc.status_code,
        content=envelope(
            ok=False,
            error=error_obj(code, detail),
            next_action="GET /guide",
        ),
    )


@app.exception_handler(Exception)
async def unhandled_exception_handler(_request: Request, exc: Exception):
    logger.exception("unhandled error")
    return JSONResponse(
        status_code=500,
        content=envelope(
            ok=False,
            error=error_obj("INTERNAL", "Unexpected server error."),
            next_action="Retry once; if it persists, inspect the job log or server logs.",
        ),
    )


@app.get("/", include_in_schema=False)
def index():
    return FileResponse(settings.index_path)


@app.get("/health", tags=["system"])
def health():
    ffmpeg_ok = pipeline.binary_available(settings.ffmpeg_bin)
    ytdlp_ok = pipeline.binary_available(settings.ytdlp_bin)
    ok = bool(ffmpeg_ok and ytdlp_ok)
    missing = [
        label
        for label, available in (("ffmpeg", ffmpeg_ok), ("yt-dlp", ytdlp_ok))
        if not available
    ]
    return JSONResponse(
        status_code=200 if ok else 503,
        content=envelope(
            ok=ok,
            data={"ffmpeg": ffmpeg_ok, "ytdlp": ytdlp_ok},
            error=(
                None
                if ok
                else error_obj("TOOLS_MISSING", f"Missing or non-executable: {', '.join(missing)}.")
            ),
            next_action=(
                'POST /jobs {"url":"https://www.youtube.com/watch?v=VIDEO_ID"}'
                if ok
                else "Install FFmpeg and yt-dlp, then restart; see README."
            ),
        ),
    )


@app.get("/guide", tags=["system"])
def guide():
    return FileResponse(settings.agents_path, media_type="text/markdown; charset=utf-8")


@app.post("/jobs", tags=["jobs"], summary="Pane 1: fetch YouTube audio + thumbnail and auto-process audio")
def create_job(body: JobCreateRequest):
    try:
        canonical_url = pipeline.validate_youtube_url(body.url)
    except pipeline.PipelineError as exc:
        return json_error(
            exc.code,
            exc.message,
            http_status=400,
            next_action='POST /jobs {"url":"https://www.youtube.com/watch?v=VIDEO_ID"}',
        )

    if not _heavy_sem.acquire(blocking=False):
        return JSONResponse(status_code=503, content=_busy_body(None))
    job: dict | None = None
    job_lock: threading.Lock | None = None
    try:
        maybe_cleanup()
        job = store.create_job(canonical_url)
        # Keep DELETE/process/compose from racing the fetch + auto-process pass.
        job_lock = _get_lock(job["id"])
        job_lock.acquire()
        pipeline.log(job["id"], "job created")
        try:
            media = pipeline.fetch_media(job["id"], canonical_url)
            if not store.transition(
                job["id"],
                {"created"},
                "fetched",
                title=media["title"],
                duration=media["duration"],
                error_code=None,
                error_message=None,
            ):
                raise RuntimeError("job state changed unexpectedly during fetch")

            reverb = ReverbParams()
            processed_duration = pipeline.process_audio(
                job["id"], settings.default_slow, reverb
            )
            if not store.transition(
                job["id"],
                {"fetched"},
                "awaiting_review",
                slow=settings.default_slow,
                reverb=reverb,
                processed_duration=processed_duration,
                error_code=None,
                error_message=None,
            ):
                raise RuntimeError("job state changed unexpectedly during processing")
        except pipeline.PipelineError as exc:
            failed = mark_failed(job["id"], exc)
            if failed is None:
                return json_error("JOB_NOT_FOUND", "Job disappeared.", http_status=404)
            return failure_response(
                failed,
                code=exc.code,
                message=exc.message,
                http_status=_pipeline_status(exc),
            )
        except Exception:
            logger.exception("create_job failed for %s", job["id"])
            exc = pipeline.PipelineError("INTERNAL", "Unexpected server error during fetch.")
            failed = mark_failed(job["id"], exc)
            if failed is None:
                return json_error("INTERNAL", "Job could not be prepared.", http_status=500)
            return failure_response(
                failed, code=exc.code, message=exc.message, http_status=500
            )

        job = store.get_job(job["id"])
        if job is None:
            return json_error("JOB_NOT_FOUND", "Job disappeared.", http_status=404)
        pipeline.log(job["id"], "awaiting_review: waiting for approve-audio")
        return JSONResponse(status_code=200, content=job_envelope(job))
    finally:
        if job_lock is not None:
            job_lock.release()
        _heavy_sem.release()


@app.get("/jobs", tags=["jobs"], summary="List recent jobs (compact summaries)")
def list_jobs(
    limit: int = Query(default=20, ge=1, le=100),
    status: JobStatus | None = Query(default=None),
):
    jobs = store.list_jobs(limit=limit, status=status)
    summaries = [
        {
            "job_id": job["id"],
            "status": job["status"],
            "title": job.get("title"),
            "duration": _round(job.get("duration")),
            "ready_for_upload": pipeline.job_files_present(job["id"]).get("output.mp4", False),
            "created_at": job.get("created_at"),
        }
        for job in jobs
    ]
    return envelope(
        ok=True,
        data={"jobs": summaries, "count": len(summaries)},
        next_action=(
            "GET /jobs/{job_id} for details"
            if summaries
            else 'POST /jobs {"url":"https://www.youtube.com/watch?v=VIDEO_ID"}'
        ),
    )


@app.get("/jobs/{job_id}", tags=["jobs"], summary="Full job state + next_action")
def get_job(job_id: str):
    job = store.get_job(job_id)
    if job is None:
        return json_error(
            "JOB_NOT_FOUND",
            "No job with that id.",
            http_status=404,
            next_action="GET /jobs or POST /jobs",
        )
    return job_envelope(job)


@app.post("/jobs/{job_id}/process-audio", tags=["jobs"], summary="Pane 2: apply slow + reverb (re-runnable)")
def process_audio(job_id: str, body: ProcessAudioRequest | None = Body(default=None)):
    job = store.get_job(job_id)
    if job is None:
        return json_error("JOB_NOT_FOUND", "No job with that id.", http_status=404)
    lock = _try_job_lock(job_id)
    if lock is None:
        return JSONResponse(
            status_code=409, content=_busy_body(job_id, job["status"])
        )
    try:
        job = store.get_job(job_id)
        if job is None:
            return json_error("JOB_NOT_FOUND", "No job with that id.", http_status=404)
        current = job["status"]
        if current in ("approved", "composing", "ready"):
            return json_error(
                "INVALID_STATE",
                "Audio is already approved; use compose/download for this job.",
                http_status=409,
                job=job,
            )
        if current == "failed" and job.get("approved_at"):
            return json_error(
                "INVALID_STATE",
                "Audio was already approved; retry compose instead.",
                http_status=409,
                job=job,
            )
        if current not in ("awaiting_review", "fetched", "failed"):
            return json_error(
                "INVALID_STATE",
                f"Cannot process audio while status is {current}.",
                http_status=409,
                job=job,
            )
        present = pipeline.job_files_present(job_id)
        if not present["audio.mp3"]:
            return json_error(
                "AUDIO_MISSING",
                "audio.mp3 is missing; delete and re-create this job.",
                http_status=409,
                job=job,
            )
        if not _heavy_sem.acquire(blocking=False):
            return JSONResponse(
                status_code=503, content=_busy_body(job_id, current)
            )
        try:
            request = body or ProcessAudioRequest()
            try:
                duration = pipeline.process_audio(job_id, request.slow, request.reverb)
                if not store.transition(
                    job_id,
                    {current},
                    "awaiting_review",
                    slow=request.slow,
                    reverb=request.reverb,
                    processed_duration=duration,
                    error_code=None,
                    error_message=None,
                ):
                    raise pipeline.PipelineError(
                        "INVALID_STATE", "Job changed while processing; retry."
                    )
            except pipeline.PipelineError as exc:
                failed = mark_failed(job_id, exc)
                if failed is None:
                    return json_error("JOB_NOT_FOUND", "Job disappeared.", http_status=404)
                return failure_response(
                    failed,
                    code=exc.code,
                    message=exc.message,
                    http_status=_pipeline_status(exc),
                )
            except Exception:
                logger.exception("process-audio failed for %s", job_id)
                exc = pipeline.PipelineError("INTERNAL", "Unexpected server error during processing.")
                failed = mark_failed(job_id, exc)
                if failed is None:
                    return json_error("INTERNAL", "Job could not be processed.", http_status=500)
                return failure_response(
                    failed, code=exc.code, message=exc.message, http_status=500
                )
            job = store.get_job(job_id)
            if job is None:
                return json_error("JOB_NOT_FOUND", "Job disappeared.", http_status=404)
            pipeline.log(job_id, "process-audio: awaiting_review")
            return job_envelope(job)
        finally:
            _heavy_sem.release()
    finally:
        lock.release()


@app.post("/jobs/{job_id}/approve-audio", tags=["jobs"], summary="Pane 2 checkpoint: approve audio, unlock compose")
def approve_audio(job_id: str):
    job = store.get_job(job_id)
    if job is None:
        return json_error("JOB_NOT_FOUND", "No job with that id.", http_status=404)
    lock = _try_job_lock(job_id)
    if lock is None:
        return JSONResponse(status_code=409, content=_busy_body(job_id, job["status"]))
    try:
        job = store.get_job(job_id)
        if job is None:
            return json_error("JOB_NOT_FOUND", "No job with that id.", http_status=404)
        if job["status"] in ("approved", "composing", "ready"):
            return job_envelope(job)
        if job["status"] == "failed" and job.get("approved_at"):
            return json_error(
                "INVALID_STATE",
                "Audio is already approved, but compose failed. Retry compose.",
                http_status=409,
                job=job,
            )
        if job["status"] != "awaiting_review":
            return json_error(
                "INVALID_STATE",
                f"Cannot approve while status is {job['status']}.",
                http_status=409,
                job=job,
            )
        if not store.transition(
            job_id,
            {"awaiting_review"},
            "approved",
            approved_at=store.utc_now_iso(),
            error_code=None,
            error_message=None,
        ):
            refreshed = store.get_job(job_id)
            if refreshed is None:
                return json_error("JOB_NOT_FOUND", "Job disappeared.", http_status=404)
            return json_error(
                "INVALID_STATE",
                "Job changed before approval; refresh state.",
                http_status=409,
                job=refreshed,
            )
        job = store.get_job(job_id)
        if job is None:
            return json_error("JOB_NOT_FOUND", "Job disappeared.", http_status=404)
        pipeline.log(job_id, "approve-audio: approved")
        return job_envelope(job)
    finally:
        lock.release()


@app.post("/jobs/{job_id}/compose", tags=["jobs"], summary="Pane 3: compose static MP4 with optional text overlays")
def compose(job_id: str, body: ComposeRequest | None = Body(default=None)):
    job = store.get_job(job_id)
    if job is None:
        return json_error("JOB_NOT_FOUND", "No job with that id.", http_status=404)
    lock = _try_job_lock(job_id)
    if lock is None:
        return JSONResponse(status_code=409, content=_busy_body(job_id, job["status"], compose=True))
    try:
        job = store.get_job(job_id)
        if job is None:
            return json_error("JOB_NOT_FOUND", "No job with that id.", http_status=404)
        current = job["status"]
        if current == "ready":
            return json_error(
                "INVALID_STATE",
                "Job is already ready; download it or delete and create a new job.",
                http_status=409,
                job=job,
            )
        if current == "composing":
            return json_error(
                "INVALID_STATE",
                "Composition is already running; poll GET /jobs/{id}.",
                http_status=409,
                job=job,
            )
        if current == "awaiting_review" or (current == "failed" and not job.get("approved_at")):
            return json_error(
                "INVALID_STATE",
                "Audio must be approved before composing.",
                http_status=409,
                job=job,
            )
        if current not in ("approved", "failed"):
            return json_error(
                "INVALID_STATE",
                f"Cannot compose while status is {current}.",
                http_status=409,
                job=job,
            )
        present = pipeline.job_files_present(job_id)
        if not (present["thumb.jpg"] and present["processed.mp3"]):
            return json_error(
                "FILE_MISSING",
                "Thumbnail or processed audio is missing; recreate the job.",
                http_status=409,
                job=job,
            )
        duration = job.get("processed_duration")
        if not duration:
            try:
                duration = pipeline.probe_duration(
                    pipeline.job_file(job_id, "processed.mp3"), cwd=pipeline.job_dir(job_id)
                )
            except pipeline.PipelineError as exc:
                failed = mark_failed(job_id, exc)
                if failed is None:
                    return json_error("JOB_NOT_FOUND", "Job disappeared.", http_status=404)
                return failure_response(
                    failed, code=exc.code, message=exc.message, http_status=_pipeline_status(exc)
                )

        request = body or ComposeRequest()
        for index, overlay in enumerate(request.overlays):
            if overlay.start >= float(duration):
                return json_error(
                    "INVALID_OVERLAY",
                    f"overlay {index} starts at {overlay.start}s but the video is {float(duration):.1f}s.",
                    http_status=400,
                    job=job,
                    next_action=(
                        f"POST /jobs/{job_id}/compose with all overlay start values < {float(duration):.1f}"
                    ),
                )

        if not _heavy_sem.acquire(blocking=False):
            return JSONResponse(status_code=503, content=_busy_body(job_id, current, compose=True))
        try:
            if not store.transition(job_id, {current}, "composing"):
                refreshed = store.get_job(job_id)
                if refreshed is None:
                    return json_error("JOB_NOT_FOUND", "Job disappeared.", http_status=404)
                return json_error(
                    "INVALID_STATE",
                    "Job changed before compose; refresh state.",
                    http_status=409,
                    job=refreshed,
                )
            try:
                pipeline.compose_video(job_id, request.overlays, float(duration))
            except pipeline.PipelineError as exc:
                failed = mark_failed(job_id, exc)
                if failed is None:
                    return json_error("JOB_NOT_FOUND", "Job disappeared.", http_status=404)
                return failure_response(
                    failed,
                    code=exc.code,
                    message=exc.message,
                    http_status=_pipeline_status(exc),
                )
            except Exception:
                logger.exception("compose failed for %s", job_id)
                exc = pipeline.PipelineError("INTERNAL", "Unexpected server error during compose.")
                failed = mark_failed(job_id, exc)
                if failed is None:
                    return json_error("INTERNAL", "Job could not be composed.", http_status=500)
                return failure_response(
                    failed, code=exc.code, message=exc.message, http_status=500
                )
            overlays_json = [overlay.model_dump() for overlay in request.overlays]
            if not store.transition(
                job_id,
                {"composing"},
                "ready",
                overlays=overlays_json,
                error_code=None,
                error_message=None,
            ):
                # The output file is complete and this job's lock is held. Never
                # leave a successfully composed job stuck in ``composing``.
                pipeline.log(job_id, "compose: ready transition lost; forcing ready state")
                if not store.update_job(
                    job_id,
                    status="ready",
                    overlays=overlays_json,
                    error_code=None,
                    error_message=None,
                ):
                    raise RuntimeError("job disappeared after compose")
            job = store.get_job(job_id)
            if job is None:
                return json_error("JOB_NOT_FOUND", "Job disappeared.", http_status=404)
            pipeline.log(job_id, "compose: ready_for_upload=true")
            return job_envelope(job)
        finally:
            _heavy_sem.release()
    finally:
        lock.release()


@app.get("/jobs/{job_id}/preview", tags=["media"], summary="Stream output.mp4 inline (Range supported)")
def preview(job_id: str, request: Request):
    job = store.get_job(job_id)
    if job is None:
        return json_error("JOB_NOT_FOUND", "No job with that id.", http_status=404)
    path = pipeline.job_file(job_id, "output.mp4")
    if not path.is_file():
        return json_error(
            "FILE_NOT_FOUND",
            "output.mp4 does not exist yet.",
            http_status=404,
            job=job,
        )
    disposition = None
    if job.get("title"):
        ascii_stem = pipeline.sanitize_filename(job["title"], fallback="slowverb")
        disposition = f'inline; filename="{ascii_stem}.mp4"'
    return serve_file(path, request, media_type="video/mp4", disposition=disposition)


@app.get("/jobs/{job_id}/download", tags=["media"], summary="Download output.mp4 as an attachment")
def download(job_id: str, request: Request):
    job = store.get_job(job_id)
    if job is None:
        return json_error("JOB_NOT_FOUND", "No job with that id.", http_status=404)
    path = pipeline.job_file(job_id, "output.mp4")
    if not path.is_file():
        return json_error(
            "FILE_NOT_FOUND",
            "output.mp4 does not exist yet.",
            http_status=404,
            job=job,
        )
    return serve_file(
        path,
        request,
        media_type="video/mp4",
        disposition=_download_disposition(job.get("title")),
    )


@app.get("/jobs/{job_id}/audio", tags=["media"], summary="Stream processed (or source) audio for review")
def audio(job_id: str, request: Request):
    job = store.get_job(job_id)
    if job is None:
        return json_error("JOB_NOT_FOUND", "No job with that id.", http_status=404)
    for name in ("processed.mp3", "audio.mp3"):
        path = pipeline.job_file(job_id, name)
        if path.is_file():
            return serve_file(path, request, media_type="audio/mpeg")
    return json_error(
        "FILE_NOT_FOUND", "No audio is available for this job.", http_status=404, job=job
    )


@app.get("/jobs/{job_id}/thumbnail", tags=["media"], summary="Serve the fetched thumbnail")
def thumbnail(job_id: str, request: Request):
    job = store.get_job(job_id)
    if job is None:
        return json_error("JOB_NOT_FOUND", "No job with that id.", http_status=404)
    path = pipeline.job_file(job_id, "thumb.jpg")
    if not path.is_file():
        return json_error(
            "FILE_NOT_FOUND", "thumb.jpg does not exist yet.", http_status=404, job=job
        )
    return serve_file(path, request, media_type="image/jpeg")


@app.delete("/jobs/{job_id}", tags=["jobs"], summary="Delete a job and its workspace files")
def delete_job(job_id: str):
    job = store.get_job(job_id)
    if job is None:
        return json_error("JOB_NOT_FOUND", "No job with that id.", http_status=404)
    lock = _try_job_lock(job_id)
    if lock is None:
        return JSONResponse(status_code=409, content=_busy_body(job_id, job["status"]))
    try:
        try:
            pipeline.delete_job_files(job_id)
        except pipeline.PipelineError as exc:
            return json_error(
                exc.code, exc.message, http_status=_pipeline_status(exc), job=job
            )
        if not store.delete_job(job_id):
            return json_error("JOB_NOT_FOUND", "No job with that id.", http_status=404)
        return envelope(
            ok=True,
            job_id=job_id,
            status=None,
            data={"deleted": True},
            next_action="POST /jobs with a YouTube URL, or GET /jobs",
        )
    finally:
        lock.release()


if __name__ == "__main__":  # pragma: no cover
    import uvicorn

    uvicorn.run("app.main:app", host=settings.host, port=settings.port)
