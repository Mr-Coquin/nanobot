# Development

This page collects contributor-facing notes for extending nanobot. User-facing setup and runtime options live in [`configuration.md`](./configuration.md).

For source and test entry points by task, start with the [development navigation](../.agent/navigation.md). For browser interface changes, use the [WebUI change map](../webui/README.md#change-a-behavior). For Python setup and contribution checks, see [CONTRIBUTING.md](../CONTRIBUTING.md). The sections below cover provider extensions.

## Adding an LLM Provider

nanobot uses the provider registry in `nanobot/providers/registry.py` as the source of truth for LLM provider metadata. Most OpenAI-compatible providers need only two changes.

1. Add a `ProviderSpec` entry to `PROVIDERS`:

```python
ProviderSpec(
    name="myprovider",
    keywords=("myprovider", "mymodel"),
    env_key="MYPROVIDER_API_KEY",
    request_apis=("chat_completions", "responses"),
    display_name="My Provider",
    default_api_base="https://api.myprovider.com/v1",
)
```

2. Add a field to `ProvidersConfig` in `nanobot/config/schema.py`:

```python
class ProvidersConfig(Base):
    ...
    myprovider: ProviderConfig = Field(default_factory=ProviderConfig)
```

Environment variables, config matching, provider status, and WebUI credential display derive from those two entries.

Every `ProviderSpec` must declare `request_apis`. This lists request formats implemented by the adapter; endpoint and model support are configured separately through connection and preset API declarations. Use `anthropic_messages` for native Anthropic adapters, `bedrock_converse` for Bedrock, and `transcription` for transcription-only providers.

Useful `ProviderSpec` options:

| Field | Description |
|---|---|
| `default_api_base` | Default OpenAI-compatible base URL. |
| `model_overrides` | Per-model request parameter overrides. |
| `is_gateway` | Provider can route many model families, like OpenRouter. |
| `detect_by_base_keyword` | Prefer a configured local provider (`is_local=True`) when this substring appears in its `api_base` URL during unqualified-model fallback. |
| `strip_model_prefix` | Strip `provider/` before sending the model to the upstream API. |
| `supports_max_completion_tokens` | Use `max_completion_tokens` instead of `max_tokens`. |
| `responses` | `ResponsesCapabilities` with automatic model rules, reasoning replay, and fallback policy. |
| `is_transcription_only` | Provider has credentials but cannot serve chat completions. |

### Request API routing

`resolve_provider_route` in `nanobot/providers/routing.py` validates connection and preset declarations and selects the adapter. Built-in OpenAI connection declarations set an overridable default; custom connection declarations also limit the preset's allowed APIs.

`ProviderSpec.default_model_api` resolves automatic model rules from the registry. Copilot uses the account's last successfully discovered `supported_endpoints` when available. The WebUI preview calls `resolve_automatic_model_api` without probing endpoints or consulting circuit-breaker state; it reports a preference, not a guarantee of remote support.

Custom presets selecting `anthropic_messages` use the Anthropic adapter for history, tools, thinking, and streaming. They retain the connection's credentials, base URL, headers, query parameters, body additions, proxy, and model-prefix rules. Reasoning replay and native compaction remain provider-owned; a Responses declaration alone does not enable OpenAI-native compaction on a custom gateway.

### Python API migration

Provider integrations must supply `ProviderSpec.request_apis`. Replace the former `responses_models` argument with `responses=ResponsesCapabilities(models=(...))`. Use `models` for rules shared by an endpoint and its proxies. For a rule tied to a specific endpoint, use `endpoint_models`:

```python
ResponsesCapabilities(
    endpoint_models=(("https://api.myprovider.com/v1", ("mymodel",)),),
)
```

Endpoint rules compare the URL origin and path, treating an optional trailing `/v1` as equivalent. Explicit preset API declarations override automatic rules.

Replace `OpenAICompatProvider(api_type=...)` with `OpenAICompatProvider(model_api=...)`. Omitting `model_api` preserves automatic selection. To require Responses, pass:

```python
ModelAPICapabilities(supported_apis=("responses",), preferred_api="responses")
```

API types and automatic selection rules are defined in `nanobot.providers.model_api`. The registry owns `ProviderSpec`, model metadata, and provider declarations; it also re-exports the API types. JSON configuration and Settings inputs use the `api` object; the old `apiType` field no longer selects a request API.

## Adding a Transcription Provider

Transcription is intentionally split into two layers:

- `nanobot/audio/transcription_registry.py` owns provider names, aliases, default models, and adapter loading.
- `nanobot/providers/transcription.py` owns provider-specific HTTP behavior.

Credentials still live under `providers.<provider>` so chat channels and WebUI resolve API keys and API bases the same way.

1. Add provider credentials to `ProvidersConfig`.

```python
class ProvidersConfig(Base):
    ...
    my_stt: ProviderConfig = Field(default_factory=ProviderConfig)
```

2. Add a `ProviderSpec` in `nanobot/providers/registry.py`.

For transcription-only providers, set `is_transcription_only=True` so they show up in credential/settings surfaces but stay out of chat model selection.

```python
ProviderSpec(
    name="my_stt",
    keywords=("my_stt",),
    env_key="MY_STT_API_KEY",
    request_apis=("transcription",),
    display_name="My STT",
    default_api_base="https://api.example.com/v1",
    is_transcription_only=True,
)
```

3. Add an adapter class in `nanobot/providers/transcription.py`.

Adapters receive resolved credentials and settings. They return an empty string for provider errors so channel voice messages fail quietly instead of crashing the agent loop.

```python
class MySTTTranscriptionProvider:
    def __init__(
        self,
        api_key: str | None = None,
        api_base: str | None = None,
        language: str | None = None,
        model: str | None = None,
    ):
        self.api_key = api_key or os.environ.get("MY_STT_API_KEY")
        self.api_base = api_base or "https://api.example.com/v1"
        self.language = language or None
        self.model = model or "my-default-stt-model"

    async def transcribe(self, file_path: str | Path) -> str:
        ...
```

4. Register the adapter in `nanobot/audio/transcription_registry.py`.

```python
TranscriptionProviderSpec(
    name="my_stt",
    default_model="my-default-stt-model",
    adapter="nanobot.providers.transcription:MySTTTranscriptionProvider",
    aliases=("mystt",),
)
```

5. Add tests.

At minimum, cover:

- config resolution in `tests/providers/test_transcription.py`
- adapter request/response behavior and retry/error handling
- WebUI settings payload/update behavior in `tests/webui/test_settings_api.py`
- provider brand mapping if the provider appears in Settings

6. Update user-facing docs.

Add the provider to [`configuration.md`](./configuration.md) where users choose `transcription.provider`, but keep implementation details in this development guide.

## Adding a Speech Provider

Speech mirrors the transcription split:

- `nanobot/audio/speech_registry.py` owns provider names, aliases, default models/voices, supported `formats`, and adapter loading.
- `nanobot/providers/speech.py` owns provider-specific HTTP behavior.
- `nanobot/audio/speech.py` resolves credentials, cleans/truncates text, sniffs/transcodes audio, and writes the reply file. It never raises into the agent turn.

Credentials live under `providers.<provider>`, resolved with the same ladder as transcription.

1. Reuse an existing provider credential when possible. Every phase-1 speech provider (`openai`, `groq`, `siliconflow`, `custom`, `minimax`) already has a `ProvidersConfig` entry and a `ProviderSpec`; no new credential field is required. For a genuinely new backend, add a `ProviderConfig` field and a `ProviderSpec` as in the transcription guide.

2. Add an adapter class in `nanobot/providers/speech.py`. Adapters receive resolved settings and return raw audio bytes. Raise `SpeechProviderError` on failure; the service catches it and falls back to text. Optionally implement `list_voices()` to power the WebUI voice catalog. A catalog item may carry `model` when the voice only synthesizes under a specific model; the WebUI then selects that model together with the voice and previews with it.

```python
class MySpeechProvider:
    def __init__(self, api_key=None, api_base=None, model=None, voice=None,
                 *, format="opus", speed=1.0, formats=("opus", "mp3")):
        ...

    def response_format(self) -> str:
        return self.format if self.format in self.formats else self.formats[0]

    async def synthesize(self, text: str) -> bytes:
        ...

    async def list_voices(self) -> list[SpeechVoice]:
        ...
```

3. Register the adapter in `nanobot/audio/speech_registry.py`. List supported output formats most-preferred first; the service requests `speech.format` when supported and otherwise the first entry.

```python
SpeechProviderSpec(
    name="my_tts",
    default_model="my-default-tts-model",
    default_voice="my-default-voice",
    adapter="nanobot.providers.speech:MySpeechProvider",
    formats=("opus", "mp3", "wav"),
    aliases=("mytts",),
)
```

The shared `OpenAICompatSpeechProvider` already covers OpenAI-compatible servers. It reads the voice catalog from `GET {base}/models` (entries with task `text-to-speech`, one item per voice with its model ID, names suffixed with the model when a voice ID is ambiguous), falling back to `{base}/audio/voices` then `{base}/voices`. When a 4xx blames `response_format` — Speaches rejects `opus` — it retries once with `mp3` inside the same synthesis; `response_format()` then reports the format actually used so the service sniffs and names the file correctly.

4. Trigger delivery from a channel. Call the shared `BaseChannel.synthesize_speech(text)` helper where the channel already sends audio. Telegram covers both `send()` and `send_delta(stream_end=True)`; the inbound `_voice_input` metadata flag gates `voice-in` mode.

5. Add tests. At minimum cover config resolution, adapter request/response and error handling, OGG sniffing and the ffmpeg/fallback path in `tests/providers/test_speech.py`, channel delivery in the channel's tests, and WebUI settings payload/update behavior in `tests/webui/test_settings_api.py`.

6. Update user-facing docs. Add the provider to the speech provider table in [`configuration.md`](./configuration.md#speech-settings); keep implementation details here.
