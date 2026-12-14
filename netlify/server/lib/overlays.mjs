/* Overlay validation and FFmpeg filter builders. */

export const PRESETS = {
  "top-left": ["{margin}", "{margin}"],
  "top-center": ["(w-text_w)/2", "{margin}"],
  "top-right": ["w-text_w-{margin}", "{margin}"],
  "center-left": ["{margin}", "(h-text_h)/2"],
  center: ["(w-text_w)/2", "(h-text_h)/2"],
  "center-right": ["w-text_w-{margin}", "(h-text_h)/2"],
  "bottom-left": ["{margin}", "h-text_h-{margin}"],
  "bottom-center": ["(w-text_w)/2", "h-text_h-{margin}"],
  "bottom-right": ["w-text_w-{margin}", "h-text_h-{margin}"],
};

const COLOR_RE = /^(?:0x[0-9A-Fa-f]{6,8}|#[0-9A-Fa-f]{6,8}|[A-Za-z]{2,20})(?:@(?:0(?:\.\d+)?|1(?:\.0+)?))?$/;

export class OverlayError extends Error {
  constructor(message) {
    super(message);
    this.code = "INVALID_OVERLAY";
    this.status = 400;
  }
}

export function validateColor(value, field = "color") {
  const text = String(value ?? "").trim();
  if (!COLOR_RE.test(text)) {
    throw new OverlayError(`${field} must look like 'white', 'white@0.6', '#ffffff' or '0xFFFFFF'.`);
  }
  return text;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function numberInRange(value, min, max, label) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max) {
    throw new OverlayError(`${label} must be between ${min} and ${max}.`);
  }
  return number;
}

function assertOnlyKeys(object, allowed) {
  for (const key of Object.keys(object)) {
    if (!allowed.has(key)) throw new OverlayError(`Unknown overlay field '${key}'.`);
  }
}

export function validateOverlay(raw, { width = 1920, height = 1080 } = {}) {
  if (!isPlainObject(raw)) throw new OverlayError("Each overlay must be an object.");
  assertOnlyKeys(
    raw,
    new Set([
      "text",
      "x",
      "y",
      "preset",
      "size",
      "font_size",
      "color",
      "font_color",
      "start",
      "start_time",
      "end",
      "end_time",
      "box",
      "box_background",
      "background",
      "box_color",
      "background_color",
      "box_border",
    ]),
  );

  const textValue = raw.text;
  if (typeof textValue !== "string") throw new OverlayError("text must be a string.");
  const text = textValue.trim();
  if (!text) throw new OverlayError("text must not be empty.");
  if (text.length > 200) throw new OverlayError("text must be 200 characters or fewer.");
  if (text.includes("\x00")) throw new OverlayError("text must not contain NUL bytes.");

  const size = Math.trunc(numberInRange(raw.size ?? raw.font_size ?? 48, 8, 200, "size"));
  const colorValue = raw.color ?? raw.font_color ?? "white@0.9";
  if (typeof colorValue !== "string") throw new OverlayError("color must be a string.");
  const color = validateColor(colorValue, "color");
  const start = numberInRange(raw.start ?? raw.start_time ?? 0, 0, 100000, "start");

  let preset = raw.preset ?? null;
  if (preset !== null && !Object.hasOwn(PRESETS, preset)) {
    throw new OverlayError(`Unknown preset '${preset}'.`);
  }
  const hasX = raw.x !== undefined && raw.x !== null;
  const hasY = raw.y !== undefined && raw.y !== null;
  if (preset !== null && (hasX || hasY)) {
    throw new OverlayError("Use either preset or x/y, not both.");
  }
  let x = null;
  let y = null;
  if (hasX !== hasY) throw new OverlayError("x and y must be provided together (or use preset).");
  if (hasX) {
    x = Math.trunc(numberInRange(raw.x, 0, width, "x"));
    y = Math.trunc(numberInRange(raw.y, 0, height, "y"));
  } else if (preset === null) {
    preset = "bottom-right";
  }

  let end = raw.end ?? raw.end_time ?? "duration";
  if (end !== "duration" && end !== null) {
    if (typeof end !== "number" && typeof end !== "string") {
      throw new OverlayError("end must be seconds, 'duration', or null.");
    }
    end = numberInRange(end, 0, 100000, "end");
    if (end <= start) throw new OverlayError("end must be greater than start.");
  } else {
    end = "duration";
  }

  const boxValue = raw.box ?? raw.box_background ?? raw.background ?? false;
  if (typeof boxValue !== "boolean") throw new OverlayError("box must be true or false.");
  const box = boxValue;
  const boxColorValue = raw.box_color ?? raw.background_color ?? "black@0.5";
  if (typeof boxColorValue !== "string") throw new OverlayError("box_color must be a string.");
  const boxColor = validateColor(boxColorValue, "box_color");
  const boxBorder = Math.trunc(numberInRange(raw.box_border ?? 8, 0, 100, "box_border"));

  return { text, x, y, preset, size, color, start, end, box, box_color: boxColor, box_border: boxBorder };
}

export function validateOverlays(raw, limits = {}) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new OverlayError("overlays must be an array.");
  const max = limits.maxOverlays ?? 10;
  if (raw.length > max) throw new OverlayError(`At most ${max} overlays are allowed.`);
  return raw.map((overlay) => validateOverlay(overlay, limits));
}

export function fmtNum(value) {
  if (Number.isInteger(value)) return String(value);
  const text = Number(value).toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
  return text === "" || text === "-0" ? "0" : text;
}

export function escapeFilterValue(value) {
  let out = String(value);
  for (const char of ["\\", "'", ":", ",", ";", "[", "]", "%"]) {
    out = out.split(char).join(`\\${char}`);
  }
  return out;
}

export function presetToXY(preset, margin = 40) {
  const pair = PRESETS[preset];
  if (!pair) throw new OverlayError(`Unknown preset '${preset}'.`);
  return [pair[0].replaceAll("{margin}", String(margin)), pair[1].replaceAll("{margin}", String(margin))];
}

export function buildAudioFilter(slow, reverb, sampleRate = 44100) {
  if (!(slow >= 0.5 && slow <= 1)) throw new Error("slow must be between 0.5 and 1.0.");
  if (sampleRate < 8000) throw new Error("sample_rate must be >= 8000.");
  const pitched = Math.round(sampleRate * slow);
  const reverbSpec = reverb || {};
  const parts = [
    `aresample=${sampleRate}`,
    `asetrate=${pitched}`,
    `aresample=${sampleRate}`,
    `atempo=${fmtNum(Number(slow.toFixed(6)))}`,
  ];
  if (Array.isArray(reverbSpec.delays) && reverbSpec.delays.length) {
    const delays = reverbSpec.delays.map((d) => Math.trunc(d)).join("|");
    const decays = reverbSpec.decays.map((d) => fmtNum(Number(d))).join("|");
    parts.push(
      `aecho=${fmtNum(Number(reverbSpec.in_gain))}:${fmtNum(Number(reverbSpec.out_gain))}:${delays}:${decays}`,
    );
  }
  return parts.join(",");
}

export function buildDrawtextFilter(overlay, textFile, fontFile = null, duration = null) {
  const end = overlay.end === "duration" ? (duration ?? overlay.start + 3600) : overlay.end;
  if (end <= overlay.start) throw new OverlayError("overlay end must be greater than start.");
  const [x, y] =
    overlay.x !== null && overlay.x !== undefined
      ? [String(overlay.x), String(overlay.y)]
      : presetToXY(overlay.preset || "bottom-right");
  const options = [
    `textfile=${escapeFilterValue(textFile)}`,
    fontFile ? `fontfile=${escapeFilterValue(fontFile)}` : "font=DejaVu Sans",
    `fontsize=${Math.trunc(overlay.size)}`,
    `fontcolor=${overlay.color}`,
    `x=${x}`,
    `y=${y}`,
    `enable='between(t,${Number(overlay.start).toFixed(3)},${Number(end).toFixed(3)})'`,
  ];
  if (overlay.box) {
    options.push("box=1", `boxcolor=${overlay.box_color}`, `boxborderw=${Math.trunc(overlay.box_border)}`);
  }
  return `drawtext=${options.join(":")}`;
}

export function buildComposeFilter({ overlays = [], textFiles = [], width = 1920, height = 1080, fontFile = null, duration = null } = {}) {
  const chain = [
    `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2`,
    `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black`,
    "setsar=1",
  ];
  overlays.forEach((overlay, index) => {
    chain.push(buildDrawtextFilter(overlay, textFiles[index], fontFile, duration));
  });
  return `[0:v]${chain.join(",")}[v]`;
}

export function buildProcessAudioArgs({
  ffmpeg,
  input,
  output,
  slow,
  reverb,
  sampleRate = 44100,
  audioBitrate = "192k",
  threads = 1,
}) {
  return [
    ffmpeg,
    "-hide_banner",
    "-nostdin",
    "-y",
    "-i",
    input,
    "-vn",
    "-af",
    buildAudioFilter(slow, reverb, sampleRate),
    "-c:a",
    "libmp3lame",
    "-b:a",
    audioBitrate,
    "-threads",
    String(Math.max(1, Math.trunc(threads))),
    "-map_metadata",
    "-1",
    output,
  ];
}

export function buildComposeArgs({
  ffmpeg,
  image,
  audio,
  output,
  overlays = [],
  textFiles = [],
  duration,
  width = 1920,
  height = 1080,
  fps = 30,
  x264Preset = "veryfast",
  crf = 23,
  audioBitrate = "192k",
  threads = 2,
  fontFile = null,
}) {
  if (!(duration > 0)) throw new Error("duration must be positive.");
  const filter = buildComposeFilter({ overlays, textFiles, width, height, fontFile, duration });
  return [
    ffmpeg,
    "-hide_banner",
    "-nostdin",
    "-y",
    "-loop",
    "1",
    "-framerate",
    String(Math.trunc(fps)),
    "-i",
    image,
    "-i",
    audio,
    "-filter_complex",
    filter,
    "-map",
    "[v]",
    "-map",
    "1:a:0",
    "-t",
    Number(duration).toFixed(3),
    "-c:v",
    "libx264",
    "-preset",
    x264Preset,
    "-crf",
    String(Math.trunc(crf)),
    "-tune",
    "stillimage",
    "-pix_fmt",
    "yuv420p",
    "-g",
    String(Math.max(1, Math.trunc(fps) * 2)),
    "-c:a",
    "aac",
    "-b:a",
    audioBitrate,
    "-shortest",
    "-movflags",
    "+faststart",
    "-threads",
    String(Math.max(1, Math.trunc(threads))),
    "-map_metadata",
    "-1",
    output,
  ];
}

export function buildPlaceholderThumbArgs({ ffmpeg, output, width = 1920, height = 1080 }) {
  return [
    ffmpeg,
    "-hide_banner",
    "-nostdin",
    "-y",
    "-f",
    "lavfi",
    "-i",
    `color=c=0x101820:s=${Math.trunc(width)}x${Math.trunc(height)}`,
    "-frames:v",
    "1",
    "-q:v",
    "3",
    output,
  ];
}
