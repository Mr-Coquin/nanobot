"""Text-to-speech provider registry for voice replies."""

from __future__ import annotations

from dataclasses import dataclass
from importlib import import_module


@dataclass(frozen=True)
class SpeechProviderSpec:
    """Metadata and adapter location for a speech provider.

    ``formats`` lists the output formats the provider accepts, most preferred
    first. The service requests ``speech.format`` when it appears here and
    otherwise falls back to the first (best) entry, then sniffs/transcodes the
    returned bytes.
    """

    name: str
    default_model: str
    default_voice: str
    adapter: str  # "module.path:ClassName"
    formats: tuple[str, ...] = ("opus", "mp3", "wav")
    aliases: tuple[str, ...] = ()

    def load_adapter(self) -> type:
        module_path, class_name = self.adapter.split(":")
        module = import_module(module_path)
        return getattr(module, class_name)


SPEECH_PROVIDERS: tuple[SpeechProviderSpec, ...] = (
    SpeechProviderSpec(
        name="openai",
        default_model="gpt-4o-mini-tts",
        default_voice="alloy",
        adapter="nanobot.providers.speech:OpenAISpeechProvider",
        formats=("opus", "mp3", "aac", "flac", "wav", "pcm"),
    ),
    SpeechProviderSpec(
        name="groq",
        default_model="canopylabs/orpheus-v1-english",
        default_voice="tara",
        adapter="nanobot.providers.speech:GroqSpeechProvider",
        formats=("wav",),
    ),
    SpeechProviderSpec(
        name="siliconflow",
        default_model="FunAudioLLM/CosyVoice2-0.5B",
        default_voice="FunAudioLLM/CosyVoice2-0.5B:alex",
        adapter="nanobot.providers.speech:SiliconFlowSpeechProvider",
        formats=("mp3", "wav"),
    ),
    SpeechProviderSpec(
        name="custom",
        default_model="tts-1",
        default_voice="alloy",
        adapter="nanobot.providers.speech:OpenAICompatSpeechProvider",
        formats=("opus", "mp3", "wav", "aac", "flac", "pcm"),
    ),
    SpeechProviderSpec(
        name="minimax",
        default_model="speech-2.8-hd",
        default_voice="English_expressive_narrator",
        adapter="nanobot.providers.speech:MiniMaxSpeechProvider",
        formats=("opus", "mp3", "wav", "flac", "pcm"),
        aliases=("minimaxi",),
    ),
)


def get_speech_provider(name: str) -> SpeechProviderSpec | None:
    """Find a speech provider spec by name or alias."""
    normalized = name.lower().replace("-", "_")
    for spec in SPEECH_PROVIDERS:
        if spec.name == normalized or normalized in spec.aliases:
            return spec
    return None


def resolve_speech_provider(name: str | None) -> SpeechProviderSpec | None:
    """Resolve a provider name, falling back to the default when unset."""
    return get_speech_provider(name or "openai")


def speech_provider_names() -> tuple[str, ...]:
    """Return all registered speech provider names."""
    return tuple(spec.name for spec in SPEECH_PROVIDERS)
