"""Pure FFmpeg command builders.

Nothing in this module touches the filesystem, the network, or subprocesses.
Every function returns a list of arguments so callers can invoke FFmpeg
without a shell (``shell=False``).

Audio chain (Pane 2)::

    aresample=SR,                            # normalise source sample rate
    asetrate=round(SR*slow),                 # pitch x slow, speed x slow
    aresample=SR,
    atempo=slow,                             # tempo x slow (pitch unchanged)
    aecho=in_gain:out_gain:delays:decays

Net effect: the signal plays at ``slow^2`` speed with pitch ``slow``; the
audio duration becomes roughly ``original / slow^2`` plus a short aecho tail
(up to the longest delay).  This is the classic asetrate + atempo slowdown.

Video chain (Pane 3)::

    [0:v]scale=W:H:force_original_aspect_ratio=decrease:force_divisible_by=2,
          pad=W:H:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,
          drawtext=...[v]

Overlay text is read from UTF-8 files (``textfile=``) rather than being
embedded in the filtergraph, which eliminates filter-injection/escaping bugs.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Sequence

# Canvas-relative positions.  drawtext evaluates ``w``/``h`` as frame size and
# ``text_w``/``text_h`` as the rendered text size, so presets stay accurate for
# any font size or text length.
POSITION_PRESETS: dict[str, tuple[str, str]] = {
    "top-left": ("{margin}", "{margin}"),
    "top-center": ("(w-text_w)/2", "{margin}"),
    "top-right": ("w-text_w-{margin}", "{margin}"),
    "center-left": ("{margin}", "(h-text_h)/2"),
    "center": ("(w-text_w)/2", "(h-text_h)/2"),
    "center-right": ("w-text_w-{margin}", "(h-text_h)/2"),
    "bottom-left": ("{margin}", "h-text_h-{margin}"),
    "bottom-center": ("(w-text_w)/2", "h-text_h-{margin}"),
    "bottom-right": ("w-text_w-{margin}", "h-text_h-{margin}"),
}
PRESET_NAMES = tuple(POSITION_PRESETS.keys())


@dataclass(frozen=True)
class ReverbSpec:
    in_gain: float = 0.8
    out_gain: float = 0.9
    delays: tuple[int, ...] = (1000, 1800)
    decays: tuple[float, ...] = (0.3, 0.25)

    def __post_init__(self) -> None:
        if len(self.delays) != len(self.decays) or not self.delays:
            raise ValueError("delays and decays must be non-empty and the same length")
        if len(self.delays) > 4:
            raise ValueError("aecho supports at most 4 delay/decay pairs here")
        if any(d < 0 or d > 5000 for d in self.delays):
            raise ValueError("delays must be between 0 and 5000 ms")
        if any(d < 0.0 or d > 1.0 for d in self.decays):
            raise ValueError("decays must be between 0 and 1")
        if not (0.0 <= self.in_gain <= 1.0 and 0.0 <= self.out_gain <= 1.0):
            raise ValueError("gain values must be between 0 and 1")


@dataclass(frozen=True)
class OverlayRender:
    """A validated overlay ready to be rendered by drawtext."""

    text_file: str
    x_expr: str
    y_expr: str
    size: int
    color: str
    start: float
    end: float
    box: bool = False
    box_color: str = "black@0.5"
    box_border: int = 8


def fmt_num(value: float | int) -> str:
    """Format a number for an FFmpeg filter without locale/scientific noise."""
    if isinstance(value, int):
        return str(value)
    text = f"{value:.6f}".rstrip("0").rstrip(".")
    return text if text not in ("", "-0") else "0"


def fmt_seconds(value: float) -> str:
    return f"{max(0.0, float(value)):.3f}"


def escape_filter_value(value: str) -> str:
    """Escape a value embedded in an FFmpeg filtergraph option."""
    out = str(value)
    for char in ("\\", "'", ":", ",", ";", "[", "]", "%"):
        out = out.replace(char, "\\" + char)
    return out


def preset_to_xy(preset: str, margin: int = 40) -> tuple[str, str]:
    try:
        x_tpl, y_tpl = POSITION_PRESETS[preset]
    except KeyError as exc:  # pragma: no cover - guarded by schemas
        raise ValueError(f"unknown preset: {preset}") from exc
    return x_tpl.format(margin=margin), y_tpl.format(margin=margin)


def build_audio_filter(
    slow: float,
    reverb: ReverbSpec | None = None,
    sample_rate: int = 44100,
) -> str:
    """Return the -af filter chain for slow + reverb audio processing."""
    if not (0.5 <= slow <= 1.0):
        raise ValueError("slow must be between 0.5 and 1.0")
    if sample_rate < 8000:
        raise ValueError("sample_rate must be >= 8000")

    reverb = reverb or ReverbSpec()
    pitched_rate = int(round(sample_rate * slow))
    slow_s = fmt_num(round(slow, 6))

    parts = [
        f"aresample={sample_rate}",
        f"asetrate={pitched_rate}",
        f"aresample={sample_rate}",
        f"atempo={slow_s}",
    ]
    if reverb.delays:
        delays = "|".join(str(int(d)) for d in reverb.delays)
        decays = "|".join(fmt_num(float(d)) for d in reverb.decays)
        parts.append(
            f"aecho={fmt_num(reverb.in_gain)}:{fmt_num(reverb.out_gain)}:{delays}:{decays}"
        )
    return ",".join(parts)


def build_process_audio_cmd(
    *,
    ffmpeg: str = "ffmpeg",
    input_name: str = "audio.mp3",
    output_name: str = "processed.tmp.mp3",
    slow: float = 0.85,
    reverb: ReverbSpec | None = None,
    sample_rate: int = 44100,
    audio_bitrate: str = "192k",
    threads: int = 1,
) -> list[str]:
    """Build the FFmpeg argv that turns audio.mp3 into the slowed/reverbed MP3."""
    reverb = reverb or ReverbSpec()
    filter_chain = build_audio_filter(slow, reverb, sample_rate)
    return [
        ffmpeg,
        "-hide_banner",
        "-nostdin",
        "-y",
        "-i",
        input_name,
        "-vn",
        "-af",
        filter_chain,
        "-c:a",
        "libmp3lame",
        "-b:a",
        audio_bitrate,
        "-threads",
        str(max(1, int(threads))),
        "-map_metadata",
        "-1",
        output_name,
    ]


def build_drawtext_filter(overlay: OverlayRender, font_file: str | None = None) -> str:
    """Build a single drawtext filter expression for one overlay."""
    if overlay.end <= overlay.start:
        raise ValueError("overlay end must be greater than start")
    if font_file:
        font_opt = f"fontfile={escape_filter_value(font_file)}"
    else:
        font_opt = "font=DejaVu Sans"

    options = [
        f"textfile={escape_filter_value(overlay.text_file)}",
        font_opt,
        f"fontsize={int(overlay.size)}",
        f"fontcolor={overlay.color}",
        f"x={overlay.x_expr}",
        f"y={overlay.y_expr}",
        f"enable='between(t,{fmt_seconds(overlay.start)},{fmt_seconds(overlay.end)})'",
    ]
    if overlay.box:
        options.extend(
            [
                "box=1",
                f"boxcolor={overlay.box_color}",
                f"boxborderw={int(overlay.box_border)}",
            ]
        )
    return "drawtext=" + ":".join(options)


def build_compose_filter(
    *,
    overlays: Sequence[OverlayRender] = (),
    width: int = 1920,
    height: int = 1080,
    font_file: str | None = None,
) -> str:
    """Build the video filtergraph: letterboxed still image + text overlays."""
    chain = [
        (
            f"scale={width}:{height}:force_original_aspect_ratio=decrease:"
            "force_divisible_by=2"
        ),
        f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:color=black",
        "setsar=1",
    ]
    for overlay in overlays:
        chain.append(build_drawtext_filter(overlay, font_file))
    return "[0:v]" + ",".join(chain) + "[v]"


def build_compose_cmd(
    *,
    ffmpeg: str = "ffmpeg",
    image_name: str = "thumb.jpg",
    audio_name: str = "processed.mp3",
    output_name: str = "output.tmp.mp4",
    overlays: Sequence[OverlayRender] = (),
    duration: float,
    width: int = 1920,
    height: int = 1080,
    fps: int = 30,
    x264_preset: str = "veryfast",
    crf: int = 23,
    audio_bitrate: str = "192k",
    threads: int = 2,
    font_file: str | None = None,
) -> list[str]:
    """Build the FFmpeg argv that assembles the static MP4 (+ drawtext overlays)."""
    if duration <= 0:
        raise ValueError("duration must be positive")
    filter_graph = build_compose_filter(
        overlays=overlays, width=width, height=height, font_file=font_file
    )
    return [
        ffmpeg,
        "-hide_banner",
        "-nostdin",
        "-y",
        "-loop",
        "1",
        "-framerate",
        str(int(fps)),
        "-i",
        image_name,
        "-i",
        audio_name,
        "-filter_complex",
        filter_graph,
        "-map",
        "[v]",
        "-map",
        "1:a:0",
        "-t",
        fmt_seconds(duration),
        "-c:v",
        "libx264",
        "-preset",
        x264_preset,
        "-crf",
        str(int(crf)),
        "-tune",
        "stillimage",
        "-pix_fmt",
        "yuv420p",
        "-g",
        str(max(1, int(fps) * 2)),
        "-c:a",
        "aac",
        "-b:a",
        audio_bitrate,
        "-shortest",
        "-movflags",
        "+faststart",
        "-threads",
        str(max(1, int(threads))),
        "-map_metadata",
        "-1",
        output_name,
    ]


def build_placeholder_thumb_cmd(
    *,
    ffmpeg: str = "ffmpeg",
    output_name: str = "thumb.jpg",
    width: int = 1920,
    height: int = 1080,
) -> list[str]:
    """Fallback thumbnail when a video exposes no usable thumbnail."""
    return [
        ffmpeg,
        "-hide_banner",
        "-nostdin",
        "-y",
        "-f",
        "lavfi",
        "-i",
        f"color=c=0x101820:s={int(width)}x{int(height)}",
        "-frames:v",
        "1",
        "-q:v",
        "3",
        output_name,
    ]
