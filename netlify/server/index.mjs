/* SlowVerb Studio — Netlify Server handler.
 *
 * The public API is intentionally identical to the original FastAPI app:
 * the same paths, the same {ok, job_id, status, data, error, next_action}
 * envelope, and the same seven statuses. Long-running fetch/audio/compose
 * work runs after the response through context.waitUntil(), while job state
 * and media live in Netlify Blobs.
 */
import { readFile } from "node:fs/promises";

import {
  agentsPath,
  binariesPresent,
  ensureBinaries,
  makeConfig,
  openapiPath,
} from "./lib/config.mjs";
import {
  activeJob,
  approveAudio,
  createJob,
  deleteJob,
  envelope as jobEnvelope,
  initJobs,
  isBusy,
  jobData,
  listJobs,
  loadJob,
  maybeCleanup,
  maybeRecover,
  nextAction as nextActionFor,
  releaseSlot,
  reserveSlot,
  startCompose,
  startInitial,
  startProcess,
} from "./lib/jobs.mjs";
import { InputError, validateYouTubeUrl } from "./lib/youtube.mjs";
import { OverlayError, validateOverlays } from "./lib/overlays.mjs";
import { ensureLocal } from "./lib/pipeline.mjs";
import { probeDuration } from "./lib/process.mjs";
import { getBuffer } from "./lib/storage.mjs";
import { contentDisposition, inlineDisposition } from "./lib/youtube.mjs";

const config = makeConfig(import.meta.dirname);
initJobs(config);

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
};

const JSON_HEADERS = {
  ...SECURITY_HEADERS,
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
};

const MEDIA_SUFFIXES = ["/preview", "/download", "/audio", "/thumbnail"];
const EXEMPT_PATHS = new Set(["/", "/health", "/guide", "/openapi.json"]);
const JOB_STATUSES = new Set([
  "created",
  "fetched",
  "awaiting_review",
  "approved",
  "composing",
  "ready",
  "failed",
]);

class RateLimiter {
  constructor(limit, windowMs) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.events = new Map();
  }

  check(key) {
    const now = Date.now();
    const cutoff = now - this.windowMs;
    let events = this.events.get(key);
    if (!events) {
      events = [];
      this.events.set(key, events);
    }
    while (events.length && events[0] <= cutoff) events.shift();
    if (events.length >= this.limit) {
      return { allowed: false, retry: Math.max(1, Math.ceil((events[0] + this.windowMs - now) / 1000)) };
    }
    events.push(now);
    if (this.events.size > 2048) {
      for (const [eventKey, values] of this.events) {
        if (!values.length || values.at(-1) <= cutoff) this.events.delete(eventKey);
      }
    }
    return { allowed: true, retry: 0 };
  }
}

const requestLimiter = new RateLimiter(240, 60_000);
const createLimiter = new RateLimiter(20, 3_600_000);

function json(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...JSON_HEADERS, ...headers },
  });
}

function envelope({
  ok = true,
  job_id = null,
  status = null,
  data = {},
  error = null,
  next_action = "GET /guide",
}) {
  return { ok, job_id, status, data, error, next_action };
}

function plainError(code, message, status, nextAction = "GET /guide", headers = {}) {
  return json(
    envelope({
      ok: false,
      error: { code, message },
      next_action: nextAction,
    }),
    status,
    headers,
  );
}

function jobError(job, code, message, status, nextAction = null) {
  return json(
    envelope({
      ok: false,
      job_id: job.id,
      status: job.status,
      data: jobData(job),
      error: { code, message },
      next_action: nextAction || nextActionFor(job),
    }),
    status,
  );
}

function busyResponse(job = null, { status = 503, compose = false } = {}) {
  let nextAction;
  if (job && compose) nextAction = `GET /jobs/${job.id} then retry POST /jobs/${job.id}/compose`;
  else if (job) nextAction = `GET /jobs/${job.id} then retry the same request`;
  else nextAction = "Wait a few seconds, then retry POST /jobs.";
  return json(
    envelope({
      ok: false,
      job_id: job?.id || null,
      status: job?.status || null,
      data: job ? jobData(job) : {},
      error: {
        code: "BUSY",
        message: "Another heavy media job is running; try again shortly.",
      },
      next_action: nextAction,
    }),
    status,
  );
}

function methodNotAllowed(allowed) {
  return plainError(
    "METHOD_NOT_ALLOWED",
    "Method not allowed for this path.",
    405,
    "GET /guide",
    { Allow: allowed.join(", ") },
  );
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertKeys(value, allowed, label = "Request body") {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new InputError("INVALID_PARAMS", `${label} has an unknown field '${key}'.`, 422);
    }
  }
}

function has(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function asNumber(value, label, min, max, { integer = false } = {}) {
  if (
    typeof value === "boolean" ||
    value === null ||
    value === undefined ||
    (typeof value !== "number" && typeof value !== "string") ||
    (typeof value === "string" && !value.trim())
  ) {
    throw new InputError("INVALID_PARAMS", `${label} must be a number.`, 422);
  }
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max) {
    throw new InputError("INVALID_PARAMS", `${label} must be between ${min} and ${max}.`, 422);
  }
  if (integer && !Number.isInteger(number)) {
    throw new InputError("INVALID_PARAMS", `${label} must be an integer.`, 422);
  }
  return number;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

async function readJson(req, { optional = false } = {}) {
  const text = await req.text();
  if (!text.trim()) {
    if (optional) return undefined;
    throw new InputError("INVALID_PARAMS", "A JSON request body is required.", 422);
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new InputError("INVALID_PARAMS", "Request body must be valid JSON.", 422);
  }
  if (value === null && optional) return undefined;
  if (!isPlainObject(value)) {
    throw new InputError("INVALID_PARAMS", "Request body must be a JSON object.", 422);
  }
  return value;
}

function parseReverb(raw, defaults) {
  if (raw === undefined) return clone(defaults);
  if (!isPlainObject(raw)) {
    throw new InputError("INVALID_PARAMS", "reverb must be an object.", 422);
  }
  assertKeys(raw, new Set(["in_gain", "out_gain", "delays", "decays"]), "reverb");

  const inGain = has(raw, "in_gain")
    ? asNumber(raw.in_gain, "reverb.in_gain", 0, 1)
    : defaults.in_gain;
  const outGain = has(raw, "out_gain")
    ? asNumber(raw.out_gain, "reverb.out_gain", 0, 1)
    : defaults.out_gain;

  const delays = has(raw, "delays")
    ? raw.delays
    : clone(defaults.delays);
  const decays = has(raw, "decays")
    ? raw.decays
    : clone(defaults.decays);

  if (!Array.isArray(delays) || delays.length < 1 || delays.length > 4) {
    throw new InputError("INVALID_PARAMS", "reverb.delays must have between 1 and 4 values.", 422);
  }
  if (!Array.isArray(decays) || decays.length < 1 || decays.length > 4) {
    throw new InputError("INVALID_PARAMS", "reverb.decays must have between 1 and 4 values.", 422);
  }
  if (delays.length !== decays.length) {
    throw new InputError("INVALID_PARAMS", "reverb.delays and reverb.decays must have the same length.", 422);
  }

  return {
    in_gain: inGain,
    out_gain: outGain,
    delays: delays.map((value, index) => asNumber(value, `reverb.delays[${index}]`, 0, 5000, { integer: true })),
    decays: decays.map((value, index) => asNumber(value, `reverb.decays[${index}]`, 0, 1)),
  };
}

function parseProcessBody(raw) {
  if (raw === undefined) {
    return { slow: config.defaultSlow, reverb: clone(config.defaultReverb) };
  }
  assertKeys(raw, new Set(["slow", "reverb"]));
  return {
    slow: has(raw, "slow")
      ? asNumber(raw.slow, "slow", 0.5, 1)
      : config.defaultSlow,
    reverb: parseReverb(has(raw, "reverb") ? raw.reverb : undefined, config.defaultReverb),
  };
}

function parseComposeBody(raw) {
  if (raw === undefined) return { overlays: [] };
  assertKeys(raw, new Set(["overlays"]));
  const rawOverlays = has(raw, "overlays") ? raw.overlays : [];
  if (!Array.isArray(rawOverlays)) {
    throw new InputError("INVALID_PARAMS", "overlays must be an array.", 422);
  }
  if (rawOverlays.length > config.maxOverlays) {
    throw new InputError(
      "INVALID_PARAMS",
      `At most ${config.maxOverlays} overlays are allowed.`,
      422,
    );
  }
  try {
    return {
      overlays: validateOverlays(rawOverlays, {
        maxOverlays: config.maxOverlays,
        width: config.videoWidth,
        height: config.videoHeight,
      }),
    };
  } catch (error) {
    if (error instanceof OverlayError) {
      throw new InputError("INVALID_PARAMS", error.message, 422);
    }
    throw error;
  }
}

function parseCreateBody(raw) {
  if (!isPlainObject(raw)) {
    throw new InputError("INVALID_PARAMS", "Request body must be an object with a url.", 422);
  }
  assertKeys(raw, new Set(["url"]));
  if (typeof raw.url !== "string") {
    throw new InputError("INVALID_PARAMS", "url must be a string.", 422);
  }
  const url = raw.url.trim();
  if (url.length < 5 || url.length > 2048) {
    throw new InputError("INVALID_PARAMS", "url must be between 5 and 2048 characters.", 422);
  }
  return url;
}

function parseListQuery(url) {
  let limit = 20;
  if (url.searchParams.has("limit")) {
    limit = asNumber(url.searchParams.get("limit"), "limit", 1, 100, { integer: true });
    limit = Math.trunc(limit);
  }
  let status = null;
  if (url.searchParams.has("status")) {
    status = url.searchParams.get("status");
    if (!JOB_STATUSES.has(status)) {
      throw new InputError("INVALID_PARAMS", "status is not a valid job status.", 422);
    }
  }
  return { limit, status };
}

function clientIp(req, context) {
  return (
    context?.ip ||
    req.headers.get("x-nf-client-connection-ip") ||
    req.headers.get("x-forwarded-for")?.split(",", 1)[0]?.trim() ||
    "unknown"
  );
}

function applyLimits(req, url, context) {
  const path = url.pathname;
  const media = MEDIA_SUFFIXES.some((suffix) => path.endsWith(suffix));
  const exempt =
    EXEMPT_PATHS.has(path) ||
    path.startsWith("/docs") ||
    path.startsWith("/redoc") ||
    path.startsWith("/static") ||
    media;
  const ip = clientIp(req, context);

  if (!exempt) {
    const result = requestLimiter.check(ip);
    if (!result.allowed) {
      return plainError(
        "RATE_LIMITED",
        "Too many requests; limit is 240/minute.",
        429,
        `Wait ${result.retry}s, then retry the same request.`,
        { "Retry-After": String(result.retry) },
      );
    }
  }

  if (req.method === "POST" && path === "/jobs") {
    const result = createLimiter.check(ip);
    if (!result.allowed) {
      return plainError(
        "RATE_LIMITED",
        "Job creation limit reached (20/hour).",
        429,
        `Wait ${result.retry}s before POST /jobs again.`,
        { "Retry-After": String(result.retry) },
      );
    }
  }
  return null;
}

function decodeJobId(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function fileNotFound(job, message, status = 404, nextAction = null) {
  return jobError(job, "FILE_NOT_FOUND", message, status, nextAction);
}

function parseRange(value, total) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(value || "").trim());
  if (!match || (!match[1] && !match[2])) return { invalid: true };
  let start;
  let end;
  if (match[1]) {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : total - 1;
  } else {
    const suffix = Number(match[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, total - suffix);
    end = total - 1;
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= total || start > end) {
    return { invalid: true };
  }
  return { start, end: Math.min(end, total - 1) };
}

function mediaResponse(req, data, { contentType, disposition = null }) {
  const total = data.length;
  const baseHeaders = {
    ...SECURITY_HEADERS,
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
    "Content-Type": contentType,
  };
  if (disposition) baseHeaders["Content-Disposition"] = disposition;

  const rangeHeader = req.headers.get("range");
  if (!rangeHeader) {
    baseHeaders["Content-Length"] = String(total);
    return new Response(req.method === "HEAD" ? null : data, {
      status: 200,
      headers: baseHeaders,
    });
  }

  const range = parseRange(rangeHeader, total);
  if (range.invalid) {
    return new Response(null, {
      status: 416,
      headers: { ...baseHeaders, "Content-Range": `bytes */${total}` },
    });
  }
  const length = range.end - range.start + 1;
  const headers = {
    ...baseHeaders,
    "Content-Range": `bytes ${range.start}-${range.end}/${total}`,
    "Content-Length": String(length),
  };
  return new Response(req.method === "HEAD" ? null : data.subarray(range.start, range.end + 1), {
    status: 206,
    headers,
  });
}

async function serveMedia(req, jobId, names, contentType, { download = false } = {}) {
  const job = await loadJob(jobId);
  if (!job) {
    return plainError("JOB_NOT_FOUND", "No job with that id.", 404, "GET /jobs or POST /jobs");
  }
  let data = null;
  for (const name of names) {
    data = await getBuffer(`media/${job.id}/${name}`);
    if (data) break;
  }
  if (!data) {
    return fileNotFound(job, `Requested media does not exist yet.`, 404);
  }
  const disposition = download
    ? contentDisposition(job.title)
    : job.title
      ? inlineDisposition(job.title)
      : null;
  return mediaResponse(req, data, { contentType, disposition });
}

async function healthResponse() {
  let ffmpeg = false;
  let ytdlp = false;
  try {
    await ensureBinaries(config);
    ffmpeg = true;
    ytdlp = true;
  } catch {
    const present = await binariesPresent(config);
    ffmpeg = Boolean(present.ffmpeg);
    ytdlp = Boolean(present.ytdlp);
  }
  const ok = ffmpeg && ytdlp;
  const missing = [];
  if (!ffmpeg) missing.push("ffmpeg");
  if (!ytdlp) missing.push("yt-dlp");
  return json(
    envelope({
      ok,
      data: { ffmpeg, ytdlp },
      error: ok
        ? null
        : {
            code: "TOOLS_MISSING",
            message: `Missing or non-executable: ${missing.join(", ")}.`,
          },
      next_action: ok
        ? 'POST /jobs {"url":"https://www.youtube.com/watch?v=VIDEO_ID"}'
        : "Install FFmpeg and yt-dlp, then restart; see README.",
    }),
    ok ? 200 : 503,
  );
}

async function readAsset(path, contentType) {
  if (!path) return null;
  try {
    const data = await readFile(path);
    return new Response(data, {
      status: 200,
      headers: {
        ...SECURITY_HEADERS,
        "Content-Type": contentType,
        "Cache-Control": "no-store",
      },
    });
  } catch {
    return null;
  }
}

async function getJobOrError(jobId) {
  const job = await loadJob(jobId);
  if (!job) {
    return { response: plainError("JOB_NOT_FOUND", "No job with that id.", 404, "GET /jobs or POST /jobs") };
  }
  await maybeRecover(config, job);
  return { job };
}

async function resolvedDuration(job) {
  if (Number(job.processed_duration) > 0) return Number(job.processed_duration);
  const bins = await ensureBinaries(config);
  const input = await ensureLocal(config, job.id, "processed.mp3");
  return probeDuration(bins.ffmpeg, input);
}

async function route(req, url, context) {
  const { pathname } = url;
  const method = req.method.toUpperCase();
  const parts = pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);

  if (method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        ...SECURITY_HEADERS,
        Allow: "GET, HEAD, POST, DELETE, OPTIONS",
        "Access-Control-Allow-Methods": "GET, HEAD, POST, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      },
    });
  }

  if (pathname === "/health" && (method === "GET" || method === "HEAD")) {
    return healthResponse();
  }
  if (pathname === "/guide" && (method === "GET" || method === "HEAD")) {
    const response = await readAsset(agentsPath(config), "text/markdown; charset=utf-8");
    return response || plainError("GUIDE_MISSING", "The guide is unavailable in this deploy.", 500);
  }
  if (pathname === "/openapi.json" && (method === "GET" || method === "HEAD")) {
    const response = await readAsset(openapiPath(config), "application/json; charset=utf-8");
    return response || plainError("OPENAPI_MISSING", "The API schema is unavailable in this deploy.", 500);
  }

  if ((pathname === "/docs" || pathname === "/redoc") && (method === "GET" || method === "HEAD")) {
    if (pathname === "/redoc") {
      return Response.redirect(new URL("/docs", url), 302);
    }
    const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>SlowVerb Studio API</title>
<style>
:root{color-scheme:dark}body{margin:0;background:#0d0b14;color:#ece9f5;font:16px/1.55 system-ui,sans-serif}main{max-width:900px;margin:0 auto;padding:48px 24px 72px}h1{font-size:2rem;margin:0 0 .4rem}h2{margin-top:2rem;font-size:1.15rem}p{color:#b9b2cc}a{color:#b69cff}table{width:100%;border-collapse:collapse;margin-top:1.2rem;font-size:.94rem}th,td{text-align:left;padding:.6rem .7rem;border-bottom:1px solid #2a2438}th{color:#9e96b5;font-weight:600}code{background:#1b1626;border:1px solid #2a2438;border-radius:6px;padding:.1rem .35rem;font-size:.9em}.muted{font-size:.9rem}
</style>
</head>
<body><main>
<h1>SlowVerb Studio API</h1>
<p>Same-origin JSON API for one YouTube video → slowed + reverbed 1920×1080 MP4. Every JSON response uses <code>{ok, job_id, status, data, error, next_action}</code>.</p>
<p class="muted"><a href="/guide">Full agent guide</a> · <a href="/openapi.json">OpenAPI 3.1 schema</a> · <a href="/health">Health</a></p>
<table>
<thead><tr><th>Method</th><th>Path</th><th>Purpose</th></tr></thead>
<tbody>
<tr><td>POST</td><td><code>/jobs</code></td><td>Fetch thumbnail + audio, run the default audio pass</td></tr>
<tr><td>GET</td><td><code>/jobs</code></td><td>Recent jobs</td></tr>
<tr><td>GET</td><td><code>/jobs/{id}</code></td><td>Full state and the authoritative <code>next_action</code></td></tr>
<tr><td>POST</td><td><code>/jobs/{id}/process-audio</code></td><td>Re-render with new <code>slow</code> / <code>reverb</code></td></tr>
<tr><td>POST</td><td><code>/jobs/{id}/approve-audio</code></td><td>Required checkpoint before compose</td></tr>
<tr><td>POST</td><td><code>/jobs/{id}/compose</code></td><td>Encode the MP4 with optional timed overlays</td></tr>
<tr><td>GET</td><td><code>/jobs/{id}/preview</code></td><td>Inline MP4 stream (HTTP Range)</td></tr>
<tr><td>GET</td><td><code>/jobs/{id}/download</code></td><td>Attachment MP4 (HTTP Range)</td></tr>
<tr><td>GET</td><td><code>/jobs/{id}/audio</code></td><td>Processed MP3 for review</td></tr>
<tr><td>GET</td><td><code>/jobs/{id}/thumbnail</code></td><td>Source thumbnail JPEG</td></tr>
<tr><td>DELETE</td><td><code>/jobs/{id}</code></td><td>Remove job state and media</td></tr>
<tr><td>GET</td><td><code>/health</code></td><td>FFmpeg / yt-dlp readiness</td></tr>
</tbody>
</table>
<h2>Async flow</h2>
<p><code>POST /jobs</code>, <code>process-audio</code>, and <code>compose</code> return before the heavy work finishes. Poll <code>GET /jobs/{id}</code> until <code>awaiting_review</code>, <code>ready</code>, or <code>failed</code>, then follow <code>next_action</code>.</p>
</main></body></html>`;
    return new Response(method === "HEAD" ? null : page, {
      status: 200,
      headers: {
        ...SECURITY_HEADERS,
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }

  if (pathname === "/jobs" || pathname === "/jobs/") {
    if (method === "GET") {
      const { limit, status } = parseListQuery(url);
      context?.waitUntil?.(maybeCleanup(config).catch(() => {}));
      const records = await listJobs(config, { limit, status });
      const jobs = records.map((job) => ({
        job_id: job.id,
        status: job.status,
        title: job.title || null,
        duration: job.duration ?? null,
        ready_for_upload: Boolean(job.ready_for_upload),
        created_at: job.created_at,
      }));
      return json(
        envelope({
          ok: true,
          data: { jobs, count: jobs.length },
          next_action: jobs.length
            ? "GET /jobs/{job_id} for details"
            : 'POST /jobs {"url":"https://www.youtube.com/watch?v=VIDEO_ID"}',
        }),
      );
    }
    if (method === "POST") {
      const raw = await readJson(req);
      const rawUrl = parseCreateBody(raw);
      let canonicalUrl;
      try {
        canonicalUrl = validateYouTubeUrl(rawUrl);
      } catch (error) {
        if (error instanceof InputError) {
          return plainError(error.code, error.message, 400, 'POST /jobs {"url":"https://www.youtube.com/watch?v=VIDEO_ID"}');
        }
        throw error;
      }

      if (!reserveSlot()) return busyResponse(null);

      let job = null;
      try {
        job = await createJob(config, canonicalUrl);
        startInitial(config, job, context);
        context?.waitUntil?.(maybeCleanup(config).catch(() => {}));
        return json(jobEnvelope(job), 200);
      } catch (error) {
        releaseSlot();
        if (job) {
          // The job exists but could not be started. Surface it as failed.
          try {
            job.status = "failed";
            job.error_code = error.code || "INTERNAL";
            job.error_message = error.message || "The job could not be started.";
            job.stage = "idle";
          } catch {
            /* best effort */
          }
        }
        throw error;
      }
    }
    return methodNotAllowed(["GET", "POST"]);
  }

  if (parts[0] !== "jobs" || parts.length < 2) {
    return plainError("NOT_FOUND", "No such endpoint.", 404, "GET /guide");
  }

  const jobId = decodeJobId(parts[1]);
  const action = parts[2] || null;

  if (parts.length === 2) {
    const { job, response } = await getJobOrError(jobId);
    if (response) return response;
    if (method === "GET" || method === "HEAD") {
      return json(jobEnvelope(job));
    }
    if (method === "DELETE") {
      try {
        await deleteJob(config, job);
      } catch (error) {
        if (error.code === "BUSY") {
          return busyResponse(job, { status: 409 });
        }
        throw error;
      }
      return json(
        envelope({
          ok: true,
          job_id: job.id,
          status: null,
          data: { deleted: true },
          next_action: "POST /jobs with a YouTube URL, or GET /jobs",
        }),
      );
    }
    return methodNotAllowed(["GET", "HEAD", "DELETE"]);
  }

  if (parts.length > 3) {
    return plainError("NOT_FOUND", "No such endpoint.", 404, "GET /guide");
  }

  if (action === "process-audio") {
    if (method !== "POST") return methodNotAllowed(["POST"]);
    const raw = await readJson(req, { optional: true });
    const options = parseProcessBody(raw);
    const { job, response } = await getJobOrError(jobId);
    if (response) return response;
    if (activeJob() === job.id) return busyResponse(job, { status: 409 });
    if (isBusy()) return busyResponse(job, { status: 503 });
    try {
      startProcess(config, job, options, context);
    } catch (error) {
      if (error.code && error.status) {
        return jobError(job, error.code, error.message, error.status, error.nextAction);
      }
      throw error;
    }
    return json(jobEnvelope(job));
  }

  if (action === "approve-audio") {
    if (method !== "POST") return methodNotAllowed(["POST"]);
    const { job, response } = await getJobOrError(jobId);
    if (response) return response;
    if (activeJob() === job.id) return busyResponse(job, { status: 409 });

    if (["approved", "composing", "ready"].includes(job.status)) {
      return json(jobEnvelope(job));
    }
    if (job.status === "failed" && job.approved_at) {
      return jobError(
        job,
        "INVALID_STATE",
        "Audio is already approved, but compose failed. Retry compose.",
        409,
      );
    }
    if (job.status !== "awaiting_review") {
      return jobError(
        job,
        "INVALID_STATE",
        `Cannot approve while status is ${job.status}.`,
        409,
      );
    }
    try {
      await approveAudio(config, job);
    } catch (error) {
      if (error.code && error.status) {
        return jobError(job, error.code, error.message, error.status, error.nextAction);
      }
      throw error;
    }
    return json(jobEnvelope(job));
  }

  if (action === "compose") {
    if (method !== "POST") return methodNotAllowed(["POST"]);
    const raw = await readJson(req, { optional: true });
    const body = parseComposeBody(raw);
    const { job, response } = await getJobOrError(jobId);
    if (response) return response;
    if (activeJob() === job.id) return busyResponse(job, { status: 409, compose: true });
    if (isBusy()) return busyResponse(job, { status: 503, compose: true });

    if (job.status === "ready") {
      return jobError(
        job,
        "INVALID_STATE",
        "Job is already ready; download it or delete and create a new job.",
        409,
      );
    }
    if (job.status === "composing") {
      return jobError(job, "INVALID_STATE", "Composition is already running; poll GET /jobs/{id}.", 409);
    }
    if (job.status === "awaiting_review" || (job.status === "failed" && !job.approved_at)) {
      return jobError(job, "INVALID_STATE", "Audio must be approved before composing.", 409);
    }
    if (!["approved", "failed"].includes(job.status)) {
      return jobError(job, "INVALID_STATE", `Cannot compose while status is ${job.status}.`, 409);
    }
    if (!job.files?.thumbnail || !job.files?.processed_audio) {
      return jobError(
        job,
        "FILE_MISSING",
        "Thumbnail or processed audio is missing; recreate the job.",
        409,
      );
    }

    let duration;
    try {
      duration = await resolvedDuration(job);
    } catch (error) {
      return jobError(
        job,
        error.code || "PROBE_FAILED",
        error.message || "Could not read the processed audio duration.",
        error.status || 500,
      );
    }
    for (const [index, overlay] of body.overlays.entries()) {
      if (overlay.start >= duration) {
        return jobError(
          job,
          "INVALID_OVERLAY",
          `overlay ${index} starts at ${overlay.start}s but the video is ${duration.toFixed(1)}s.`,
          400,
          `POST /jobs/${job.id}/compose with all overlay start values < ${duration.toFixed(1)}`,
        );
      }
    }

    try {
      startCompose(config, job, body.overlays, context);
    } catch (error) {
      if (error.code && error.status) {
        return jobError(job, error.code, error.message, error.status, error.nextAction);
      }
      throw error;
    }
    return json(jobEnvelope(job));
  }

  if (action === "preview" || action === "download") {
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed(["GET", "HEAD"]);
    return serveMedia(req, jobId, ["output.mp4"], "video/mp4", {
      download: action === "download",
    });
  }

  if (action === "audio") {
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed(["GET", "HEAD"]);
    return serveMedia(req, jobId, ["processed.mp3", "audio.mp3"], "audio/mpeg");
  }

  if (action === "thumbnail") {
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed(["GET", "HEAD"]);
    return serveMedia(req, jobId, ["thumb.jpg"], "image/jpeg");
  }

  return plainError("NOT_FOUND", "No such endpoint.", 404, "GET /guide");
}

export default async function handler(req, context = {}) {
  try {
    const url = new URL(req.url);
    const limited = applyLimits(req, url, context);
    if (limited) return limited;
    return await route(req, url, context);
  } catch (error) {
    console.error("slowverb unhandled error", error);
    if (error instanceof InputError) {
      return plainError(error.code || "INVALID_PARAMS", error.message, error.status || 400);
    }
    return plainError(
      "INTERNAL",
      "Unexpected server error.",
      500,
      "Retry once; if it persists, inspect the job log or server logs.",
    );
  }
}
