# SlowVerb Studio

A private, browser-only studio that turns one YouTube link into a static
**1920×1080 H.264/AAC MP4** with slowed, bass-boosted, reverbed audio and
optional timed text overlays.

The hosted app runs entirely on **Netlify**: the UI is static, the same-origin
browser routes run as a Netlify Server Node.js app, job state and media live in
**Netlify Blobs**, and FFmpeg/yt-dlp run in the server's writable `/tmp`. There
is no separate host, database, or always-on worker.

The studio never uploads or publishes anything. You review the sound, approve
it, compose the video, then download the file.

## Live site

- URL: <https://immtexaudios.netlify.app>
- Netlify project: `immtexaudios`
- Repository: <https://github.com/ryon-solos/slowverb-studio> (branch `main`)
- Access: private, protected by Netlify team SSO

The browser UI is the only supported surface. The same-origin routes it calls
are an implementation detail, not a public API, and API documentation is not
served.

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
2. stages the DejaVu font in `netlify/server/assets/`,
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

## Using the studio

1. **Fetch** — paste one YouTube link. The thumbnail is downloaded and the
   original bestaudio stream is kept without transcoding.
2. **Shape the sound** — move the slow, bass, or reverb slider. A new preview
   renders automatically after a short pause, without losing your playback
   position.
3. **Approve** — the human checkpoint. Text and composition stay locked until
   you approve the preview. Sliders are locked after approval so the composed
   file always matches what you heard.
4. **Compose** — the thumbnail becomes a 1920×1080 canvas. Add up to ten timed
   text overlays, preview them on the canvas with the timing scrubber, then
   render.
5. **Preview + download** — stream the final MP4 in the page or download the
   attachment with a sanitized filename.

### Sound controls

| Control | Range | Behavior |
|---|---|---|
| Slow | 0.5–1.0× | Pitch factor; net tempo is about the square of the factor |
| Bass | 0–10 | Integer low-shelf boost; 0 is off, 10 is +10 dB at 110 Hz |
| Reverb | 0–100% | One wet level; 0% is dry, higher values add more echo |

### Audio quality

- The source keeps yt-dlp's bestaudio stream (typically Opus or M4A) instead of
  transcoding down to MP3.
- Each preview decodes that source to 48 kHz, 16-bit PCM WAV with FFmpeg, then
  applies slow, bass, echo, and a limiter.
- The final video encodes AAC at 256k, so repeated previews do not stack
  generation loss.
- The video is H.264/yuv420p at 1920×1080 and 30 fps.

### Overlay preview

Pane 3 shows the fetched thumbnail with a browser approximation of the same
`drawtext` layout: preset or custom position, size, color/alpha, box, and timing.
The slider scrubs through the processed duration, and inactive overlays dim so
you can see when they appear. FFmpeg remains authoritative for the final file.

### Job lifecycle

```
created → fetched → awaiting_review → approved → composing → ready
```

Any step may become `failed`. The audio checkpoint is mandatory. Job JSON and
`thumb.jpg`, `audio.source`, `processed.wav`, and `output.mp4` are stored in the
`slowverb` Blobs store. Active FFmpeg work uses `/tmp/slowverb/`, which is
per-instance and ephemeral; files are copied to Blobs when complete. A stale
non-terminal job is marked `failed` after 15 minutes, and jobs older than
`RETENTION_DAYS` (7 by default) are removed lazily when the app is used.

## Local development

Install Node 24+, then:

```bash
cd slowverb-studio
npm install
npm run build
npx netlify-cli@latest dev
```

Open the URL the CLI prints (usually <http://localhost:8888>). This runs the
real Netlify Server engine and local Blobs, so the UI, `waitUntil()` behavior,
and static routing match production closely. The first request after a change
to `netlify/server/` restarts the server.

There is also a dependency-free harness that skips Netlify Blobs:

```bash
npm run dev:local     # http://127.0.0.1:8787, local files in /tmp/slowverb-local-store
```

The browser is the test surface. A quick health check is still available at
`GET /health`; it reports whether FFmpeg and yt-dlp are executable.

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
| `DEFAULT_SLOW` | `0.85` | 0.5–1.0 |
| `DEFAULT_REVERB` | `50` | Integer 0–100 |
| `DEFAULT_BASS` | `3` | Integer 0–10 |
| `SAMPLE_RATE` | `48000` | Preview/processing rate |
| `AUDIO_BITRATE` | `256k` | Final AAC bitrate |
| `VIDEO_WIDTH` / `VIDEO_HEIGHT` / `VIDEO_FPS` | `1920` / `1080` / `30` | Static canvas |
| `X264_PRESET` / `X264_CRF` | `veryfast` / `23` | Encode speed/quality |
| `MAX_OVERLAYS` | `10` | Per compose request |
| `FFMPEG_THREADS` | `2` | Caps encoder threads |
| `MAX_DURATION_SECONDS` | `600` | Reject longer sources after metadata probe |
| `DOWNLOAD_TIMEOUT` / `FFMPEG_TIMEOUT` | `600` / `600` s | Every subprocess is capped |
| `RETENTION_DAYS` | `7` | Lazily delete older jobs; `0` disables |

`FFMPEG_TIMEOUT` and `DOWNLOAD_TIMEOUT` must stay below the time a background
task can realistically finish. Netlify gives in-progress background work 90
seconds to drain when an instance is replaced or a deploy rolls out.

### Operational limits

- The current plan runs a single `small` server: 1 GB RAM, 1 shared vCPU, and
  512 MB of disk for `/tmp`.
- One heavy job runs at a time per instance. Concurrent work waits or returns a
  busy message with a retry hint.
- A 512 MB `/tmp` is the practical ceiling for temporary source/output files.
  Long 1080p jobs should use `MAX_DURATION_SECONDS` conservatively.
- In-memory state (rate limits, the active-job slot, caches) resets when the
  instance stops. Job state and media survive in Blobs; stale jobs are recovered
  as `failed` on access.
- Netlify Server is in Early Access; check its limits and pricing before relying
  on it for critical work.
- The app is private. Everyone who opens it needs Netlify SSO access; there is
  no separate application login.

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

## Legacy Python reference

`app/` contains the original FastAPI implementation used during early
development. It is not deployed and is not kept in parity with the hosted
studio. Change the Netlify server and static UI for production behavior.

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
