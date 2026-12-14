# SlowVerb Studio — Agent Guide

Turn **one** YouTube video URL into a static 1920×1080 MP4 with slowed + reverbed audio and optional timed text overlays. The tool never publishes anything; it produces a download for the owner to upload. Base URL: the origin serving this guide — `https://immtexaudios.netlify.app` for the hosted site (private behind Netlify SSO) or `http://localhost:8000` for the local Python reference. Set `BASE`. Human UI: `GET /`.

## Response envelope

Every JSON API response (except `/guide`, `/openapi.json`, and media bytes) is exactly:

```json
{"ok":true,"job_id":"a1b2c3d4e5f6","status":"awaiting_review","data":{},"error":null,"next_action":"POST /jobs/a1b2c3d4e5f6/approve-audio"}
```

`next_action` is the authoritative next call. Follow it. On failure `ok:false` and `error:{code,message}`. `data.files` gives workspace-relative paths (`thumbnail`, `audio`, `processed_audio`, `video`, `log`). `data.ready_for_upload` is true once `output.mp4` exists.

## Happy path — 6 calls

```bash
BASE=https://immtexaudios.netlify.app
JOB=$(curl -s -X POST "$BASE/jobs" -H 'Content-Type: application/json' \
  -d '{"url":"https://www.youtube.com/watch?v=jNQXAC9IVRw"}' | jq -r .job_id)
```

1. `POST /jobs` returns quickly with `status:"created"`. Fetching the thumbnail/audio and the default slowed + reverbed pass continue in the background.
2. Poll until the audio checkpoint. Do not assume `POST /jobs` finished the work; the hosted backend is asynchronous.

```bash
curl -s "$BASE/jobs/$JOB" | jq '{status,stage,next_action}'
# repeat every 3s until .status == "awaiting_review" or "failed"
```

3. Optional: re-render audio with different settings. Re-runnable until approval. Defaults: `slow=0.85`, `in_gain=0.8`, `out_gain=0.9`, `delays=[1000,1800]`, `decays=[0.3,0.25]`. `slow` is the pitch factor; net tempo is about `slow²`, so 0.85 yields roughly 1.47× duration plus the echo tail.

```bash
curl -s -X POST "$BASE/jobs/$JOB/process-audio" -H 'Content-Type: application/json' \
  -d '{"slow":0.8,"reverb":{"in_gain":0.8,"out_gain":0.9,"delays":[1000,1800],"decays":[0.3,0.25]}}'
# returns status "fetched", stage "processing_audio"; poll GET /jobs/{id} until awaiting_review
```

4. Human/agent checkpoint. **Required** before compose.

```bash
curl -s -X POST "$BASE/jobs/$JOB/approve-audio"
```

5. Compose the MP4. `overlays` is optional; max 10. This call returns `composing` and FFmpeg encodes in the background.

```bash
curl -s -X POST "$BASE/jobs/$JOB/compose" -H 'Content-Type: application/json' -d '{
  "overlays":[{"text":"@MyChannel","preset":"bottom-right","size":36,
               "color":"white@0.6","start":0,"end":"duration"}]
}'
```

6. Confirm ready, then download (attachment, sanitized title filename).

```bash
curl -s "$BASE/jobs/$JOB" | jq '{status,ready:.data.ready_for_upload,next_action}'
# repeat until .status == "ready"
curl -L -o slowverb.mp4 "$BASE/jobs/$JOB/download"
```

## Statuses

| status | meaning | do this |
|---|---|---|
| `created` | job queued, fetch starting | poll `GET /jobs/{id}` |
| `fetched` | audio+thumb downloaded, audio pass pending/running | poll until `awaiting_review` |
| `awaiting_review` | **checkpoint**: processed audio ready | listen then approve, or reprocess |
| `approved` | compose unlocked | `POST .../compose` |
| `composing` | FFmpeg encoding | poll `GET /jobs/{id}` |
| `ready` | `output.mp4` exists | `GET .../download` |
| `failed` | see `error` and `log.txt` | follow `next_action` / delete |

Only these exact status strings occur. `next_action` always spells out the next endpoint.

## Endpoint cheat sheet

| method + path | purpose |
|---|---|
| `POST /jobs` `{"url":"..."}` | fetch + default audio processing |
| `GET /jobs` | recent jobs (limit/status filters) |
| `GET /jobs/{id}` | full state + `next_action` |
| `POST /jobs/{id}/process-audio` | change `slow` / `reverb`, re-render |
| `POST /jobs/{id}/approve-audio` | unlock compose (checkpoint) |
| `POST /jobs/{id}/compose` | build MP4, optional overlays |
| `GET /jobs/{id}/preview` | inline video stream, HTTP Range |
| `GET /jobs/{id}/download` | attachment video, HTTP Range |
| `GET /jobs/{id}/audio` | processed MP3 for review (Range) |
| `GET /jobs/{id}/thumbnail` | fetched thumbnail JPEG |
| `DELETE /jobs/{id}` | remove DB row + workspace files |
| `GET /health` | envelope; `data.ffmpeg` / `data.ytdlp` tool status |
| `GET /guide` | this file |
| `GET /openapi.json` | machine schema |

## Overlay object

`{"text":"...", "preset":"bottom-right", "size":36, "color":"white@0.6", "start":0, "end":"duration", "box":false, "box_color":"black@0.5", "box_border":8}`

- `preset`: `top-left|top-center|top-right|center-left|center|center-right|bottom-left|bottom-center|bottom-right`
- or custom pixel position `x`/`y` (both required; 0–1920 / 0–1080, not with `preset`).
- `end`: seconds, `"duration"`, or omit/null for full video.
- aliases accepted: `font_size`→`size`, `start_time`→`start`, `end_time`→`end`, `background`→`box`.
- Text is rendered from UTF-8 files via FFmpeg `drawtext`; quotes/backslashes are safe.
- Invalid overlay positions/colors return `INVALID_PARAMS` or `INVALID_OVERLAY`.

## Error codes

| code | HTTP | fix |
|---|---|---|
| `INVALID_URL` | 400 | use `youtube.com/watch?v=ID` or `youtu.be/ID` (single video) |
| `INVALID_PARAMS` | 422 | fix JSON types/ranges; see `/openapi.json` |
| `INVALID_STATE` | 409 | wrong step; follow `next_action` (e.g. approve first) |
| `BUSY` | 409 / 503 | a heavy job is running; wait, poll, retry |
| `RATE_LIMITED` | 429 | honor `Retry-After`, then retry |
| `JOB_NOT_FOUND` / `FILE_NOT_FOUND` | 404 | list jobs or create a new job |
| `DOWNLOAD_FAILED` | 502 | private/age-restricted/removed video; try another URL |
| `VIDEO_TOO_LONG` | 422 | exceeds `MAX_DURATION_SECONDS` |
| `AUDIO_MISSING` / `FILE_MISSING` | 409 | recreate the job |
| `AUDIO_PROCESS_FAILED` / `COMPOSE_FAILED` | 500 | inspect `data.files.log`; retry or delete |
| `TIMEOUT` | 504 | retry; consider a shorter video |
| `YTDLP_MISSING` / `FFMPEG_MISSING` | 500 | ask the owner to fix `/health` |
| `TOOLS_MISSING` | 503 | `/health` failed; install/configure FFmpeg and yt-dlp |

## Rules

1. **Never skip `approve-audio`.** Compose returns `409 INVALID_STATE` before approval. Never call compose while `composing` or `ready`.
2. **Follow `next_action`.** Use one job at a time (default concurrency 1); on `BUSY` back off and retry. Do not re-POST `/jobs` for an existing job.
3. **Rate limits:** 240 requests/minute and 20 job creations/hour per IP by default. Honor HTTP 429 + `Retry-After`.
4. **Rights:** only submit videos you own or have permission to process. The tool does not upload or publish; the owner does.
5. **Failures:** read `error` and `GET /jobs/{id}`. Use the offered retry path (audio retry or compose retry) or `DELETE`, then create a new job. `failed` is the only error terminal state.
6. **Files:** jobs auto-expire after `RETENTION_DAYS` (default 7). Delete when done. Don't delete during `composing`; poll first.
7. **Async:** `POST /jobs`, `POST .../process-audio`, and `POST .../compose` return before the heavy work finishes. Poll `GET /jobs/{id}` until `awaiting_review`, `ready`, or `failed`; follow `next_action`.
8. **Token economy:** `GET /jobs/{id}` is the single source of truth. Media endpoints stream bytes; don't poll them. Give HTTP clients a timeout ≥ your expected encode time (compose up to `FFMPEG_TIMEOUT` seconds).
