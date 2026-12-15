/* SlowVerb Studio — Netlify Server handler.
 *
 * The browser studio is the only public surface. Its same-origin requests use
 * a compact {ok, job_id, status, data, error, next_action} envelope. Heavy
 * fetch/audio/compose work runs after the response through context.waitUntil(),
 * while job state and media live in Netlify Blobs.
 */
import { binariesPresent, ensureBinaries, makeConfig } from "./lib/config.mjs";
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
import { getBuffer, setBuffer } from "./lib/storage.mjs";
import { contentDisposition, inlineDisposition } from "./lib/youtube.mjs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
const EXEMPT_PATHS = new Set(["/", "/health"]);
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
  next_action = "Continue in the studio.",
}) {
  return { ok, job_id, status, data, error, next_action };
}

function plainError(code, message, status, nextAction = "Check the message and try again.", headers = {}) {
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
  const nextAction = "Wait a few seconds, then try again.";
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
    "Use the studio controls.",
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

function parseProcessBody(raw) {
  if (raw === undefined) {
    return {
      slow: config.defaultSlow,
      reverb: config.defaultReverb,
      bass: config.defaultBass,
    };
  }
  assertKeys(raw, new Set(["slow", "reverb", "bass"]));
  return {
    slow: has(raw, "slow")
      ? asNumber(raw.slow, "slow", 0.5, 1)
      : config.defaultSlow,
    reverb: has(raw, "reverb")
      ? asNumber(raw.reverb, "reverb", 0, 100, { integer: true })
      : config.defaultReverb,
    bass: has(raw, "bass")
      ? asNumber(raw.bass, "bass", 0, 10, { integer: true })
      : config.defaultBass,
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
        `Wait ${result.retry}s before starting another job.`,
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

async function serveMedia(req, jobId, names, contentType, { download = false, filenameExt = "mp4" } = {}) {
  const job = await loadJob(jobId);
  if (!job) {
    return plainError("JOB_NOT_FOUND", "No job with that id.", 404, "Start a new job from the studio.");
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
    ? contentDisposition(job.title, filenameExt)
    : job.title
      ? inlineDisposition(job.title, filenameExt)
      : null;
  return mediaResponse(req, data, { contentType, disposition });
}

async function healthResponse() {
  let ffmpeg = false;
  try {
    await ensureBinaries(config);
    ffmpeg = true;
  } catch {
    const present = await binariesPresent(config);
    ffmpeg = Boolean(present.ffmpeg);
  }
  const ok = ffmpeg;
  const missing = [];
  if (!ffmpeg) missing.push("ffmpeg");
  return json(
    envelope({
      ok,
      data: { ffmpeg },
      error: ok
        ? null
        : {
            code: "TOOLS_MISSING",
            message: `Missing or non-executable: ${missing.join(", ")}.`,
          },
      next_action: ok
        ? "Ready. Upload audio or paste a YouTube link to start"
        : "The server tools are unavailable; redeploy or check the logs.",
    }),
    ok ? 200 : 503,
  );
}

async function getJobOrError(jobId) {
  const job = await loadJob(jobId);
  if (!job) {
    return { response: plainError("JOB_NOT_FOUND", "No job with that id.", 404, "Start a new job from the studio.") };
  }
  await maybeRecover(config, job);
  return { job };
}

async function resolvedDuration(job) {
  if (Number(job.processed_duration) > 0) return Number(job.processed_duration);
  const bins = await ensureBinaries(config);
  const input = await ensureLocal(config, job.id, "processed.wav");
  return probeDuration(bins.ffmpeg, input);
}

async function route(req, url, context) {
  const { pathname } = url;
  const method = req.method.toUpperCase();
  const parts = pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);

  if (pathname === "/health" && (method === "GET" || method === "HEAD")) {
    return healthResponse();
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
            ? "Open the studio to continue a job."
            : "Upload audio or paste a YouTube link to start",
        }),
      );
    }
    if (method === "POST") {
      const contentType = req.headers.get("content-type") || "";

      // YouTube URL input (JSON body)
      if (contentType.includes("application/json")) {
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
          job = await createJob(config, { url: canonicalUrl, title: null, duration: null, audioKey: null, imageKey: null });
          startInitial(config, job, context);
          context?.waitUntil?.(maybeCleanup(config).catch(() => {}));
          return json(jobEnvelope(job), 200);
        } catch (error) {
          releaseSlot();
          if (job) {
            try {
              job.status = "failed";
              job.error_code = error.code || "INTERNAL";
              job.error_message = String(error.message || "The job could not be started.").slice(0, 2000);
              job.stage = "idle";
            } catch {
              /* best effort */
            }
          }
          throw error;
        }
      }

      // Audio file upload (multipart/form-data)
      if (contentType.includes("multipart/form-data")) {
        const formData = await req.formData();
        const audioFile = formData.get("audio");
        const imageFile = formData.get("image") || null;
        const rawTitle = formData.get("title") || null;

        if (!audioFile || typeof audioFile.arrayBuffer !== "function") {
          return plainError(
            "INVALID_PARAMS",
            "An audio file is required (form field 'audio').",
            422,
            'POST /jobs with multipart/form-data: audio file field "audio", optional image field "image"',
          );
        }

        const allowedTypes = new Set([
          "audio/mpeg",
          "audio/wav",
          "audio/mp4",
          "audio/aac",
          "audio/ogg",
          "audio/x-m4a",
          "application/octet-stream",
        ]);
        if (!allowedTypes.has(audioFile.type)) {
          return plainError(
            "INVALID_PARAMS",
            "Unsupported audio format. Use MP3, WAV, M4A, AAC, or OGG.",
            422,
          );
        }

        const maxBytes = 512 * 1024 * 1024;
        if (audioFile.size > maxBytes) {
          return plainError(
            "INVALID_PARAMS",
            "Audio file is too large (max 512 MB).",
            422,
          );
        }

        if (imageFile && typeof imageFile.arrayBuffer === "function") {
          const imageTypes = new Set(["image/jpeg", "image/png", "image/webp"]);
          if (!imageTypes.has(imageFile.type)) {
            return plainError(
              "INVALID_PARAMS",
              "Unsupported image format. Use JPG, PNG, or WebP.",
              422,
            );
          }
          if (imageFile.size > 15 * 1024 * 1024) {
            return plainError(
              "INVALID_PARAMS",
              "Image file is too large (max 15 MB).",
              422,
            );
          }
        }

        if (!reserveSlot()) return busyResponse(null);

        let job = null;
        try {
          const title = (rawTitle && String(rawTitle).trim()) || audioFile.name || "Untitled";
          job = await createJob(config, {
            url: audioFile.name,
            title,
            duration: null,
            audioKey: null,
            imageKey: null,
          });

          const audioBuffer = Buffer.from(await audioFile.arrayBuffer());
          await setBuffer(`media/${job.id}/audio.source`, audioBuffer);
          job.files = { ...(job.files || {}), audio: `media/${job.id}/audio.source` };

          if (imageFile) {
            const imageBuffer = Buffer.from(await imageFile.arrayBuffer());
            await setBuffer(`media/${job.id}/thumb.jpg`, imageBuffer);
            job.files = { ...(job.files || {}), thumbnail: `media/${job.id}/thumb.jpg` };
          }

          const bins = await ensureBinaries(config);
          const tmpPath = join(tmpdir(), `slowverb-${job.id}-probe`);
          await writeFile(tmpPath, audioBuffer);
          try {
            const duration = await probeDuration(bins.ffmpeg, tmpPath);
            job.duration = duration;
          } catch {
            job.duration = null;
          } finally {
            await writeFile(tmpPath, "").catch(() => {});
          }

          await persist(job);
          startInitial(config, job, context);
          context?.waitUntil?.(maybeCleanup(config).catch(() => {}));
          return json(jobEnvelope(job), 200);
        } catch (error) {
          releaseSlot();
          if (job) {
            try {
              job.status = "failed";
              job.error_code = error.code || "INTERNAL";
              job.error_message = String(error.message || "The job could not be started.").slice(0, 2000);
              job.stage = "idle";
            } catch {
              /* best effort */
            }
          }
          throw error;
        }
      }

      return plainError(
        "INVALID_PARAMS",
        'Send either JSON { url: "..." } for a YouTube link, or multipart/form-data with an audio file.',
        422,
      );
    }
    return methodNotAllowed(["GET", "POST"]);
  }

  if (parts[0] !== "jobs" || parts.length < 2) {
    return plainError("NOT_FOUND", "No such page.", 404, "Open / for the studio.");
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
          next_action: "POST /jobs with an audio file, or GET /jobs",
        }),
      );
    }
    return methodNotAllowed(["GET", "HEAD", "DELETE"]);
  }

  if (parts.length > 3) {
    return plainError("NOT_FOUND", "No such page.", 404, "Open / for the studio.");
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
    return serveMedia(req, jobId, ["processed.wav"], "audio/wav", { filenameExt: "wav" });
  }

  if (action === "thumbnail") {
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed(["GET", "HEAD"]);
    return serveMedia(req, jobId, ["thumb.jpg"], "image/jpeg", { filenameExt: "jpg" });
  }

  return plainError("NOT_FOUND", "No such page.", 404, "Open / for the studio.");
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
