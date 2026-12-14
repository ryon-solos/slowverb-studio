/* Build the static UI and stage the native tools used by the Netlify server.
 *
 * FFmpeg is the static John Van Sickle build redistributed by ffbinaries.
 * Version 5.1.1 is pinned because it includes the drawtext filter used for
 * overlays. Newer johnvansickle builds in that repository omit drawtext.
 * yt-dlp is pinned too so a deploy is reproducible; override either URL or
 * version with environment variables if a pinned release ever disappears.
 */
import { execFile } from "node:child_process";
import {
  chmod,
  copyFile,
  mkdir,
  readFile,
  rename,
  stat,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import AdmZip from "adm-zip";

const execFileAsync = promisify(execFile);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dist = join(root, "dist");
const serverDir = join(root, "netlify", "server");
const binDir = join(serverDir, "bin");
const assetsDir = join(serverDir, "assets");
const tempDir = join(root, ".netlify-build-tmp");

const FFMPEG_VERSION = "5.1.1";
const FFMPEG_URL =
  process.env.FFMPEG_URL ||
  `https://github.com/ffbinaries/ffbinaries-prebuilt/releases/download/v5.1/ffmpeg-5.1-linux-64.zip`;
const YTDLP_VERSION = process.env.YTDLP_VERSION || "2026.12.12";
const YTDLP_URL =
  process.env.YTDLP_URL ||
  `https://github.com/yt-dlp/yt-dlp/releases/download/${YTDLP_VERSION}/yt-dlp_linux`;

const FFMPEG_MIN_BYTES = 50 * 1024 * 1024;
const YTDLP_MIN_BYTES = 5 * 1024 * 1024;

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function readVersions() {
  try {
    return JSON.parse(await readFile(join(binDir, ".versions.json"), "utf8"));
  } catch {
    return {};
  }
}

async function download(url, destination) {
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      console.log(`download (${attempt}/3): ${url}`);
      const response = await fetch(url, {
        redirect: "follow",
        signal: AbortSignal.timeout(10 * 60 * 1000),
        headers: { "User-Agent": "slowverb-studio-build/1.0" },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`);
      const data = Buffer.from(await response.arrayBuffer());
      if (!data.length) throw new Error(`empty download from ${url}`);
      await writeFile(destination, data);
      return data.length;
    } catch (error) {
      lastError = error;
      console.warn(`download failed: ${error.message}`);
    }
  }
  throw lastError;
}

async function verifyFfmpeg(path) {
  const { stdout } = await execFileAsync(path, ["-hide_banner", "-version"], {
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (!stdout.includes("ffmpeg version")) throw new Error("ffmpeg did not report a version");
  const { stdout: filters } = await execFileAsync(path, ["-hide_banner", "-filters"], {
    timeout: 30_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (!/drawtext/.test(filters)) {
    throw new Error("the downloaded FFmpeg build does not include the drawtext filter");
  }
  const { stdout: encoders } = await execFileAsync(path, ["-hide_banner", "-encoders"], {
    timeout: 30_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  for (const codec of ["libx264", "libmp3lame", "aac"]) {
    if (!encoders.includes(codec)) throw new Error(`FFmpeg is missing the ${codec} encoder`);
  }
  return stdout.split("\n")[0].trim();
}

async function verifyYtdlp(path) {
  const { stdout } = await execFileAsync(path, ["--version"], {
    timeout: 30_000,
    maxBuffer: 1 * 1024 * 1024,
  });
  return stdout.trim();
}

async function stageFfmpeg(versions) {
  const target = join(binDir, "ffmpeg");
  const zipPath = join(tempDir, "ffmpeg.zip");
  const marker = `ffmpeg:${FFMPEG_VERSION}:${FFMPEG_URL}`;
  if (
    (await exists(target)) &&
    (await stat(target)).size >= FFMPEG_MIN_BYTES &&
    versions.ffmpeg === marker
  ) {
    await verifyFfmpeg(target);
    console.log("ffmpeg: cached");
    return marker;
  }

  await download(FFMPEG_URL, zipPath);
  const zip = new AdmZip(zipPath);
  const entry = zip
    .getEntries()
    .find((candidate) => !candidate.isDirectory && candidate.entryName.split("/").at(-1) === "ffmpeg");
  if (!entry) throw new Error("ffmpeg binary not found inside the downloaded archive");
  const data = entry.getData();
  if (data.length < FFMPEG_MIN_BYTES) throw new Error("the downloaded ffmpeg binary is unexpectedly small");

  const tempTarget = `${target}.tmp-${process.pid}`;
  await writeFile(tempTarget, data, { mode: 0o755 });
  await chmod(tempTarget, 0o755);
  await rename(tempTarget, target);
  const description = await verifyFfmpeg(target);
  console.log(`ffmpeg: ${description}`);
  return marker;
}

async function stageYtdlp(versions) {
  const target = join(binDir, "yt-dlp");
  const downloadPath = join(tempDir, "yt-dlp");
  const marker = `yt-dlp:${YTDLP_VERSION}:${YTDLP_URL}`;
  if (
    (await exists(target)) &&
    (await stat(target)).size >= YTDLP_MIN_BYTES &&
    versions.ytdlp === marker
  ) {
    console.log("yt-dlp: cached");
    return marker;
  }

  await download(YTDLP_URL, downloadPath);
  const info = await stat(downloadPath);
  if (info.size < YTDLP_MIN_BYTES) throw new Error("the downloaded yt-dlp binary is unexpectedly small");
  const tempTarget = `${target}.tmp-${process.pid}`;
  await chmod(downloadPath, 0o755);
  await rename(downloadPath, tempTarget);
  await rename(tempTarget, target);
  await chmod(target, 0o755);
  const version = await verifyYtdlp(target);
  console.log(`yt-dlp: ${version}`);
  return marker;
}

async function stageAssets() {
  const font = join(assetsDir, "DejaVuSans-Bold.ttf");
  if (!existsSync(font)) {
    throw new Error(`missing font asset: ${font}`);
  }
  const openapi = join(assetsDir, "openapi.json");
  if (!existsSync(openapi)) {
    throw new Error(`missing OpenAPI asset: ${openapi}`);
  }
  await copyFile(join(root, "AGENTS.md"), join(assetsDir, "AGENTS.md"));
}

async function buildStatic() {
  await mkdir(dist, { recursive: true });
  await copyFile(join(root, "app", "static", "index.html"), join(dist, "index.html"));
  await writeFile(
    join(dist, "_headers"),
    [
      "/*",
      "  X-Frame-Options: DENY",
      "  X-Content-Type-Options: nosniff",
      "  Referrer-Policy: no-referrer",
      "",
    ].join("\n"),
    "utf8",
  );
  console.log("static UI: dist/index.html");
}

async function main() {
  await mkdir(binDir, { recursive: true });
  await mkdir(assetsDir, { recursive: true });
  await mkdir(tempDir, { recursive: true });

  await buildStatic();
  await stageAssets();

  const versions = await readVersions();
  versions.ffmpeg = await stageFfmpeg(versions);
  versions.ytdlp = await stageYtdlp(versions);
  await writeFile(join(binDir, ".versions.json"), `${JSON.stringify(versions, null, 2)}\n`, "utf8");

  console.log("build complete");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
