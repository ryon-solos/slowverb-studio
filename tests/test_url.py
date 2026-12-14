from __future__ import annotations

import pytest

from app.pipeline import (
    PipelineError,
    sanitize_filename,
    unicode_filename,
    validate_youtube_url,
)


@pytest.mark.parametrize(
    "url,expected_id",
    [
        ("https://www.youtube.com/watch?v=dQw4w9WgXcQ", "dQw4w9WgXcQ"),
        ("https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123", "dQw4w9WgXcQ"),
        ("https://youtu.be/dQw4w9WgXcQ?t=10", "dQw4w9WgXcQ"),
        ("https://www.youtu.be/dQw4w9WgXcQ", "dQw4w9WgXcQ"),
        ("https://m.youtube.com/shorts/dQw4w9WgXcQ", "dQw4w9WgXcQ"),
        ("https://music.youtube.com/watch?v=dQw4w9WgXcQ", "dQw4w9WgXcQ"),
        ("https://www.youtube.com/live/dQw4w9WgXcQ", "dQw4w9WgXcQ"),
        ("https://www.youtube.com/embed/dQw4w9WgXcQ", "dQw4w9WgXcQ"),
        ("http://youtube.com/watch?v=dQw4w9WgXcQ", "dQw4w9WgXcQ"),
    ],
)
def test_valid_youtube_urls_are_canonicalized(url, expected_id):
    assert validate_youtube_url(url) == f"https://www.youtube.com/watch?v={expected_id}"


@pytest.mark.parametrize(
    "url",
    [
        "",
        "not a url",
        "ftp://www.youtube.com/watch?v=dQw4w9WgXcQ",
        "javascript:alert(1)",
        "https://www.youtube.com.evil.com/watch?v=dQw4w9WgXcQ",
        "https://evil.com/www.youtube.com/watch?v=dQw4w9WgXcQ",
        "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
        "https://user:pass@www.youtube.com/watch?v=dQw4w9WgXcQ",
        "https://www.youtube.com:8443/watch?v=dQw4w9WgXcQ",
        "https://www.youtube.com:abc/watch?v=dQw4w9WgXcQ",
        "https://www.youtube.com/watch?v=tooshort",
        "https://www.youtube.com/watch?v=dQw4w9WgXcQextra",
        "https://www.youtube.com/playlist?list=PL123",
        "https://www.youtube.com/watch",
        "https://youtu.be/",
        "https://youtu.be/dQw4w9WgXcQ/extra",
        "https://www.youtube.com/redirect?q=https://example.com",
    ],
)
def test_invalid_urls_are_rejected(url):
    with pytest.raises(PipelineError) as excinfo:
        validate_youtube_url(url)
    assert excinfo.value.code == "INVALID_URL"


def test_filename_sanitization_blocks_traversal_and_specials():
    name = sanitize_filename("../../etc/passwd")
    assert "/" not in name and "\\" not in name
    assert not name.startswith(".")
    name = sanitize_filename("My Song: Remix / Live? <2026>",)
    assert name == "My Song_ Remix _ Live_ _2026"
    assert sanitize_filename("") == "slowverb"
    assert sanitize_filename(None) == "slowverb"
    assert len(sanitize_filename("x" * 500)) <= 80


def test_sanitize_filename_transliterates_accents():
    assert sanitize_filename("Café Déjà Vu") == "Cafe Deja Vu"


def test_unicode_filename_keeps_unicode_but_strips_path_characters():
    name = unicode_filename('夜の歌 / "Live"')
    assert "/" not in name and '"' not in name and "\\" not in name
    assert "夜の歌" in name
    assert unicode_filename("", fallback="slowverb") == "slowverb"
