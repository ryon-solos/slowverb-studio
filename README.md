# SlowVerb Studio

A local, production-ready pipeline that turns a single YouTube link into a
slowed + reverbed, static **1920×1080 H.264/AAC MP4** ready for YouTube upload.
It has two equal interfaces: a four-pane browser studio for the owner and a
small, consistent JSON API for agents. `AGENTS.md` is the complete agent guide
and is also served at `GET /guide`.

The tool never uploads or publishes anything. You review, then download.

## Four panes

1. **Fetch** — yt-dlp downloads the highest-quality thumbnail (`thumb.jpg`) and
   extracts audio to `audio.mp3`; metadata is stored.
2. **Slow + reverb** — FFmpeg applies `asetrate`/`atempo` plus `aecho` and writes
   `processed.mp3`. The result lands in **awaiting_review**, never auto-advancing.
   Re-render with different sliders as often as you like, then approve.
3. **Compose** — FFmpeg letterboxes the thumbnail to 1920×1080, adds optional
   timed `drawtext` overlays, and writes `output.mp4` with H.264/yuv420p/AAC.
4. **Preview + download** — inline streaming with HTTP Range, plus an attachment
   download with a sanitized filename. `ready_for_upload` flips to true.

## Quick start (local)

Requirements: Python 3.11+, FFmpeg/ffprobe on `PATH`, a recent yt-dlp.

```bash
cd slowverb-studio
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt -r requirements-dev.txt
cp .env.example .env
uvicorn app.main:app --host 127.0.0.1 --port 8000
```

Open <http://127.0.0.1:8000>. Check tools at <http://127.0.0.1:8000/health>.
On Debian/Ubuntu: `sudo apt install ffmpeg fonts-dejavu-core`. A current
`yt-dlp` is installed by `requirements.txt`; if YouTube changes something, upgrade
that pin (yt-dlp releases frequently).

### Docker

```bash
cd slowverb-studio
docker build -t slowverb-studio .
docker run --rm -p 8000:8000 -v slowverb-workspace:/app/workspace slowverb-studio
```

The image is `python:3.11-slim` with FFmpeg and DejaVu fonts, runs as a
non-root user, and has a `/health` healthcheck. The named volume keeps jobs
between containers. For a bind mount instead, make it writable by UID 10001:
`mkdir -p workspace && sudo chown 10001:10001 workspace`, then mount
`-v "$PWD/workspace:/app/workspace"`.

## API at a glance

Every JSON operation uses the envelope:

```json
{"ok": true, "job_id": "...", "status": "awaiting_review", "data": {},
 "error": null, "next_action": "POST /jobs/.../approve-audio"}
```

| Method + path | Purpose |
|---|---|
| `POST /jobs` | Fetch + default audio processing (Pane 1 + auto Pane 2) |
| `GET /jobs` | Recent jobs, compact summaries |
| `GET /jobs/{id}` | Full state, file paths, `ready_for_upload`, `next_action` |
| `POST /jobs/{id}/process-audio` | Re-run slow/reverb (until approved) |
| `POST /jobs/{id}/approve-audio` | Human/agent checkpoint; unlocks compose |
| `POST /jobs/{id}/compose` | Build static MP4 with optional overlays |
| `GET /jobs/{id}/preview` | Inline video, HTTP Range |
| `GET /jobs/{id}/download` | Attachment video, HTTP Range |
| `GET /jobs/{id}/audio` | Processed audio for review |
| `GET /jobs/{id}/thumbnail` | Fetched thumbnail |
| `DELETE /jobs/{id}` | Remove DB row and files |
| `GET /health` | Envelope; `data.ffmpeg` / `data.ytdlp` tool status |
| `GET /guide` | `AGENTS.md` |
| `GET /openapi.json` | OpenAPI schema |

Status machine (exact strings): `created → fetched → awaiting_review → approved
→ composing → ready`; any step may become `failed`. Failed audio processing can
retry `process-audio`; a failed compose after approval can retry `compose`.
`compose` before `approve-audio` is rejected with `409 INVALID_STATE`.

### Minimal curl example

```bash
BASE=http://localhost:8000
JOB=$(curl -s -X POST "$BASE/jobs" -H 'Content-Type: application/json' \
  -d '{"url":"https://www.youtube.com/watch?v=jNQXAC9IVRw"}' | jq -r .job_id)
curl -s "$BASE/jobs/$JOB" | jq '{status,next_action}'
curl -s -X POST "$BASE/jobs/$JOB/approve-audio" | jq .status
curl -s -X POST "$BASE/jobs/$JOB/compose" -H 'Content-Type: application/json' \
  -d '{"overlays":[{"text":"@MyChannel","preset":"bottom-right","size":36,"color":"white@0.6","start":0,"end":"duration"}]}' | jq .status
curl -L -o out.mp4 "$BASE/jobs/$JOB/download"
```

See **`AGENTS.md`** for the full six-call path, overlay schema, error table, and
rate-limit rules.

## Configuration

Copy `.env.example` to `.env` and edit. Relative paths resolve against the
project root. Environment variables override `.env`.

| Variable | Default | Notes |
|---|---|---|
| `WORKSPACE_DIR` | `./workspace` | Job folders live here |
| `DB_PATH` | `<workspace>/jobs.db` | SQLite database |
| `FFMPEG_BIN` / `FFPROBE_BIN` / `YTDLP_BIN` | `ffmpeg` / `ffprobe` / `yt-dlp` | Names or absolute paths |
| `FONT_FILE` | auto-detect DejaVu | Optional drawtext font file |
| `DEFAULT_SLOW` | `0.85` | 0.5–1.0; pitch ×slow, net tempo ×slow², duration ≈ input/slow² + echo tail |
| `DEFAULT_REVERB_*` | `0.8`, `0.9`, `1000|1800`, `0.3|0.25` | aecho in/out/delays/decays |
| `AUDIO_BITRATE` | `192k` | Processed MP3 and AAC output |
| `VIDEO_WIDTH` / `VIDEO_HEIGHT` / `VIDEO_FPS` | `1920` / `1080` / `30` | Static canvas |
| `X264_PRESET` / `X264_CRF` | `veryfast` / `23` | Encode speed/quality |
| `MAX_OVERLAYS` | `10` | Per compose request |
| `FFMPEG_THREADS` | `2` | Caps encoder threads |
| `NICE_LEVEL` | `10` | Nices FFmpeg/yt-dlp subprocesses |
| `MAX_CONCURRENT_JOBS` | `1` | Heavy-job semaphore; retry on BUSY |
| `DOWNLOAD_TIMEOUT` / `FFMPEG_TIMEOUT` / `PROBE_TIMEOUT` | `600` / `600` / `30` s | Every subprocess is capped |
| `MAX_DURATION_SECONDS` | `7200` | Reject longer sources after probe |
| `MAX_DOWNLOAD_FILESIZE` | `500M` | yt-dlp cap |
| `RETENTION_DAYS` | `7` | Delete workspaces after N days; `0` disables |
| `CLEANUP_INTERVAL_MINUTES` | `60` | Lazy cleanup check on new jobs |
| `RATE_LIMIT_ENABLED` | `true` | Per-IP in-memory limiter |
| `RATE_LIMIT_PER_MINUTE` | `240` | Non-media API requests |
| `JOB_CREATE_LIMIT_PER_HOUR` | `20` | `POST /jobs` attempts |
| `TRUST_PROXY` | `false` | Trust first `X-Forwarded-For` when behind a proxy |
| `APP_HOST` / `APP_PORT` | `0.0.0.0` / `8000` | Used by `python -m app.main` |

## Tests

```bash
source .venv/bin/activate
pytest -q
```

The suite uses an isolated temporary workspace and monkeypatches network/FFmpeg
stages, so it never downloads a video or touches your real workspace. It covers
URL/domain validation, filename sanitization, the status machine and API
checkpoint gating (compose-before-approve returns 409), and the pure FFmpeg
argument builders (including overlay escaping/textfile use).

## Architecture

```
app/main.py        FastAPI routes, envelope, Range streaming, rate limits, cleanup
app/pipeline.py    yt-dlp/FFmpeg execution, filesystem, logging, validation
app/ffmpeg_cmds.py Pure argv/filter builders (unit-tested, no side effects)
app/store.py       SQLite jobs table + compare-and-set status transitions
app/schemas.py     Pydantic request/overlay/reverb validation
app/config.py      .env + environment configuration
app/static/index.html  Four-pane vanilla-JS UI
```

Each job lives in `workspace/<job_id>/` with `thumb.jpg`, `audio.mp3`,
`processed.mp3`, `output.mp4`, and an append-only `log.txt`. Every external
command is an argv list (never `shell=True`); URLs are allowlisted to YouTube
domains; filenames are sanitized; temporary outputs are atomically renamed.

## Load, safety, and operational notes

- **Low background load:** no scheduler or queue worker. The only background-ish
  work is cleanup on startup and a throttled check during `POST /jobs`.
- **One heavy job at a time by default.** `MAX_CONCURRENT_JOBS=1` plus a
  `BoundedSemaphore` protects the machine; `FFMPEG_THREADS=2` and `NICE_LEVEL=10`
  keep encoding from saturating interactive use. Agents receive `BUSY` with a
  retry hint.
- **Checkpoint by design.** Audio processing does not auto-advance; compose is
  blocked until approval. No publishing step exists.
- **Run one uvicorn worker.** Job locks, the rate limiter, and cleanup guards are
  in-process. For multi-worker or multi-host deployments, put shared locks/rate
  limiting in front of the app.
- **No authentication is built in.** Bind to localhost or put it behind your own
  auth/reverse proxy before exposing it. Uploads/downloads are local files.
- **Rights:** only process videos you own or are authorized to use. YouTube
  terms and local copyright law still apply. The owner is responsible for the
  final upload.
- **Retention:** expired job folders are deleted; the SQLite row is removed at
  the same time. Use `DELETE /jobs/{id}` for immediate cleanup.

## License / disclaimer

Provided as-is for local use. No warranty. Downloading and republishing content
may require permission from the rights holder.
