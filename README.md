# SlowVerb Studio

Turn a single YouTube link into a static **1920×1080 H.264/AAC MP4** with
slowed + reverbed audio and optional timed text overlays. It has two equal
interfaces: a four-pane browser studio for the owner and a small, consistent
JSON API for agents. `AGENTS.md` is the complete agent guide and is also served
at `GET /guide`.

The production app runs entirely on **Netlify**: the UI is static, the API is a
Netlify Server Node.js app, job state and media live in **Netlify Blobs**, and
FFmpeg/yt-dlp run in the server's writable `/tmp`. There is no separate host,
database, or always-on worker to maintain.

The tool never uploads or publishes anything. You review, then download.

## Live site

- URL: <https://immtexaudios.netlify.app>
- Netlify project: `immtexaudios`
- Repository: <https://github.com/ryon-solos/slowverb-studio> (branch `main`)
- Access: private, protected by Netlify team SSO

## Deploy workflow

The site is connected to the GitHub repository. **Push to `main` and Netlify
builds and deploys automatically.** No local process needs to stay running.

```bash
git add .
git commit -m "Describe the change"
git push origin main
```

`netlify.toml` supplies the build command (`node scripts/build-netlify.mjs`),
the publish directory (`dist`), Node 24, and the server's `includedFiles`. The
build:

1. copies the four-pane UI to `dist/`,
2. stages `AGENTS.md`, `openapi.json`, and the DejaVu font in
   `netlify/server/assets/`,
3. downloads pinned FFmpeg 5.1.1 (with `drawtext`) and yt-dlp into
   `netlify/server/bin/`,
4. verifies the binaries and configures them for the server bundle.

Both binaries are gitignored. They are fetched during the Netlify build, so a
fresh clone stays small. If Netlify's build cache misses, the download adds a
minute or two to the deploy.

To use a different binary release, set `FFMPEG_URL`, `YTDLP_VERSION`, or
`YTDLP_URL` in the build environment. If a pinned version ever disappears,
update `scripts/build-netlify.mjs`.

### First-time setup for a new site

1. Import `ryon-solos/slowverb-studio` in Netlify.
2. Let `netlify.toml` provide the build settings; do not override them in the UI.
3. Enable **Team SSO** (or Password protection) under project access settings.
4. Push to `main`.

Optional environment variables can be set in **Project configuration →
Environment variables** with the **Functions** scope. They are read at runtime.

## How it works

```
netlify/server/index.mjs        Fetch handler: routing, envelopes, media, limits
netlify/server/lib/jobs.mjs     Job state machine, single-job slot, background runners
netlify/server/lib/pipeline.mjs yt-dlp / FFmpeg execution and Blobs sync
netlify/server/lib/storage.mjs  Netlify Blobs adapter (local directory in dev)
netlify/server/lib/overlays.mjs Overlay validation and pure FFmpeg argv builders
netlify/server/lib/process.mjs  Child-process helpers and duration probing
netlify/server/lib/config.mjs   Runtime config and binary bootstrap
scripts/build-netlify.mjs       Static UI + binary/asset build
app/                            Original Python/FastAPI reference implementation
```

Each request has 20 seconds to send status and headers, so heavy work is
asynchronous. `POST /jobs`, `POST /jobs/{id}/process-audio`, and
`POST /jobs/{id}/compose` persist a state change and return immediately;
processing continues through the Netlify Server `context.waitUntil()`. The UI
and API poll `GET /jobs/{id}` through the documented statuses:

```
created → fetched → awaiting_review → approved → composing → ready
```

Any step may become `failed`. The audio checkpoint is mandatory: compose before
approval returns `409 INVALID_STATE`.

Job JSON and `thumb.jpg`, `audio.mp3`, `processed.mp3`, and `output.mp4` are
stored in the `slowverb` Blobs store. Active FFmpeg work uses `/tmp/slowverb/`,
which is per-instance and ephemeral; files are copied to Blobs when complete.
A stale non-terminal job is marked `failed` after 15 minutes, and jobs older
than `RETENTION_DAYS` (7 by default) are removed lazily when the app is used.

### Four panes

1. **Fetch** — yt-dlp downloads the best thumbnail and extracts audio; metadata
   is stored.
2. **Slow + reverb** — FFmpeg applies `asetrate`/`atempo` plus `aecho` and writes
   `processed.mp3`. The result lands in **awaiting_review**, never
   auto-advancing. Re-render with different sliders, then approve.
3. **Compose** — FFmpeg letterboxes the thumbnail to 1920×1080, adds optional
   timed `drawtext` overlays, and writes `output.mp4` with H.264/yuv420p/AAC.
4. **Preview + download** — inline playback with HTTP Range, plus an attachment
   download with a sanitized filename. `ready_for_upload` flips to true.

## Local development

Install Node 24+, then:

```bash
cd slowverb-studio
npm install
npm run build
npx netlify-cli@latest dev
```

Open the URL the CLI prints (usually <http://localhost:8888>). This runs the
real Netlify Server engine and local Blobs, so the API, `waitUntil()` behavior,
and static routing match production closely. The first request after a change
to `netlify/server/` restarts the server.

There is also a dependency-free harness that skips Netlify Blobs:

```bash
npm run dev:local     # http://127.0.0.1:8787, local files in /tmp/slowverb-local-store
```

Useful checks:

```bash
curl http://127.0.0.1:8787/health
curl http://127.0.0.1:8787/jobs
```

The Python reference app is still present and documented below. It is not used
by the hosted site; changing it does not change production behavior.

## API at a glance

Every JSON operation uses the envelope:

```json
{"ok": true, "job_id": "...", "status": "awaiting_review", "data": {},
 "error": null, "next_action": "POST /jobs/.../approve-audio"}
```

| Method + path | Purpose |
|---|---|
| `POST /jobs` | Start fetch + default audio processing (returns `created`) |
| `GET /jobs` | Recent jobs, compact summaries |
| `GET /jobs/{id}` | Full state, file paths, `ready_for_upload`, `next_action` |
| `POST /jobs/{id}/process-audio` | Re-run slow/reverb before approval |
| `POST /jobs/{id}/approve-audio` | Checkpoint; unlocks compose |
| `POST /jobs/{id}/compose` | Build static MP4 with optional overlays |
| `GET /jobs/{id}/preview` | Inline video, HTTP Range |
| `GET /jobs/{id}/download` | Attachment video, HTTP Range |
| `GET /jobs/{id}/audio` | Processed audio for review |
| `GET /jobs/{id}/thumbnail` | Fetched thumbnail |
| `DELETE /jobs/{id}` | Remove job metadata and media |
| `GET /health` | Envelope; `data.ffmpeg` / `data.ytdlp` tool status |
| `GET /guide` | `AGENTS.md` |
| `GET /openapi.json` | OpenAPI schema |

### Minimal curl example (hosted)

Because the production site is private behind team SSO, an unattended client
needs an authenticated Netlify session. The browser UI handles that
automatically. For local API work, use `npm run dev:local` or the Python app.

```bash
BASE=http://localhost:8787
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

## Hosted configuration

Set these in Netlify with the default **Builds, Functions, and Runtime** scopes;
they are optional unless noted. Defaults live in
`netlify/server/lib/config.mjs`.

| Variable | Default | Notes |
|---|---|---|
| `YTDLP_COOKIES_B64` | unset | Base64 of a Netscape `cookies.txt`; required when YouTube challenges the datacenter IP |
| `YTDLP_PROXY` | unset | Proxy URL for yt-dlp, e.g. a residential proxy; alternative to cookies |
| `YTDLP_EXTRACTOR_ARGS` | unset | Raw value passed to yt-dlp `--extractor-args` (advanced) |
| `YTDLP_USER_AGENT` | unset | Override yt-dlp's user agent |
| `FFMPEG_BIN` / `YTDLP_BIN` | bundled | Optional executable overrides; not needed on Netlify |
| `DEFAULT_SLOW` | `0.85` | 0.5–1.0; pitch ×slow, net tempo ×slow² |
| `DEFAULT_REVERB_*` | `0.8`, `0.9`, `1000|1800`, `0.3|0.25` | aecho in/out/delays/decays |
| `AUDIO_BITRATE` | `192k` | Processed MP3 and AAC output |
| `VIDEO_WIDTH` / `VIDEO_HEIGHT` / `VIDEO_FPS` | `1920` / `1080` / `30` | Static canvas |
| `X264_PRESET` / `X264_CRF` | `veryfast` / `23` | Encode speed/quality |
| `MAX_OVERLAYS` | `10` | Per compose request |
| `FFMPEG_THREADS` | `2` | Caps encoder threads |
| `MAX_DURATION_SECONDS` | `600` | Reject longer sources after metadata probe |
| `DOWNLOAD_TIMEOUT` / `FFMPEG_TIMEOUT` | `600` / `600` s | Every subprocess is capped |
| `RETENTION_DAYS` | `7` | Lazily delete older jobs; `0` disables |
| `SAMPLE_RATE` | `44100` | Audio pipeline rate |

`FFMPEG_TIMEOUT` and `DOWNLOAD_TIMEOUT` must stay below the time a background
task can realistically finish. Netlify gives in-progress background work 90
seconds to drain when an instance is replaced or a deploy rolls out.

### Operational limits

- The current plan runs a single `small` server: 1 GB RAM, 1 shared vCPU, and
  512 MB of disk for `/tmp`.
- One heavy job runs at a time per instance. Concurrent requests receive
  `503 BUSY` (or `409 BUSY` for the same job) and a retry hint.
- A 512 MB `/tmp` is the practical ceiling for temporary source/output files.
  Long 1080p jobs should use `MAX_DURATION_SECONDS` conservatively.
- In-memory state (rate limits, the active-job slot, caches) resets when the
  instance stops. Job state and media survive in Blobs; stale jobs are recovered
  as `failed` on access.
- Netlify Server is in Early Access; check its limits and pricing before relying
  on it for critical work.
- The app is private. API clients need Netlify SSO authentication; there is no
  separate application login.

### YouTube reliability

YouTube challenges anonymous requests from datacenter IPs with “Sign in to
confirm you're not a bot.” Netlify's `cmh` and `fra` egress ranges are both
affected, and every yt-dlp player client fails without a session. The fix is a
signed-in cookie jar in `YTDLP_COOKIES_B64` (or a residential proxy in
`YTDLP_PROXY`).

Use a dedicated Google account for the session. Export only `youtube.com`
cookies, set the secret, and redeploy:

```bash
# 1. Export the browser jar (Chrome profile "Default" shown).
./netlify/server/bin/yt-dlp --cookies-from-browser chrome:Default \
  --cookies /tmp/yt-all.txt --skip-download --simulate \
  'https://www.youtube.com/watch?v=jNQXAC9IVRw'

# 2. Keep only youtube.com rows, base64, and set the Netlify secret.
python3 - <<'PY'
src, out = "/tmp/yt-all.txt", "/tmp/yt-youtube.txt"
keep = []
for line in open(src, encoding="utf-8", errors="replace"):
    if line.startswith("#") and not line.startswith("#HttpOnly_"):
        if line.strip() == "" or line.startswith(("# Netscape", "# https", "# This file")):
            keep.append(line)
        continue
    parts = line.lstrip("#HttpOnly_").rstrip("\n").split("\t")
    if len(parts) >= 7 and parts[0].endswith("youtube.com"):
        keep.append(line)
open(out, "w", encoding="utf-8").write("".join(keep))
PY
B64=$(base64 -w0 /tmp/yt-youtube.txt)
npx netlify-cli env:set YTDLP_COOKIES_B64 "$B64" --context production --secret
rm -f /tmp/yt-all.txt /tmp/yt-youtube.txt

# 3. Redeploy so the server process sees the new variable.
git commit --allow-empty -m "Refresh YouTube session" && git push
```

The cookie jar is an account credential: keep it out of git and shell history,
and revoke it by signing out the session or changing the account password.
Cookies eventually expire or get rotated; if jobs start failing with
`DOWNLOAD_FAILED` and the message says the session was rejected, repeat the
export and redeploy. `GET /health` only checks the binaries, not whether YouTube
will accept a request.

yt-dlp rotates tracking cookies (`SIDCC`, `__Secure-*PSIDCC`, and similar) on
every run. The server saves the latest jar in Blobs at `auth/cookies.json` and
uses it on cold starts, so a warm cookie jar survives scale-to-zero. Updating
`YTDLP_COOKIES_B64` automatically supersedes it. If the saved jar itself is bad
and the env value is unchanged, delete the saved state and retry:

```bash
npx netlify-cli blobs:delete slowverb auth/cookies.json --force
```

## Python reference app

The original FastAPI implementation remains for local use and API parity
checks. It uses SQLite + the filesystem and runs FFmpeg synchronously.

Requirements: Python 3.11+, FFmpeg/ffprobe on `PATH`, a recent yt-dlp.

```bash
cd slowverb-studio
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt -r requirements-dev.txt
cp .env.example .env
uvicorn app.main:app --host 127.0.0.1 --port 8000
```

Open <http://127.0.0.1:8000>. On Debian/Ubuntu:
`sudo apt install ffmpeg fonts-dejavu-core`.

Docker:

```bash
docker build -t slowverb-studio .
docker run --rm -p 8000:8000 -v slowverb-workspace:/app/workspace slowverb-studio
```

The image is `python:3.11-slim` with FFmpeg and DejaVu fonts, runs as a non-root
user, and has a `/health` healthcheck. The named volume keeps jobs between
containers. For a bind mount, make it writable by UID 10001:
`mkdir -p workspace && sudo chown 10001:10001 workspace`.

Key Python settings (`app/config.py`, `.env.example`): `WORKSPACE_DIR`,
`DB_PATH`, `FFMPEG_BIN`/`FFPROBE_BIN`/`YTDLP_BIN`, `FONT_FILE`,
`MAX_CONCURRENT_JOBS`, `NICE_LEVEL`, `MAX_DURATION_SECONDS`,
`MAX_DOWNLOAD_FILESIZE`, `RETENTION_DAYS`, and the rate-limit variables. The
hosted app intentionally uses a subset; the Netlify table above is authoritative
for production.

Tests (Python reference only):

```bash
source .venv/bin/activate
pytest -q
```

The suite uses an isolated temporary workspace and monkeypatches network/FFmpeg
stages, so it never downloads a video or touches your real workspace. It covers
URL/domain validation, filename sanitization, the status machine and API
checkpoint gating (compose-before-approve returns 409), and the pure FFmpeg
argument builders.

## Safety and rights

- Every external command is an argv list, never a shell.
- YouTube URLs are allowlisted; filenames and overlay colors are sanitized.
- Temporary outputs are atomically renamed; responses use `no-store` and
  restrictive security headers.
- No authentication is built into the app. Production relies on Netlify team
  SSO.
- Only process videos you own or are authorized to use. YouTube terms and local
  copyright law still apply. The owner is responsible for the final upload.

## License / disclaimer

Provided as-is. No warranty. Downloading and republishing content may require
permission from the rights holder.
