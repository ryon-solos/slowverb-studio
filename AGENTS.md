# SlowVerb Studio — Repository Guide

SlowVerb Studio is a private, browser-only Netlify app. It turns one YouTube
link into a 1920×1080 H.264/AAC MP4 with slowed, bass-boosted, reverbed audio
and optional timed text overlays. Production is the browser UI; there is no
public API and no API documentation is served.

## Production

- Site: <https://immtexaudios.netlify.app>
- Netlify project: `immtexaudios`
- Repository: `ryon-solos/slowverb-studio`, branch `main`
- Access: Netlify team SSO
- Deploy: push to `main`; Netlify builds with `node scripts/build-netlify.mjs`
  and publishes `dist/`

Do not add API guides, OpenAPI routes, or agent-facing documentation to the
hosted app. Browser-control agents operate the UI.

## Browser workflow

Use the visible UI. The stable element IDs are:

| Step | Elements |
|---|---|
| Fetch | `#urlInput`, `#fetchBtn`, `#statusPill`, `#statusNote` |
| Sound | `#slowRange`, `#bassRange`, `#reverbRange`, `#autoPreviewStatus`, `#approveBtn` |
| Text | `#addOverlayBtn`, `#overlayList`, `#overlayPreview`, `#overlayPreviewTime`, `#composeBtn` |
| Result | `#videoEl`, `#downloadBtn`, `#openPreviewBtn`, `#deleteBtn` |

1. Open `/`, fill `#urlInput`, and submit the form.
2. Wait while `#statusPill` shows `Preparing` / `Fetched`. Fetching and the first
   sound preview run in the background.
3. When `#statusPill` is `Awaiting review`, set the sliders. The preview renders
   automatically after a pause; wait for `#autoPreviewStatus` to say
   `Preview up to date` and for `#approveBtn` to become enabled.
4. Click `#approveBtn`. This is a mandatory human checkpoint.
5. Add overlays in pane 3. Each card exposes text, preset/custom position, size,
   color, start, end, and box controls. The thumbnail canvas previews the layout;
   scrub `#overlayPreviewTime` to check timing.
6. Click `#composeBtn`, wait for `#statusPill` to show `Ready`, then download
   with `#downloadBtn`.
7. Delete finished jobs with `#deleteBtn` when they are no longer needed.

The sound controls are: slow 0.5–1.0×, bass integer 0–10, reverb 0–100%.
The audio checkpoint must not be skipped.

## Layout

```
netlify/server/index.mjs        Same-origin browser routes, media, limits
netlify/server/lib/jobs.mjs     Job state machine and background runners
netlify/server/lib/pipeline.mjs yt-dlp / FFmpeg execution and Blobs sync
netlify/server/lib/storage.mjs  Netlify Blobs adapter
netlify/server/lib/overlays.mjs Overlay validation and FFmpeg argv builders
netlify/server/lib/process.mjs  Child-process helpers and duration probing
netlify/server/lib/config.mjs   Runtime config and binary bootstrap
app/static/index.html           The entire four-pane UI and browser JS
scripts/build-netlify.mjs       Static UI + binary/asset build
scripts/serve-local.mjs         Dependency-free local harness
app/                            Legacy Python reference, not deployed
```

## Development

```bash
cd slowverb-studio
npm install
npm run build
npm run dev:local        # http://127.0.0.1:8787
# or: npx netlify-cli@latest dev
```

The local harness stores jobs in `/tmp/slowverb-local-store`. `GET /health`
reports whether FFmpeg and yt-dlp are executable. Test through the browser:
fetch, adjust a slider, wait for the automatic preview, approve, add text,
compose, and download.

Before committing, check syntax and build:

```bash
node --check netlify/server/index.mjs
node --check netlify/server/lib/jobs.mjs
node --check netlify/server/lib/overlays.mjs
node --check netlify/server/lib/pipeline.mjs
node --check scripts/build-netlify.mjs
npm run build
```

## Rules

- Keep the hosted surface browser-only. Do not restore `/guide`,
  `/openapi.json`, `/docs`, or `/redoc`.
- Keep the audio checkpoint mandatory; compose must fail before approval.
- Keep output static 1920×1080 H.264/AAC at 30 fps.
- Keep source audio lossless and previews in 48 kHz PCM; do not reintroduce MP3
  generation loss.
- Do not commit binaries, cookie jars, `.env`, or generated `dist/` files.
- Never print or commit cookie values. Cookies grant access to a YouTube account;
  recommend a dedicated account.
- One heavy job runs at a time per instance. Background work uses
  `context.waitUntil()`; job state and media belong in Blobs.
