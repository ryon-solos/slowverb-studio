/* Fetch, audio processing, and MP4 composition for the Netlify backend. */
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { appendFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline as streamPipeline } from "node:stream/promises";

import { ensureBinaries } from "./config.mjs";
import {
  buildComposeArgs,
  buildPlaceholderThumbArgs,
  buildProcessAudioArgs,
  validateColor,
} from "./overlays.mjs";
import { probeDuration, runCommand, tail, TimeoutError } from "./process.mjs";
import { getBuffer, getJSON, setBuffer, setJSON } from "./storage.mjs";

export class PipelineError extends Error {
  constructor(code, message, status = 500) {
    super(message);
    this.name = "PipelineError";
    this.code = code;
    this.status = status;
  }
}

export function workPath(config, jobId, name) {
  return join(config.workRoot, jobId, name);
}

export async function ensureWorkDir(config, jobId) {
  await mkdir(join(config.workRoot, jobId), { recursive: true });
}

export async function removeWorkDir(config, jobId) {
  await rm(join(config.workRoot, jobId), { recursive: true, force: true });
}

export async function appendLog(config, job, message) {
  const stamp = new Date().toISOString();
  const line = `${stamp} ${message}\n`;
  await ensureWorkDir(config, job.id);
  await appendFile(workPath(config, job.id, "log.txt"), line, "utf8");
}

export async function flushLog(config, job) {
  try {
    const path = workPath(config, job.id, "log.txt");
    const info = await stat(path);
    if (info.size > 256 * 1024) {
      // Keep logs bounded; the backend detail is in the error message.
      const text = await readFile(path, "utf8");
      await writeFile(path, text.slice(-256 * 1024), "utf8");
    }
    const data = await readFile(path);
    await setBuffer(`media/${job.id}/log.txt`, data);
    job.files = { ...(job.files || {}), log: `media/${job.id}/log.txt` };
  } catch {
    /* logging must never fail a job */
  }
}

export async function ensureLocal(config, jobId, name) {
  const path = workPath(config, jobId, name);
  try {
    const info = await stat(path);
    if (info.size > 0) return path;
  } catch {
    /* fetch from durable storage */
  }
  const data = await getBuffer(`media/${jobId}/${name}`);
  if (!data) throw new PipelineError("FILE_NOT_FOUND", `Missing ${name} for this job.`, 409);
  await ensureWorkDir(config, jobId);
  await writeFile(path, data);
  return path;
}

async function putMedia(config, jobId, name) {
  const path = workPath(config, jobId, name);
  const data = await readFile(path);
  await setBuffer(`media/${jobId}/${name}`, data);
  return path;
}

function ytdlpBaseArgs(config, bins, extractorArgs = "") {
  const args = [
    "--no-playlist",
    "--no-warnings",
    "--no-progress",
    "--socket-timeout",
    "20",
    "--retries",
    "3",
    "--ffmpeg-location",
    bins.ffmpeg,
    // yt-dlp enables only Deno by default. The server ships Node, so point it
    // at the running Node binary; without a JS runtime YouTube falls back to a
    // reduced client set that is challenged much more often.
    "--js-runtimes",
    `node:${process.execPath}`,
  ];
  if (config.ytdlpProxy) args.push("--proxy", config.ytdlpProxy);
  if (config.ytdlpCookiesB64) {
    args.push("--cookies", join(config.workRoot, "cookies.txt"));
  }
  const extractor = extractorArgs || config.ytdlpExtractorArgs;
  if (extractor) args.push("--extractor-args", extractor);
  if (config.ytdlpUserAgent) args.push("--user-agent", config.ytdlpUserAgent);
  return args;
}

const COOKIE_STATE_KEY = "auth/cookies.json";

function cookieSource(config) {
  const text = Buffer.from(config.ytdlpCookiesB64, "base64").toString("utf8");
  return { text, hash: createHash("sha256").update(text).digest("hex") };
}

async function prepareCookies(config) {
  if (!config.ytdlpCookiesB64) return;
  const path = join(config.workRoot, "cookies.txt");
  try {
    const info = await stat(path);
    if (info.size > 0) return;
  } catch {
    /* first request on this instance */
  }
  await mkdir(config.workRoot, { recursive: true });
  const source = cookieSource(config);
  let text = source.text;
  try {
    // yt-dlp rotates PSIDCC/SIDCC-style cookies. Keep the latest jar in
    // Blobs so a cold start resumes from it instead of the stale env copy.
    const saved = await getJSON(COOKIE_STATE_KEY);
    if (
      saved &&
      saved.source_hash === source.hash &&
      typeof saved.cookies === "string" &&
      saved.cookies.includes("\t")
    ) {
      text = saved.cookies;
    }
  } catch {
    /* fall back to the environment copy */
  }
  await writeFile(path, text, { encoding: "utf8", mode: 0o600 });
}

async function persistCookies(config) {
  if (!config.ytdlpCookiesB64) return;
  try {
    const text = await readFile(join(config.workRoot, "cookies.txt"), "utf8");
    if (!text.includes("\t")) return;
    await setJSON(COOKIE_STATE_KEY, {
      source_hash: cookieSource(config).hash,
      updated_at: new Date().toISOString(),
      cookies: text,
    });
  } catch {
    /* cookie state is an optimization; never fail a job over it */
  }
}

function friendlyYtdlpError(error, config) {
  if (error instanceof TimeoutError || error.name === "TimeoutError") {
    return new PipelineError("TIMEOUT", "The YouTube download timed out. Try again or use a shorter video.", 504);
  }
  const text = `${error.stderr || ""}\n${error.message || ""}`;
  let failure;
  if (/Sign in to confirm|not a bot|cookies/i.test(text)) {
    failure = new PipelineError(
      "DOWNLOAD_FAILED",
      config?.ytdlpCookiesB64
        ? "YouTube rejected the saved session. Refresh YTDLP_COOKIES_B64 in Netlify and redeploy."
        : "YouTube asked this server to sign in. Set YTDLP_COOKIES_B64 in Netlify environment variables and redeploy.",
      502,
    );
  } else if (/Private video|Video unavailable|age-restricted|members-only/i.test(text)) {
    failure = new PipelineError("DOWNLOAD_FAILED", "That video is private, unavailable, or age-restricted.", 502);
  } else {
    failure = new PipelineError("DOWNLOAD_FAILED", `yt-dlp could not download the video. ${tail(text, 900)}`, 502);
  }
  // Keep the raw tool output in the job log; the public message stays friendly.
  failure.detail = tail(text, 8000);
  return failure;
}

export async function fetchMetadata(config, url) {
  const bins = await ensureBinaries(config);
  await prepareCookies(config);
  const args = [...ytdlpBaseArgs(config, bins), "--dump-single-json", "--skip-download", url];
  let result;
  try {
    result = await runCommand(bins.ytdlp, args, { timeoutMs: config.downloadTimeout });
  } catch (error) {
    throw friendlyYtdlpError(error, config);
  } finally {
    await persistCookies(config);
  }
  const line = result.stdout
    .split("\n")
    .map((value) => value.trim())
    .filter(Boolean)
    .at(-1);
  if (!line) throw new PipelineError("DOWNLOAD_FAILED", "yt-dlp returned no metadata.", 502);
  let meta;
  try {
    meta = JSON.parse(line);
  } catch {
    throw new PipelineError("DOWNLOAD_FAILED", "yt-dlp returned unreadable metadata.", 502);
  }
  if (Array.isArray(meta.entries) || meta._type === "playlist") {
    throw new PipelineError("INVALID_URL", "Playlists are not supported; submit one video URL.", 400);
  }
  if (meta.is_live || meta.live_status === "is_live") {
    throw new PipelineError("DOWNLOAD_FAILED", "Live streams are not supported.", 502);
  }
  const duration = Number(meta.duration);
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new PipelineError("DOWNLOAD_FAILED", "Could not determine the video duration.", 502);
  }
  if (duration > config.maxDuration) {
    throw new PipelineError(
      "VIDEO_TOO_LONG",
      `Video is ${Math.round(duration)}s; the hosted limit is ${config.maxDuration}s.`,
      422,
    );
  }
  return {
    title: String(meta.title || "Untitled").slice(0, 300),
    duration,
    thumbnail: typeof meta.thumbnail === "string" ? meta.thumbnail : null,
    videoId: meta.id || null,
  };
}

async function downloadToFile(url, destination, timeoutMs = 30000, maxBytes = 15 * 1024 * 1024) {
  const response = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0 SlowVerbStudio/1.0" },
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "follow",
  });
  if (!response.ok || !response.body) throw new Error(`thumbnail HTTP ${response.status}`);
  const length = Number(response.headers.get("content-length") || 0);
  if (length && length > maxBytes) throw new Error("thumbnail is too large");
  const stream = Readable.fromWeb(response.body);
  let received = 0;
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received > maxBytes) callback(new Error("thumbnail is too large"));
      else callback(null, chunk);
    },
  });
  await streamPipeline(stream, limiter, createWriteStream(destination));
}

export async function fetchThumbnail(config, job, meta) {
  const bins = await ensureBinaries(config);
  const source = workPath(config, job.id, "thumb.source");
  const target = workPath(config, job.id, "thumb.jpg");
  let downloaded = false;
  const candidates = [];
  if (meta.thumbnail) candidates.push(meta.thumbnail);
  if (meta.videoId) {
    candidates.push(`https://i.ytimg.com/vi/${meta.videoId}/maxresdefault.jpg`);
    candidates.push(`https://i.ytimg.com/vi/${meta.videoId}/hqdefault.jpg`);
  }
  for (const candidate of candidates) {
    try {
      await downloadToFile(candidate, source);
      downloaded = true;
      break;
    } catch {
      /* try the next thumbnail URL */
    }
  }
  if (downloaded) {
    try {
      await runCommand(
        bins.ffmpeg,
        ["-hide_banner", "-nostdin", "-y", "-i", source, "-frames:v", "1", "-q:v", "3", target],
        { timeoutMs: 60000 },
      );
    } catch {
      downloaded = false;
    }
  }
  if (!downloaded) {
    await runBuilt(
      buildPlaceholderThumbArgs({
        ffmpeg: bins.ffmpeg,
        output: target,
        width: config.videoWidth,
        height: config.videoHeight,
      }),
      { timeoutMs: 60000 },
    );
  }
  await rm(source, { force: true });
  await putMedia(config, job.id, "thumb.jpg");
  job.files = { ...(job.files || {}), thumbnail: `media/${job.id}/thumb.jpg` };
  return target;
}

export async function downloadAudio(config, job) {
  const bins = await ensureBinaries(config);
  await prepareCookies(config);
  const directory = join(config.workRoot, job.id);
  const template = join(directory, "audio.%(ext)s");
  const args = [
    ...ytdlpBaseArgs(config, bins),
    "-f",
    "bestaudio/best",
    "--max-filesize",
    "200M",
    "-o",
    template,
    "--print",
    "after_move:filepath",
    job.url,
  ];
  let result;
  try {
    result = await runCommand(bins.ytdlp, args, { timeoutMs: config.downloadTimeout });
  } catch (error) {
    throw friendlyYtdlpError(error, config);
  } finally {
    await persistCookies(config);
  }
  const reported = result.stdout
    .split("\n")
    .map((value) => value.trim())
    .filter(Boolean)
    .at(-1);
  let path = reported && reported.startsWith(directory) ? reported : null;
  if (!path) {
    const entries = await readdir(directory).catch(() => []);
    const found = entries.find(
      (name) => name.startsWith("audio.") && !name.endsWith(".part") && !name.endsWith(".ytdl"),
    );
    if (found) path = join(directory, found);
  }
  if (!path) throw new PipelineError("DOWNLOAD_FAILED", "yt-dlp did not produce an audio file.", 502);
  // Keep the original bestaudio stream (usually Opus/M4A) instead of
  // transcoding to MP3. Every preview then starts from a lossless decode.
  const finalPath = join(directory, "audio.source");
  if (path !== finalPath) await rename(path, finalPath);
  await putMedia(config, job.id, "audio.source");
  job.files = { ...(job.files || {}), audio: `media/${job.id}/audio.source` };
  return finalPath;
}

/** The builders return a full argv with the binary at index 0. */
async function runBuilt(args, options) {
  return runCommand(args[0], args.slice(1), options);
}

export async function processAudio(config, job, { slow, reverb, bass }) {
  const bins = await ensureBinaries(config);
  const input = await ensureLocal(config, job.id, "audio.source");
  const output = workPath(config, job.id, "processed.wav");
  const temp = workPath(config, job.id, "processed.tmp.wav");
  await runBuilt(
    buildProcessAudioArgs({
      ffmpeg: bins.ffmpeg,
      input,
      output: temp,
      slow,
      reverb,
      bass,
      sampleRate: config.sampleRate,
      threads: config.ffmpegThreads,
    }),
    { timeoutMs: config.ffmpegTimeout },
  );
  await rename(temp, output);
  const duration = await probeDuration(bins.ffmpeg, output);
  await putMedia(config, job.id, "processed.wav");
  job.files = { ...(job.files || {}), processed_audio: `media/${job.id}/processed.wav` };
  return duration;
}

export async function composeVideo(config, job, { overlays, duration }) {
  const bins = await ensureBinaries(config);
  const image = await ensureLocal(config, job.id, "thumb.jpg");
  const audio = await ensureLocal(config, job.id, "processed.wav");
  const output = workPath(config, job.id, "output.mp4");
  const temp = workPath(config, job.id, "output.tmp.mp4");
  const textFiles = [];
  await ensureWorkDir(config, job.id);
  for (const [index, overlay] of overlays.entries()) {
    if (overlay.box_color) validateColor(overlay.box_color, "box_color");
    validateColor(overlay.color, "color");
    const file = workPath(config, job.id, `overlay_${String(index).padStart(3, "0")}.txt`);
    await writeFile(file, overlay.text, "utf8");
    textFiles.push(file);
  }
  try {
    await runBuilt(
      buildComposeArgs({
        ffmpeg: bins.ffmpeg,
        image,
        audio,
        output: temp,
        overlays,
        textFiles,
        duration,
        width: config.videoWidth,
        height: config.videoHeight,
        fps: config.videoFps,
        x264Preset: config.x264Preset,
        crf: config.x264Crf,
        audioBitrate: config.audioBitrate,
        sampleRate: config.sampleRate,
        threads: config.ffmpegThreads,
        fontFile: config.fontFile,
      }),
      { timeoutMs: config.ffmpegTimeout },
    );
    await rename(temp, output);
  } finally {
    await Promise.all(textFiles.map((file) => rm(file, { force: true })));
  }
  await putMedia(config, job.id, "output.mp4");
  job.files = { ...(job.files || {}), video: `media/${job.id}/output.mp4` };
  return output;
}
