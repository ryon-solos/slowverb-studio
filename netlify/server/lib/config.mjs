/* SlowVerb Studio — Netlify Server configuration.
 *
 * The Netlify runtime is a long-lived Node.js process with a read-only code
 * directory and a writable, per-instance /tmp. Binaries are copied out of the
 * bundle into /tmp before they are executed because deploy files do not keep
 * their executable bit reliably.
 */
import { existsSync } from "node:fs";
import { access, copyFile, mkdir, chmod, readdir, rename } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const DEFAULT_SLOW = 0.85;
export const DEFAULT_REVERB = {
  in_gain: 0.8,
  out_gain: 0.9,
  delays: [1000, 1800],
  decays: [0.3, 0.25],
};
export const MAX_OVERLAYS = 10;

function intEnv(name, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value < min || value > max) return fallback;
  return value;
}

function floatEnv(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number.parseFloat(raw);
  if (!Number.isFinite(value) || value < min || value > max) return fallback;
  return value;
}

function firstExisting(candidates) {
  return candidates.find((candidate) => existsSync(candidate)) || null;
}

export function makeConfig(serverDir) {
  const root = resolve(serverDir, "..", "..");
  const binCandidates = [
    join(serverDir, "bin"),
    join(process.cwd(), "netlify", "server", "bin"),
    join(root, "netlify", "server", "bin"),
  ];
  const assetCandidates = [
    join(serverDir, "assets"),
    join(process.cwd(), "netlify", "server", "assets"),
    join(root, "netlify", "server", "assets"),
  ];
  const config = {
    serverDir,
    root,
    binDir: firstExisting(binCandidates),
    assetsDir: firstExisting(assetCandidates),
    workRoot: join(tmpdir(), "slowverb"),
    binCache: join(tmpdir(), "slowverb-bin"),
    sampleRate: intEnv("SAMPLE_RATE", 44100, 8000),
    audioBitrate: process.env.AUDIO_BITRATE || "192k",
    videoWidth: intEnv("VIDEO_WIDTH", 1920, 16),
    videoHeight: intEnv("VIDEO_HEIGHT", 1080, 16),
    videoFps: intEnv("VIDEO_FPS", 30, 1, 120),
    x264Preset: process.env.X264_PRESET || "veryfast",
    x264Crf: intEnv("X264_CRF", 23, 0, 51),
    ffmpegThreads: intEnv("FFMPEG_THREADS", 2, 1, 16),
    maxOverlays: intEnv("MAX_OVERLAYS", MAX_OVERLAYS, 1, 20),
    maxDuration: intEnv("MAX_DURATION_SECONDS", 600, 1),
    ffmpegTimeout: intEnv("FFMPEG_TIMEOUT", 600, 10) * 1000,
    downloadTimeout: intEnv("DOWNLOAD_TIMEOUT", 600, 10) * 1000,
    retentionDays: floatEnv("RETENTION_DAYS", 7, 0, 3650),
    defaultSlow: floatEnv("DEFAULT_SLOW", DEFAULT_SLOW, 0.5, 1),
    defaultReverb: {
      in_gain: floatEnv("DEFAULT_REVERB_IN_GAIN", DEFAULT_REVERB.in_gain, 0, 1),
      out_gain: floatEnv("DEFAULT_REVERB_OUT_GAIN", DEFAULT_REVERB.out_gain, 0, 1),
      delays: (process.env.DEFAULT_REVERB_DELAYS || "1000|1800")
        .split("|")
        .map((v) => Number.parseInt(v, 10))
        .filter((v) => Number.isFinite(v) && v >= 0 && v <= 5000)
        .slice(0, 4),
      decays: (process.env.DEFAULT_REVERB_DECAYS || "0.3|0.25")
        .split("|")
        .map((v) => Number.parseFloat(v))
        .filter((v) => Number.isFinite(v) && v >= 0 && v <= 1)
        .slice(0, 4),
    },
    ytdlpExtractorArgs: process.env.YTDLP_EXTRACTOR_ARGS || "",
    ytdlpCookiesB64: process.env.YTDLP_COOKIES_B64 || "",
    ytdlpProxy: process.env.YTDLP_PROXY || process.env.HTTPS_PROXY || "",
    ytdlpUserAgent: process.env.YTDLP_USER_AGENT || "",
    ytdlpBin: process.env.YTDLP_BIN || "",
    ffmpegBin: process.env.FFMPEG_BIN || "",
    fontFile: null,
  };
  config.fontFile = fontPath(config);
  return config;
}

let binaryPromise = null;
let cachedBinaries = null;
let binaryError = null;

async function copyExecutable(source, destination) {
  await mkdir(dirname(destination), { recursive: true });
  const tmp = `${destination}.tmp-${process.pid}`;
  await copyFile(source, tmp);
  await chmod(tmp, 0o755);
  await rename(tmp, destination);
  await chmod(destination, 0o755);
}

async function usable(path) {
  try {
    await access(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function assertRuns(command, args, label) {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, { timeout: 15000 });
    return `${stdout}${stderr}`.trim();
  } catch (error) {
    throw new Error(`${label} is not executable: ${error.message}`);
  }
}

export async function ensureBinaries(config) {
  if (cachedBinaries) return cachedBinaries;
  if (binaryError) throw binaryError;
  if (!binaryPromise) {
    binaryPromise = (async () => {
      const result = {};
      const specs = [
        { name: "ffmpeg", env: config.ffmpegBin, probe: ["-version"], label: "FFmpeg" },
        { name: "yt-dlp", env: config.ytdlpBin, probe: ["--version"], label: "yt-dlp" },
      ];
      for (const spec of specs) {
        const bundled = config.binDir ? join(config.binDir, spec.name) : null;
        const cached = join(config.binCache, spec.name);
        let command = null;
        if (bundled && existsSync(bundled)) {
          if (!(await usable(cached))) {
            await copyExecutable(bundled, cached);
          }
          command = cached;
        } else if (spec.env) {
          command = spec.env;
        } else {
          command = spec.name;
        }
        await assertRuns(command, spec.probe, spec.label);
        result[spec.name === "yt-dlp" ? "ytdlp" : "ffmpeg"] = command;
      }
      cachedBinaries = result;
      return result;
    })()
      .catch((error) => {
        binaryError = error;
        throw error;
      })
      .finally(() => {
        binaryPromise = null;
      });
  }
  return binaryPromise;
}

export async function binariesPresent(config) {
  if (cachedBinaries) return { ffmpeg: true, ytdlp: true };
  const checks = [
    ["ffmpeg", config.ffmpegBin],
    ["ytdlp", config.ytdlpBin],
  ];
  const result = {};
  for (const [key, envPath] of checks) {
    if (envPath) {
      result[key] = await usable(envPath).catch(() => false);
      continue;
    }
    const bundled = config.binDir ? join(config.binDir, key === "ytdlp" ? "yt-dlp" : "ffmpeg") : null;
    result[key] = Boolean(bundled && existsSync(bundled));
  }
  return result;
}

export function fontPath(config) {
  if (!config.assetsDir) return null;
  const path = join(config.assetsDir, "DejaVuSans-Bold.ttf");
  return existsSync(path) ? path : null;
}

export function agentsPath(config) {
  if (!config.assetsDir) return null;
  const path = join(config.assetsDir, "AGENTS.md");
  return existsSync(path) ? path : null;
}

export function openapiPath(config) {
  const candidates = [];
  if (config.assetsDir) candidates.push(join(config.assetsDir, "openapi.json"));
  if (config.serverDir) candidates.push(join(config.serverDir, "openapi.json"));
  candidates.push(join(process.cwd(), "netlify", "server", "openapi.json"));
  return firstExisting(candidates);
}

export async function clearWorkRoot(config) {
  await mkdir(config.workRoot, { recursive: true });
  try {
    const entries = await readdir(config.workRoot, { withFileTypes: true });
    await Promise.all(
      entries.map(async (entry) => {
        const { rm } = await import("node:fs/promises");
        await rm(join(config.workRoot, entry.name), { recursive: true, force: true });
      }),
    );
  } catch {
    /* best effort */
  }
}
