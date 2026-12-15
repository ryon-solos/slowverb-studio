/* YouTube URL validation and safe download filenames. */

export const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
export const ALLOWED_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be",
  "www.youtu.be",
]);

export class InputError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function validateYouTubeUrl(input) {
  const raw = String(input ?? "").trim();
  if (!raw || raw.length > 2048) {
    throw new InputError("INVALID_URL", "Provide a single-video URL from youtube.com or youtu.be.");
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new InputError("INVALID_URL", "The URL could not be parsed.");
  }

  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new InputError("INVALID_URL", "Only http(s) YouTube URLs are accepted.");
  }
  if (parsed.username || parsed.password) {
    throw new InputError("INVALID_URL", "URLs containing credentials are not accepted.");
  }
  if (parsed.port && parsed.port !== "80" && parsed.port !== "443") {
    throw new InputError("INVALID_URL", "Unexpected port in YouTube URL.");
  }

  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!ALLOWED_HOSTS.has(host)) {
    throw new InputError("INVALID_URL", "Only youtube.com and youtu.be domains are accepted.");
  }

  let videoId = null;
  if (host === "youtu.be" || host === "www.youtu.be") {
    const segments = parsed.pathname.split("/").filter(Boolean);
    if (segments.length === 1) videoId = segments[0];
  } else {
    const path = parsed.pathname.replace(/\/+$/, "") || "/";
    if (path === "/watch") {
      videoId = parsed.searchParams.get("v");
    } else if (path.startsWith("/shorts/")) {
      videoId = path.slice("/shorts/".length).split("/")[0];
    } else if (path.startsWith("/live/")) {
      videoId = path.slice("/live/".length).split("/")[0];
    } else if (path.startsWith("/embed/")) {
      videoId = path.slice("/embed/".length).split("/")[0];
    } else if (path.startsWith("/v/")) {
      videoId = path.slice("/v/".length).split("/")[0];
    }
  }

  if (!videoId || !VIDEO_ID_RE.test(videoId)) {
    throw new InputError(
      "INVALID_URL",
      "Unsupported YouTube URL. Use https://www.youtube.com/watch?v=VIDEO_ID or https://youtu.be/VIDEO_ID.",
    );
  }
  return `https://www.youtube.com/watch?v=${videoId}`;
}

export function sanitizeFilename(title, fallback = "slowverb", maxLen = 80) {
  let text = String(title ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Za-z0-9 ._-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/[ ]+/g, " ")
    .replace(/^[ ._-]+|[ ._-]+$/g, "");
  if (!text || text === "." || text === "..") return fallback;
  return text.slice(0, maxLen).replace(/^[ ._-]+|[ ._-]+$/g, "") || fallback;
}

export function unicodeFilename(title, fallback = "slowverb", maxLen = 80) {
  let text = String(title ?? "")
    .replace(/[\x00-\x1f\x7f"\\/:*?<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[ ._-]+|[ ._-]+$/g, "");
  if (!text) text = fallback;
  return text.slice(0, maxLen).replace(/^[ ._-]+|[ ._-]+$/g, "") || fallback;
}

function stripExtension(name) {
  return name.replace(/\.(mp4|wav|jpg|jpeg)$/i, "") || "slowverb";
}

export function contentDisposition(title, extension = "mp4") {
  const ascii = stripExtension(sanitizeFilename(title));
  const utf8 = encodeURIComponent(stripExtension(unicodeFilename(title)));
  const suffix = `.${extension}`;
  return `attachment; filename="${ascii}${suffix}"; filename*=UTF-8''${utf8}${suffix}`;
}

export function inlineDisposition(title, extension = "mp4") {
  const ascii = stripExtension(sanitizeFilename(title));
  return `inline; filename="${ascii}.${extension}"`;
}
