"""SQLite job state store.

One short-lived connection per operation keeps the store thread-safe without a
global connection pool.  Status changes use a compare-and-set UPDATE so two
requests can never approve or compose the same job concurrently (the per-job
locks in ``main.py`` add a second guard).
"""

from __future__ import annotations

import json
import secrets
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Iterable

from .config import settings

JOB_STATUSES = (
    "created",
    "fetched",
    "awaiting_review",
    "approved",
    "composing",
    "ready",
    "failed",
)

# Canonical state machine.  ``failed`` may be re-entered for retries: audio
# processing can go back to awaiting_review, and a failed compose can retry.
ALLOWED_TRANSITIONS: dict[str, set[str]] = {
    "created": {"fetched", "failed"},
    "fetched": {"awaiting_review", "failed"},
    "awaiting_review": {"awaiting_review", "approved", "failed"},
    "approved": {"composing", "failed"},
    "composing": {"ready", "failed"},
    "ready": {"failed"},
    "failed": {"failed", "awaiting_review", "composing"},
}

_FIELDS = {
    "status",
    "title",
    "duration",
    "processed_duration",
    "slow",
    "reverb",
    "overlays",
    "error_code",
    "error_message",
    "approved_at",
}

_SCHEMA = """
CREATE TABLE IF NOT EXISTS jobs (
    id                 TEXT PRIMARY KEY,
    url                TEXT NOT NULL,
    status             TEXT NOT NULL,
    title              TEXT,
    duration           REAL,
    processed_duration REAL,
    slow               REAL,
    reverb             TEXT,
    overlays           TEXT,
    error_code         TEXT,
    error_message      TEXT,
    approved_at        TEXT,
    created_at         TEXT NOT NULL,
    updated_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_created_at ON jobs(created_at);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
"""


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


@contextmanager
def _connect():
    conn = sqlite3.connect(settings.db_path, timeout=30.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 30000")
    try:
        yield conn
        conn.commit()
    finally:
        conn.close()


def init_db() -> None:
    settings.db_path.parent.mkdir(parents=True, exist_ok=True)
    with _connect() as conn:
        conn.execute("PRAGMA journal_mode = WAL")
        conn.execute("PRAGMA synchronous = NORMAL")
        conn.executescript(_SCHEMA)


def can_transition(from_status: str, to_status: str) -> bool:
    return to_status in ALLOWED_TRANSITIONS.get(from_status, set())


def _encode(field: str, value):
    if field == "reverb":
        if hasattr(value, "model_dump"):
            value = value.model_dump()
        if value is not None and not isinstance(value, str):
            return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    if field in ("overlays",):
        if hasattr(value, "model_dump"):
            value = value.model_dump()
        if value is not None and not isinstance(value, str):
            return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    return value


def _decode_row(row: sqlite3.Row) -> dict:
    item = dict(row)
    for field, fallback in (("reverb", {}), ("overlays", [])):
        raw = item.get(field)
        if isinstance(raw, str):
            try:
                item[field] = json.loads(raw)
            except (ValueError, TypeError):
                item[field] = fallback
        elif raw is None:
            item[field] = fallback
    return item


def _new_job_id(conn: sqlite3.Connection) -> str:
    for _ in range(20):
        candidate = secrets.token_hex(6)
        exists = conn.execute("SELECT 1 FROM jobs WHERE id = ?", (candidate,)).fetchone()
        if not exists:
            return candidate
    raise RuntimeError("could not allocate a unique job id")


def create_job(url: str) -> dict:
    now = utc_now_iso()
    default_reverb = {
        "reverb": settings.reverb,
        "bass": settings.bass,
    }
    with _connect() as conn:
        job_id = _new_job_id(conn)
        conn.execute(
            """
            INSERT INTO jobs (id, url, status, slow, reverb, overlays,
                              created_at, updated_at)
            VALUES (?, ?, 'created', ?, ?, '[]', ?, ?)
            """,
            (
                job_id,
                url,
                settings.default_slow,
                json.dumps(default_reverb, separators=(",", ":")),
                now,
                now,
            ),
        )
        row = conn.execute("SELECT * FROM jobs WHERE id = ?", (job_id,)).fetchone()
    return _decode_row(row)


def get_job(job_id: str) -> dict | None:
    with _connect() as conn:
        row = conn.execute("SELECT * FROM jobs WHERE id = ?", (job_id,)).fetchone()
    return _decode_row(row) if row else None


def update_job(job_id: str, **fields) -> bool:
    unknown = set(fields) - _FIELDS
    if unknown:
        raise ValueError(f"unknown job fields: {sorted(unknown)}")
    if "status" in fields and fields["status"] not in JOB_STATUSES:
        raise ValueError(f"invalid status: {fields['status']}")
    fields["updated_at"] = utc_now_iso()
    assignments = ", ".join(f"{key} = ?" for key in fields)
    values = [_encode(key, value) for key, value in fields.items()]
    values.append(job_id)
    with _connect() as conn:
        cursor = conn.execute(f"UPDATE jobs SET {assignments} WHERE id = ?", values)
    return cursor.rowcount == 1


def transition(
    job_id: str,
    from_statuses: Iterable[str],
    to_status: str,
    **fields,
) -> bool:
    """Atomically change status only if the current status is allowed."""
    if to_status not in JOB_STATUSES:
        raise ValueError(f"invalid status: {to_status}")
    sources = tuple(dict.fromkeys(from_statuses))
    if not sources or any(not can_transition(src, to_status) for src in sources):
        raise ValueError(f"illegal transition(s) {sources} -> {to_status}")
    unknown = set(fields) - _FIELDS - {"status"}
    if unknown:
        raise ValueError(f"unknown job fields: {sorted(unknown)}")

    fields["status"] = to_status
    fields["updated_at"] = utc_now_iso()
    assignments = ", ".join(f"{key} = ?" for key in fields)
    set_values = [_encode(key, value) for key, value in fields.items()]
    placeholders = ",".join("?" for _ in sources)
    with _connect() as conn:
        cursor = conn.execute(
            f"UPDATE jobs SET {assignments} WHERE id = ? AND status IN ({placeholders})",
            [*set_values, job_id, *sources],
        )
    return cursor.rowcount == 1


def list_jobs(limit: int = 20, status: str | None = None) -> list[dict]:
    limit = max(1, min(int(limit), 100))
    sql = "SELECT * FROM jobs"
    params: list = []
    if status:
        sql += " WHERE status = ?"
        params.append(status)
    sql += " ORDER BY created_at DESC LIMIT ?"
    params.append(limit)
    with _connect() as conn:
        rows = conn.execute(sql, params).fetchall()
    return [_decode_row(row) for row in rows]


def list_expired(cutoff_iso: str) -> list[dict]:
    with _connect() as conn:
        rows = conn.execute(
            "SELECT * FROM jobs WHERE updated_at < ? ORDER BY updated_at ASC",
            (cutoff_iso,),
        ).fetchall()
    return [_decode_row(row) for row in rows]


def delete_job(job_id: str) -> bool:
    with _connect() as conn:
        cursor = conn.execute("DELETE FROM jobs WHERE id = ?", (job_id,))
    return cursor.rowcount == 1


def count_jobs() -> int:
    with _connect() as conn:
        row = conn.execute("SELECT COUNT(*) AS n FROM jobs").fetchone()
    return int(row["n"])
