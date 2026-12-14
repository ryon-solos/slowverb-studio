from __future__ import annotations

import pytest

from app.ffmpeg_cmds import (
    OverlayRender,
    ReverbSpec,
    build_audio_filter,
    build_compose_cmd,
    build_compose_filter,
    build_drawtext_filter,
    build_placeholder_thumb_cmd,
    build_process_audio_cmd,
    escape_filter_value,
    preset_to_xy,
)


def test_audio_filter_uses_asetrate_and_atempo_for_085():
    chain = build_audio_filter(0.85, ReverbSpec())
    assert chain.startswith("aresample=44100")
    assert "asetrate=37485" in chain  # 44100 * 0.85
    assert "atempo=0.85" in chain
    assert chain.count("atempo=") == 1
    assert "aecho=0.8:0.9:1000|1800:0.3|0.25" in chain


def test_audio_filter_supports_extreme_slow_and_custom_reverb():
    reverb = ReverbSpec(in_gain=0.5, out_gain=0.7, delays=(500, 900, 1200), decays=(0.2, 0.1, 0.05))
    chain = build_audio_filter(0.5, reverb)
    assert "asetrate=22050" in chain
    assert chain.count("atempo=0.5") == 1
    assert "aecho=0.5:0.7:500|900|1200:0.2|0.1|0.05" in chain


@pytest.mark.parametrize("slow", [0.49, 0.0, 1.01, 2.0])
def test_audio_filter_rejects_slow_out_of_range(slow):
    with pytest.raises(ValueError):
        build_audio_filter(slow)


def test_reverb_requires_matching_delays_and_decays():
    with pytest.raises(ValueError):
        ReverbSpec(delays=(1000, 1800), decays=(0.3,))


def test_process_audio_command_is_shell_safe_list():
    args = build_process_audio_cmd(
        ffmpeg="ffmpeg",
        slow=0.9,
        reverb=ReverbSpec(),
        audio_bitrate="192k",
    )
    assert isinstance(args, list)
    assert args[0] == "ffmpeg"
    assert "-af" in args
    index = args.index("-af")
    assert "asetrate=39690" in args[index + 1]
    assert "libmp3lame" in args
    assert args[-1] == "processed.tmp.mp3"
    assert "shell=True" not in " ".join(args)


def test_escape_filter_value_handles_filtergraph_specials():
    escaped = escape_filter_value("/tmp/a:b,c'd[1]%")
    assert "\\:" in escaped
    assert "\\," in escaped
    assert "\\'" in escaped
    assert "\\[" in escaped
    assert "\\]" in escaped
    assert "\\%" in escaped


def test_presets_and_custom_positions():
    assert preset_to_xy("bottom-right", 40) == ("w-text_w-40", "h-text_h-40")
    assert preset_to_xy("top-center", 40) == ("(w-text_w)/2", "40")


def test_drawtext_uses_textfile_and_escaped_values():
    overlay = OverlayRender(
        text_file="overlay_000.txt",
        x_expr="w-text_w-40",
        y_expr="h-text_h-40",
        size=36,
        color="white@0.6",
        start=0.0,
        end=19.0,
        box=True,
        box_color="black@0.5",
        box_border=8,
    )
    expression = build_drawtext_filter(overlay, font_file="/usr/share/fonts/DejaVu Sans.ttf")
    assert expression.startswith("drawtext=")
    assert "textfile=overlay_000.txt" in expression
    assert "fontfile=" in expression
    assert "fontsize=36" in expression
    assert "fontcolor=white@0.6" in expression
    assert "x=w-text_w-40" in expression
    assert "enable='between(t,0.000,19.000)'" in expression
    assert "box=1" in expression
    assert "boxcolor=black@0.5" in expression


def test_drawtext_rejects_zero_length_window():
    overlay = OverlayRender(
        text_file="overlay_000.txt",
        x_expr="10",
        y_expr="10",
        size=24,
        color="white",
        start=5.0,
        end=5.0,
    )
    with pytest.raises(ValueError):
        build_drawtext_filter(overlay)


def test_compose_filter_scales_pads_and_applies_all_overlays():
    overlays = [
        OverlayRender("overlay_000.txt", "40", "40", 48, "white", 0, 10),
        OverlayRender("overlay_001.txt", "(w-text_w)/2", "h-text_h-40", 32, "white@0.6", 1, 10),
    ]
    graph = build_compose_filter(overlays=overlays, width=1920, height=1080)
    assert graph.startswith("[0:v]scale=1920:1080")
    assert "force_original_aspect_ratio=decrease" in graph
    assert "pad=1920:1080" in graph
    assert "setsar=1" in graph
    assert graph.count("drawtext=") == 2
    assert graph.endswith("[v]")


def test_compose_command_matches_static_mp4_recipe():
    overlay = OverlayRender("overlay_000.txt", "w-text_w-40", "h-text_h-40", 36, "white@0.6", 0, 19)
    args = build_compose_cmd(
        ffmpeg="ffmpeg",
        overlays=[overlay],
        duration=19.0,
        width=1920,
        height=1080,
        fps=30,
        x264_preset="veryfast",
        crf=23,
        audio_bitrate="192k",
        threads=2,
        font_file=None,
    )
    joined = " ".join(args)
    assert args[0] == "ffmpeg"
    assert "-loop" in args and "1" in args
    assert "libx264" in args
    assert "-tune stillimage" in joined
    assert "-pix_fmt yuv420p" in joined
    assert "-c:a aac" in joined
    assert "-b:a 192k" in joined
    assert "-shortest" in args
    assert "-movflags +faststart" in joined
    assert args[args.index("-t") + 1] == "19.000"
    assert args[-1] == "output.tmp.mp4"


def test_compose_requires_positive_duration():
    with pytest.raises(ValueError):
        build_compose_cmd(duration=0)


def test_placeholder_thumbnail_command():
    args = build_placeholder_thumb_cmd(width=1280, height=720)
    assert "color=c=0x101820:s=1280x720" in args
    assert args[-1] == "thumb.jpg"
