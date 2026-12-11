"""Text-to-speech provider adapters for voice replies.

Adapters receive resolved credentials and settings from
``nanobot.audio.speech`` and return raw audio bytes. Provider errors raise
``SpeechProviderError``; the service catches them so a failed synthesis never
fails the agent turn.
"""

from __future__ import annotations

import asyncio
from collections import Counter
from typing import Any, ClassVar, TypedDict

import httpx
from loguru import logger


class SpeechProviderError(Exception):
    """A speech provider could not produce audio."""


class UnsupportedSpeechFormatError(SpeechProviderError):
    """The provider rejected the requested ``response_format``."""


class SpeechVoice(TypedDict, total=False):
    """A selectable voice returned by ``list_voices``."""

    id: str
    name: str
    language: str
    description: str
    model: str


MAX_RETRIES = 2
RETRYABLE_STATUS_CODES = {429, 500, 502, 503, 504}
RETRY_BACKOFF_SECONDS = (1.0, 2.0)
REQUEST_TIMEOUT_S = 60.0

# OpenAI-compatible TTS servers may reject an unknown ``speed`` field, so it is
# only sent when the user moved it away from the normal 1.0 rate.
DEFAULT_SPEED = 1.0


def _request_format(desired: str, formats: tuple[str, ...]) -> str:
    """Request the desired format when supported, else the provider's best."""
    if desired in formats:
        return desired
    return formats[0]


def _retry_after_seconds(response: httpx.Response, fallback: float) -> float:
    try:
        return max(0.0, float(response.headers.get("Retry-After", "")))
    except ValueError:
        return fallback


# Self-hosted servers word the rejection differently ("Unsupported response
# format", a pydantic literal error, ...), so match on the field plus a hint.
_FORMAT_REJECTION_HINTS = (
    "unsupported", "not supported", "invalid", "unknown", "unrecognized",
    "must be one of", "input should be", "allowed", "permitted",
)


def _rejects_response_format(response: httpx.Response, requested: Any) -> bool:
    if response.status_code not in (400, 422):
        return False
    body = response.text[:500].lower()
    if not any(hint in body for hint in _FORMAT_REJECTION_HINTS):
        return False
    return "format" in body or (isinstance(requested, str) and requested.lower() in body)


async def _request_with_retry(
    client: httpx.AsyncClient,
    url: str,
    *,
    headers: dict[str, str],
    payload: dict[str, Any],
) -> httpx.Response:
    """POST JSON with bounded retry/backoff, mirroring transcription."""
    retries = 0
    while True:
        try:
            response = await client.post(
                url, headers=headers, json=payload, timeout=REQUEST_TIMEOUT_S,
            )
        except httpx.TransportError as exc:
            if retries >= MAX_RETRIES:
                raise SpeechProviderError(f"TTS request failed: {exc}") from exc
            delay = RETRY_BACKOFF_SECONDS[retries]
            logger.warning("TTS request error (attempt {}): {}", retries + 1, exc)
            await asyncio.sleep(delay)
            retries += 1
            continue

        if response.status_code in RETRYABLE_STATUS_CODES and retries < MAX_RETRIES:
            delay = _retry_after_seconds(response, RETRY_BACKOFF_SECONDS[retries])
            logger.warning("TTS status {} (attempt {})", response.status_code, retries + 1)
            await asyncio.sleep(delay)
            retries += 1
            continue

        if response.status_code >= 400:
            rejected = _rejects_response_format(response, payload.get("response_format"))
            error = UnsupportedSpeechFormatError if rejected else SpeechProviderError
            raise error(f"TTS API error {response.status_code}: {response.text[:200]}")
        return response


class OpenAICompatSpeechProvider:
    """OpenAI-compatible ``POST {base}/audio/speech`` adapter."""

    static_voices: ClassVar[tuple[SpeechVoice, ...]] = ()
    model_formats: ClassVar[dict[str, tuple[str, ...]]] = {}
    probe_voices: ClassVar[bool] = True

    def __init__(
        self,
        api_key: str | None = None,
        api_base: str | None = None,
        model: str | None = None,
        voice: str | None = None,
        *,
        format: str = "opus",
        speed: float = DEFAULT_SPEED,
        formats: tuple[str, ...] = ("opus", "mp3", "wav"),
    ) -> None:
        self.api_key = api_key
        self.api_base = (api_base or "").rstrip("/")
        self.model = model or "tts-1"
        self.voice = voice or "alloy"
        self.format = format
        self.speed = speed
        self.formats = formats
        self._used_format: str | None = None

    def _headers(self) -> dict[str, str]:
        headers = {"Accept": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        return headers

    def _supported_formats(self) -> tuple[str, ...]:
        return self.model_formats.get(self.model, self.formats)

    def response_format(self) -> str:
        """The format requested, or the one actually used after a fallback."""
        return self._used_format or _request_format(self.format, self._supported_formats())

    async def _post_speech(
        self, client: httpx.AsyncClient, url: str, text: str, response_format: str,
    ) -> httpx.Response:
        payload: dict[str, Any] = {
            "model": self.model,
            "input": text,
            "voice": self.voice,
            "response_format": response_format,
        }
        if self.speed != DEFAULT_SPEED:
            payload["speed"] = self.speed
        return await _request_with_retry(
            client, url, headers=self._headers(), payload=payload,
        )

    async def synthesize(self, text: str) -> bytes:
        if not self.api_base:
            raise SpeechProviderError("TTS API base URL is not configured")
        url = f"{self.api_base}/audio/speech"
        requested = self.response_format()
        async with httpx.AsyncClient() as client:
            try:
                response = await self._post_speech(client, url, text, requested)
            except UnsupportedSpeechFormatError:
                if requested == "mp3" or "mp3" not in self._supported_formats():
                    raise
                logger.debug("TTS format {} rejected; retrying with mp3", requested)
                requested = "mp3"
                response = await self._post_speech(client, url, text, requested)
            self._used_format = requested
            return response.content

    async def list_voices(self) -> list[SpeechVoice]:
        if self.static_voices:
            return [SpeechVoice(id=voice["id"], name=voice.get("name", voice["id"])) for voice in self.static_voices]
        if not self.probe_voices or not self.api_base:
            return []
        async with httpx.AsyncClient() as client:
            voices = await self._model_voices(client)
            if voices:
                return voices
            for path in ("/audio/voices", "/voices"):
                try:
                    response = await client.get(
                        f"{self.api_base}{path}",
                        headers=self._headers(),
                        timeout=REQUEST_TIMEOUT_S,
                    )
                except httpx.HTTPError:
                    continue
                if response.status_code != 200:
                    continue
                try:
                    voices = _normalize_voice_list(response.json())
                except ValueError:
                    continue
                if voices:
                    return voices
        return []

    async def _model_voices(self, client: httpx.AsyncClient) -> list[SpeechVoice]:
        """Catalog from ``GET {base}/models``, where each voice names its model.

        Speaches-style servers list Piper/Kokoro models with their voices and
        no model on ``/audio/voices``, so the model ID has to travel with the
        voice for synthesis to work.
        """
        try:
            response = await client.get(
                f"{self.api_base}/models",
                headers=self._headers(),
                timeout=REQUEST_TIMEOUT_S,
            )
        except httpx.HTTPError:
            return []
        if response.status_code != 200:
            return []
        try:
            entries = response.json().get("data")
        except (AttributeError, ValueError):
            return []
        if not isinstance(entries, list):
            return []
        voices: list[SpeechVoice] = []
        for entry in entries:
            if not isinstance(entry, dict) or entry.get("task") != "text-to-speech":
                continue
            model_id = str(entry.get("id") or "")
            if not model_id:
                continue
            language = entry.get("language")
            if isinstance(language, list):
                language = language[0] if language else None
            for voice in _normalize_voice_list(entry.get("voices")):
                voice["model"] = model_id
                if language and not voice.get("language"):
                    voice["language"] = str(language)
                voices.append(voice)
        return _disambiguate_voice_names(voices)


OPENAI_STATIC_VOICES: tuple[SpeechVoice, ...] = tuple(
    {"id": voice_id, "name": voice_id.capitalize()}
    for voice_id in (
        "alloy", "ash", "ballad", "coral", "echo", "fable",
        "nova", "onyx", "sage", "shimmer", "verse",
    )
)

# Static catalog hard-coded here rather than fetched from Groq: the voice picker
# offers exactly these IDs until this list is updated.
GROQ_STATIC_VOICES: tuple[SpeechVoice, ...] = tuple(
    {"id": voice_id, "name": voice_id.capitalize()}
    for voice_id in ("tara", "leah", "jess", "leo", "dan", "mia", "zac", "zoe")
)


class OpenAISpeechProvider(OpenAICompatSpeechProvider):
    """OpenAI TTS with a static voice catalog and per-model format limits."""

    static_voices = OPENAI_STATIC_VOICES
    # gpt-4o-mini-tts only emits wav/mp3; the older tts-1 models also do opus.
    model_formats = {"gpt-4o-mini-tts": ("mp3", "wav")}


class GroqSpeechProvider(OpenAICompatSpeechProvider):
    """Groq Orpheus TTS with a static voice catalog."""

    static_voices = GROQ_STATIC_VOICES


class SiliconFlowSpeechProvider(OpenAICompatSpeechProvider):
    """SiliconFlow CosyVoice TTS; voice IDs are typed manually."""

    probe_voices = False


def _minimax_origin(api_base: str) -> str:
    """Derive the scheme/host origin from an OpenAI-style ``.../v1`` base."""
    base = api_base.rstrip("/")
    if base.endswith("/v1"):
        base = base[: -len("/v1")]
    return base


class MiniMaxSpeechProvider:
    """MiniMax ``t2a_v2`` adapter returning hex-decoded audio."""

    def __init__(
        self,
        api_key: str | None = None,
        api_base: str | None = None,
        model: str | None = None,
        voice: str | None = None,
        *,
        format: str = "opus",
        speed: float = DEFAULT_SPEED,
        formats: tuple[str, ...] = ("opus", "mp3", "wav", "flac", "pcm"),
    ) -> None:
        self.api_key = api_key
        self.api_base = api_base or "https://api.minimax.io/v1"
        self.model = model or "speech-2.8-hd"
        self.voice = voice or "English_expressive_narrator"
        self.format = format
        self.speed = speed
        self.formats = formats

    def _headers(self) -> dict[str, str]:
        headers = {"Content-Type": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        return headers

    def response_format(self) -> str:
        return _request_format(self.format, self.formats)

    async def synthesize(self, text: str) -> bytes:
        url = f"{_minimax_origin(self.api_base)}/v1/t2a_v2"
        audio_format = self.response_format()
        # Opus is only accepted at 24 kHz; other formats default to 32 kHz.
        sample_rate = 24000 if audio_format == "opus" else 32000
        payload = {
            "model": self.model,
            "text": text,
            "stream": False,
            "output_format": "hex",
            "language_boost": "auto",
            "voice_setting": {
                "voice_id": self.voice,
                "speed": self.speed,
                "vol": 1,
                "pitch": 0,
            },
            "audio_setting": {
                "format": audio_format,
                "sample_rate": sample_rate,
                "channel": 1,
            },
        }
        async with httpx.AsyncClient() as client:
            response = await _request_with_retry(
                client, url, headers=self._headers(), payload=payload,
            )
            try:
                body = response.json()
            except ValueError as exc:
                raise SpeechProviderError("MiniMax TTS returned invalid JSON") from exc
        base_resp = body.get("base_resp") or {}
        status_code = base_resp.get("status_code")
        if status_code != 0:
            raise SpeechProviderError(
                f"MiniMax TTS error {status_code}: {base_resp.get('status_msg', '')}"
            )
        audio_hex = (body.get("data") or {}).get("audio")
        if not audio_hex:
            raise SpeechProviderError("MiniMax TTS returned no audio")
        try:
            return bytes.fromhex(audio_hex)
        except ValueError as exc:
            raise SpeechProviderError("MiniMax TTS returned malformed audio") from exc

    async def list_voices(self) -> list[SpeechVoice]:
        url = f"{_minimax_origin(self.api_base)}/v1/get_voice"
        async with httpx.AsyncClient() as client:
            try:
                response = await client.post(
                    url,
                    headers=self._headers(),
                    json={"voice_type": "all"},
                    timeout=REQUEST_TIMEOUT_S,
                )
            except httpx.HTTPError as exc:
                raise SpeechProviderError(f"MiniMax voice list failed: {exc}") from exc
        if response.status_code >= 400:
            raise SpeechProviderError(
                f"MiniMax voice list error {response.status_code}: {response.text[:200]}"
            )
        try:
            body = response.json()
        except ValueError as exc:
            raise SpeechProviderError("MiniMax voice list returned invalid JSON") from exc
        base_resp = body.get("base_resp") or {}
        if base_resp.get("status_code") not in (0, None):
            raise SpeechProviderError(
                f"MiniMax voice list error {base_resp.get('status_code')}: "
                f"{base_resp.get('status_msg', '')}"
            )
        voices: list[SpeechVoice] = []
        for item in body.get("system_voice") or []:
            voices.append(_minimax_voice(item, has_name=True))
        for key in ("voice_cloning", "voice_generation"):
            for item in body.get(key) or []:
                voices.append(_minimax_voice(item, has_name=False))
        return voices


def _minimax_voice(item: dict[str, Any], *, has_name: bool) -> SpeechVoice:
    voice_id = str(item.get("voice_id") or "")
    name = str(item.get("voice_name") or voice_id) if has_name else voice_id
    description = item.get("description")
    if isinstance(description, list):
        description = " ".join(str(part) for part in description if part)
    voice: SpeechVoice = {"id": voice_id, "name": name or voice_id}
    # System voice IDs are prefixed with a language, e.g. "Russian_ReliableMan".
    if "_" in voice_id:
        voice["language"] = voice_id.split("_", 1)[0]
    if description:
        voice["description"] = str(description)
    return voice


def _normalize_voice_list(payload: Any) -> list[SpeechVoice]:
    """Accept ``{"voices": [...]}`` or a bare list of strings/objects."""
    if isinstance(payload, dict):
        items = payload.get("voices")
    else:
        items = payload
    if not isinstance(items, list):
        return []
    voices: list[SpeechVoice] = []
    for item in items:
        if isinstance(item, str):
            if item:
                voices.append({"id": item, "name": item})
            continue
        if not isinstance(item, dict):
            continue
        voice_id = item.get("id") or item.get("voice_id") or item.get("name")
        if not voice_id:
            continue
        voice_id = str(voice_id)
        voice: SpeechVoice = {
            "id": voice_id,
            "name": str(item.get("name") or item.get("voice_name") or voice_id),
        }
        if item.get("language"):
            voice["language"] = str(item["language"])
        if item.get("description"):
            voice["description"] = str(item["description"])
        voices.append(voice)
    return voices


def _disambiguate_voice_names(voices: list[SpeechVoice]) -> list[SpeechVoice]:
    """Name the owning model when one voice ID is offered by several models."""
    counts = Counter(voice["id"] for voice in voices)
    for voice in voices:
        model = voice.get("model")
        if model and counts[voice["id"]] > 1:
            voice["name"] = f"{voice['name']} ({model.rsplit('/', 1)[-1]})"
    return voices
