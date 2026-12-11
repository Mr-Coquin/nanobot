"""Shared text-to-speech service for channel voice replies.

Resolution mirrors :mod:`nanobot.audio.transcription`: credentials come from
``providers.<name>`` (or the provider's environment key), never from the
``speech`` section. Synthesis failures are logged and swallowed so a voice
reply never fails the agent turn.
"""

from __future__ import annotations

import asyncio
import os
import re
import shutil
import subprocess
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from uuid import uuid4

from loguru import logger

from nanobot.audio.speech_registry import resolve_speech_provider
from nanobot.config.loader import load_config, resolve_env_refs
from nanobot.config.paths import get_media_dir
from nanobot.config.schema import Config
from nanobot.providers.registry import find_by_name
from nanobot.providers.speech import SpeechProviderError, SpeechVoice
from nanobot.utils.helpers import strip_think

DEFAULT_PREVIEW_TEXT = "Hello! This is a preview of the selected voice."
PREVIEW_MAX_CHARS = 200

_EXT_MIME = {
    ".ogg": "audio/ogg",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".aac": "audio/aac",
    ".flac": "audio/flac",
    ".pcm": "audio/L16",
}
_FORMAT_EXT = {
    "opus": ".ogg", "mp3": ".mp3", "wav": ".wav",
    "aac": ".aac", "flac": ".flac", "pcm": ".pcm",
}


@dataclass
class EffectiveSpeechConfig:
    """Resolved speech settings with credentials from the provider config."""

    enabled: bool
    mode: str
    provider: str
    model: str
    voice: str
    format: str
    max_chars: int
    send_text: bool
    fallback: str
    speed: float
    api_key: str | None = field(default=None, repr=False)
    api_base: str | None = None
    configured: bool = False


def resolve_speech_config(config: Config | None = None) -> EffectiveSpeechConfig:
    """Resolve speech settings and credentials from the provider ladder."""
    config = config or load_config()
    speech = config.speech
    provider_name = (speech.provider or "openai").strip()
    spec = resolve_speech_provider(provider_name)
    provider_spec = find_by_name(spec.name) if spec else None
    provider_config = getattr(config.providers, spec.name, None) if spec else None

    api_key = resolve_env_refs(getattr(provider_config, "api_key", None) or "") if provider_config else ""
    if not api_key:
        if provider_name == "siliconflow":
            api_key = os.environ.get("SILICONFLOW_API_KEY", "")
        else:
            env_key = provider_spec.env_key if provider_spec else ""
            api_key = os.environ.get(env_key, "") if env_key else ""
    # MiniMax keys are sometimes stored under the Anthropic-compatible provider.
    if not api_key and spec and spec.name == "minimax":
        anthropic_config = getattr(config.providers, "minimax_anthropic", None)
        api_key = resolve_env_refs(getattr(anthropic_config, "api_key", None) or "") if anthropic_config else ""

    api_base = resolve_env_refs(getattr(provider_config, "api_base", None) or "") if provider_config else ""
    if not api_base:
        api_base = (provider_spec.default_api_base if provider_spec else "") or ""
    if not api_base and spec and spec.name == "openai":
        api_base = "https://api.openai.com/v1"

    model = speech.model or (spec.default_model if spec else "")
    voice = speech.voice or (spec.default_voice if spec else "")
    return EffectiveSpeechConfig(
        enabled=speech.enabled,
        mode=speech.mode,
        provider=spec.name if spec else provider_name,
        model=model,
        voice=voice,
        format=speech.format,
        max_chars=speech.max_chars,
        send_text=speech.send_text,
        fallback=speech.fallback,
        speed=speech.speed,
        api_key=api_key,
        api_base=api_base,
        configured=bool(api_key and api_base),
    )


def prepare_speech_text(text: str, max_chars: int) -> str:
    """Strip thinking/markdown/code and truncate at a sentence boundary."""
    text = strip_think(text)
    text = re.sub(r"```[\s\S]*?```|~~~[\s\S]*?~~~", " ", text)
    text = re.sub(r"!\[[^\]]*\]\([^)]*\)", " ", text)
    text = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", text)
    text = re.sub(r"`+", "", text)
    text = re.sub(r"(?m)^\s{0,3}#{1,6}\s*", "", text)
    text = re.sub(r"(?m)^\s{0,3}>\s?", "", text)
    text = re.sub(r"(?m)^\s{0,3}(?:[-*+]|\d+\.)\s+", "", text)
    text = re.sub(r"\*\*|__|~~|\*|(?<!\w)_(?!\w)", "", text)
    text = re.sub(r"\s+", " ", text).strip()
    if len(text) <= max_chars:
        return text
    window = text[:max_chars]
    sentences = list(re.finditer(r"[.!?。！？](?:\s|$)", window))
    if sentences:
        return window[: sentences[-1].end()].strip()
    space = window.rfind(" ")
    return (window[:space] if space > 0 else window).strip()


def _audio_extension(data: bytes, requested_format: str) -> str:
    """Sniff the container, falling back to the requested format."""
    if data.startswith(b"OggS"):
        return ".ogg"
    if data.startswith(b"RIFF"):
        return ".wav"
    if data.startswith(b"fLaC"):
        return ".flac"
    if data[:3] == b"ID3" or (len(data) >= 2 and data[0] == 0xFF and (data[1] & 0xE0) == 0xE0):
        return ".mp3"
    return _FORMAT_EXT.get(requested_format, ".mp3")


async def _transcode(
    data: bytes, *, ext: str, codec: str, bitrate: str, sample_rate: int,
) -> bytes | None:
    """Transcode with ffmpeg when it is on PATH; else None."""
    if shutil.which("ffmpeg") is None:
        return None

    def _run() -> bytes | None:
        with tempfile.TemporaryDirectory(prefix="nanobot-speech-") as tmp:
            src = Path(tmp) / "input.bin"
            dst = Path(tmp) / f"output{ext}"
            src.write_bytes(data)
            try:
                result = subprocess.run(
                    ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
                     "-i", str(src), "-c:a", codec, "-b:a", bitrate,
                     "-ac", "1", "-ar", str(sample_rate), str(dst)],
                    capture_output=True, timeout=60, check=False,
                )
            except (OSError, subprocess.TimeoutExpired):
                return None
            if result.returncode != 0 or not dst.exists():
                return None
            return dst.read_bytes()

    try:
        return await asyncio.to_thread(_run)
    except Exception:
        logger.debug("Speech transcode failed", exc_info=True)
        return None


async def _transcode_to_ogg(data: bytes) -> bytes | None:
    return await _transcode(
        data, ext=".ogg", codec="libopus", bitrate="32k", sample_rate=48000,
    )


async def _transcode_to_mp3(data: bytes) -> bytes | None:
    return await _transcode(
        data, ext=".mp3", codec="libmp3lame", bitrate="64k", sample_rate=44100,
    )


async def _synthesize_audio(
    text: str,
    resolved: EffectiveSpeechConfig,
    *,
    voice_override: str | None = None,
) -> tuple[bytes, str]:
    """Dispatch to the provider adapter; return (bytes, requested_format)."""
    spec = resolve_speech_provider(resolved.provider)
    if spec is None:
        raise SpeechProviderError(f"unknown speech provider: {resolved.provider}")
    adapter = spec.load_adapter()(
        api_key=resolved.api_key,
        api_base=resolved.api_base,
        model=resolved.model,
        voice=voice_override or resolved.voice,
        format=resolved.format,
        speed=resolved.speed,
        formats=spec.formats,
    )
    data = await adapter.synthesize(text)
    if not data:
        raise SpeechProviderError("speech provider returned empty audio")
    return data, adapter.response_format()


async def synthesize_speech_reply(text: str, *, config: Config | None = None) -> Path | None:
    """Synthesize a voice reply and write it under the speech media dir.

    Returns the audio file path, or ``None`` when speech is disabled,
    unconfigured, or synthesis fails. Never raises.
    """
    resolved = resolve_speech_config(config)
    if not resolved.enabled or resolved.mode == "off" or not resolved.configured:
        return None
    prepared = prepare_speech_text(text, resolved.max_chars)
    if not prepared:
        return None
    try:
        data, requested = await _synthesize_audio(prepared, resolved)
    except Exception:
        logger.warning("Speech synthesis failed; replying with text only", exc_info=True)
        return None

    if data.startswith(b"OggS"):
        final, ext = data, ".ogg"
    else:
        ogg = await _transcode_to_ogg(data)
        if ogg is not None:
            final, ext = ogg, ".ogg"
        elif resolved.fallback == "text":
            return None
        else:
            final, ext = data, _audio_extension(data, requested)

    try:
        path = get_media_dir("speech") / f"reply_{uuid4().hex}{ext}"
        path.write_bytes(final)
        return path
    except OSError:
        logger.warning("Could not write speech reply file", exc_info=True)
        return None


async def synthesize_speech_sample(
    text: str,
    resolved: EffectiveSpeechConfig,
    *,
    voice_override: str | None = None,
) -> tuple[bytes, str]:
    """Synthesize a short preview; return (bytes, content_type).

    Raises :class:`SpeechProviderError` on failure; the caller checks
    ``resolved.configured`` first.
    """
    sample = prepare_speech_text(text or DEFAULT_PREVIEW_TEXT, PREVIEW_MAX_CHARS)
    if not sample:
        sample = DEFAULT_PREVIEW_TEXT
    data, requested = await _synthesize_audio(sample, resolved, voice_override=voice_override)
    return data, _EXT_MIME.get(_audio_extension(data, requested), "application/octet-stream")


async def synthesize_speech_message(
    text: str,
    resolved: EffectiveSpeechConfig,
    *,
    prefer_mp3: bool = False,
) -> tuple[bytes, str]:
    """Synthesize a chat message for browser playback; return (bytes, content_type).

    Raises :class:`SpeechProviderError` on failure. Safari cannot decode
    OGG/Opus, so ``prefer_mp3`` transcodes the provider's audio when ffmpeg is
    available and otherwise returns the original container.
    """
    prepared = prepare_speech_text(text, resolved.max_chars)
    if not prepared:
        raise SpeechProviderError("message has no speakable text")
    data, requested = await _synthesize_audio(prepared, resolved)
    ext = _audio_extension(data, requested)
    if prefer_mp3 and ext != ".mp3":
        mp3 = await _transcode_to_mp3(data)
        if mp3 is not None:
            data, ext = mp3, ".mp3"
    return data, _EXT_MIME.get(ext, "application/octet-stream")


async def list_speech_voices(config: Config | None = None) -> list[SpeechVoice]:
    """Return the configured provider's voice catalog, or [] on any failure."""
    resolved = resolve_speech_config(config)
    spec = resolve_speech_provider(resolved.provider)
    if spec is None:
        return []
    adapter = spec.load_adapter()(
        api_key=resolved.api_key,
        api_base=resolved.api_base,
        model=resolved.model,
        voice=resolved.voice,
        format=resolved.format,
        speed=resolved.speed,
        formats=spec.formats,
    )
    list_voices = getattr(adapter, "list_voices", None)
    if list_voices is None:
        return []
    try:
        return await list_voices()
    except Exception:
        logger.debug("Speech voice catalog unavailable", exc_info=True)
        return []
