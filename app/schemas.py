"""Pydantic request models and validation helpers for SlowVerb Studio."""

from __future__ import annotations

import re
from typing import Annotated, Literal

from pydantic import (
    AliasChoices,
    BaseModel,
    ConfigDict,
    Field,
    field_validator,
    model_validator,
)

from .config import settings

OverlayPreset = Literal[
    "top-left",
    "top-center",
    "top-right",
    "center-left",
    "center",
    "center-right",
    "bottom-left",
    "bottom-center",
    "bottom-right",
]

_COLOR_RE = re.compile(
    r"^(?:0x[0-9A-Fa-f]{6,8}|#[0-9A-Fa-f]{6,8}|[A-Za-z]{2,20})"
    r"(?:@(?:0(?:\.\d+)?|1(?:\.0+)?))?$"
)


def validate_ffmpeg_color(value: str) -> str:
    """Only allow plain FFmpeg colour names / hex values with optional alpha."""
    text = value.strip()
    if not _COLOR_RE.fullmatch(text):
        raise ValueError(
            "color must look like 'white', 'white@0.6', '#ffffff' or '0xFFFFFF'"
        )
    return text


class JobCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    url: Annotated[str, Field(min_length=5, max_length=2048)]

    @field_validator("url")
    @classmethod
    def _strip_url(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("url must not be empty")
        return value


class ReverbParams(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    in_gain: float = Field(default_factory=lambda: settings.default_in_gain, ge=0.0, le=1.0)
    out_gain: float = Field(default_factory=lambda: settings.default_out_gain, ge=0.0, le=1.0)
    delays: list[Annotated[int, Field(ge=0, le=5000)]] = Field(
        default_factory=lambda: list(settings.default_delays),
        min_length=1,
        max_length=4,
    )
    decays: list[Annotated[float, Field(ge=0.0, le=1.0)]] = Field(
        default_factory=lambda: list(settings.default_decays),
        min_length=1,
        max_length=4,
    )

    @model_validator(mode="after")
    def _matching_lengths(self) -> "ReverbParams":
        if len(self.delays) != len(self.decays):
            raise ValueError("reverb.delays and reverb.decays must have the same length")
        return self


class ProcessAudioRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    slow: float = Field(default_factory=lambda: settings.default_slow, ge=0.5, le=1.0)
    reverb: ReverbParams = Field(default_factory=ReverbParams)


class TextOverlay(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True, allow_inf_nan=False)

    text: Annotated[str, Field(min_length=1, max_length=200)]
    x: int | None = Field(default=None, ge=0, le=settings.video_width)
    y: int | None = Field(default=None, ge=0, le=settings.video_height)
    preset: OverlayPreset | None = None
    size: int = Field(
        default=48,
        ge=8,
        le=200,
        validation_alias=AliasChoices("size", "font_size"),
    )
    color: str = Field(
        default="white@0.9",
        validation_alias=AliasChoices("color", "font_color"),
    )
    start: float = Field(
        default=0.0,
        ge=0.0,
        le=100000.0,
        validation_alias=AliasChoices("start", "start_time"),
    )
    end: float | Literal["duration"] | None = Field(
        default=None,
        validation_alias=AliasChoices("end", "end_time"),
    )
    box: bool = Field(
        default=False,
        validation_alias=AliasChoices("box", "box_background", "background"),
    )
    box_color: str = Field(
        default="black@0.5",
        validation_alias=AliasChoices("box_color", "background_color"),
    )
    box_border: int = Field(default=8, ge=0, le=100)

    @field_validator("text")
    @classmethod
    def _clean_text(cls, value: str) -> str:
        text = value.strip()
        if not text:
            raise ValueError("text must not be empty")
        if "\x00" in text:
            raise ValueError("text must not contain NUL bytes")
        return text

    @field_validator("color")
    @classmethod
    def _check_color(cls, value: str) -> str:
        return validate_ffmpeg_color(value)

    @field_validator("box_color")
    @classmethod
    def _check_box_color(cls, value: str) -> str:
        return validate_ffmpeg_color(value)

    @model_validator(mode="after")
    def _check_position_and_time(self) -> "TextOverlay":
        if self.preset is not None and (self.x is not None or self.y is not None):
            raise ValueError("use either preset or x/y, not both")
        if self.preset is None:
            if (self.x is None) != (self.y is None):
                raise ValueError("x and y must be provided together (or use preset)")
            if self.x is None:
                self.preset = "bottom-right"
        if isinstance(self.end, (int, float)) and not isinstance(self.end, bool):
            if self.end <= self.start:
                raise ValueError("end must be greater than start")
        return self


class ComposeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    overlays: list[TextOverlay] = Field(
        default_factory=list, max_length=settings.max_overlays
    )
