from __future__ import annotations

import os
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx
import pytest

from nanobot.audio.speech import (
    EffectiveSpeechConfig,
    _synthesize_audio,
    list_speech_voices,
    prepare_speech_text,
    resolve_speech_config,
    synthesize_speech_reply,
    synthesize_speech_sample,
)
from nanobot.audio.speech_registry import (
    get_speech_provider,
    resolve_speech_provider,
    speech_provider_names,
)
from nanobot.config.schema import Config
from nanobot.providers.speech import (
    GroqSpeechProvider,
    MiniMaxSpeechProvider,
    OpenAICompatSpeechProvider,
    OpenAISpeechProvider,
    SiliconFlowSpeechProvider,
    SpeechProviderError,
    _minimax_origin,
    _normalize_voice_list,
)


def _response(status: int, payload: dict | None = None, content: bytes | None = None) -> httpx.Response:
    request = httpx.Request("POST", "https://example.test/audio/speech")
    if content is not None:
        return httpx.Response(status_code=status, content=content, request=request)
    return httpx.Response(status_code=status, json=payload or {}, request=request)


def test_resolver_defaults_precedence_and_credentials() -> None:
    with patch.dict(os.environ, {}, clear=True):
        # OpenAI supplies a default base even though the registry base is empty.
        cfg = Config()
        cfg.speech.provider = "openai"
        cfg.providers.openai.api_key = "sk-test"
        res = resolve_speech_config(cfg)
        assert res.provider == "openai"
        assert res.model == "gpt-4o-mini-tts"
        assert res.voice == "alloy"
        assert res.api_base == "https://api.openai.com/v1"
        assert res.configured is True
        assert res.enabled is False  # speech ships disabled
        assert res.mode == "voice-in"

        # Explicit model/voice override the provider defaults.
        cfg.speech.model = "tts-1-hd"
        cfg.speech.voice = "nova"
        res = resolve_speech_config(cfg)
        assert res.model == "tts-1-hd"
        assert res.voice == "nova"

        # Groq defaults.
        groq = Config()
        groq.speech.provider = "groq"
        groq.providers.groq.api_key = "gsk-test"
        res = resolve_speech_config(groq)
        assert res.model == "canopylabs/orpheus-v1-english"
        assert res.voice == "tara"
        assert res.api_base == "https://api.groq.com/openai/v1"

        # MiniMax falls back to the minimax_anthropic credential.
        mm = Config()
        mm.speech.provider = "minimax"
        mm.providers.minimax_anthropic.api_key = "mm-key"
        res = resolve_speech_config(mm)
        assert res.api_key == "mm-key"
        assert res.api_base == "https://api.minimax.io/v1"
        assert res.model == "speech-2.8-hd"
        assert res.voice == "English_expressive_narrator"
        assert res.configured is True

        # Custom requires an explicit base URL.
        custom = Config()
        custom.speech.provider = "custom"
        custom.providers.custom.api_key = "k"
        assert resolve_speech_config(custom).configured is False
        custom.providers.custom.api_base = "https://tts.test/v1"
        assert resolve_speech_config(custom).configured is True

        # Repr never leaks the key.
        assert "sk-test" not in repr(resolve_speech_config(cfg))


def test_resolver_env_refs_and_siliconflow_env() -> None:
    cfg = Config()
    cfg.speech.provider = "groq"
    cfg.providers.groq.api_key = "${MY_GROQ_KEY}"
    with patch.dict(os.environ, {"MY_GROQ_KEY": "gsk-real"}, clear=True):
        assert resolve_speech_config(cfg).api_key == "gsk-real"
    with patch.dict(os.environ, {}, clear=True):
        res = resolve_speech_config(cfg)
        assert not res.api_key
        assert res.configured is False

    sf = Config()
    sf.speech.provider = "siliconflow"
    with patch.dict(os.environ, {"SILICONFLOW_API_KEY": "sf-env"}, clear=True):
        res = resolve_speech_config(sf)
    assert res.api_key == "sf-env"
    assert res.api_base == "https://api.siliconflow.cn/v1"


def test_registry_specs_aliases_and_adapters() -> None:
    assert get_speech_provider("minimaxi").name == "minimax"
    assert resolve_speech_provider(None).name == "openai"
    assert get_speech_provider("nope") is None
    assert set(speech_provider_names()) == {"openai", "groq", "siliconflow", "custom", "minimax"}

    assert get_speech_provider("openai").load_adapter() is OpenAISpeechProvider
    assert get_speech_provider("minimax").load_adapter() is MiniMaxSpeechProvider
    assert get_speech_provider("groq").formats == ("wav",)
    assert "opus" in get_speech_provider("custom").formats


@pytest.mark.asyncio
async def test_openai_compat_request_body_format_and_retry() -> None:
    provider = OpenAICompatSpeechProvider(
        api_key="k", api_base="https://tts.test/v1/", model="tts-1",
        voice="alloy", format="opus", formats=("opus", "mp3"),
    )
    post = AsyncMock(return_value=_response(200, content=b"OggS-audio"))
    with patch("httpx.AsyncClient.post", post):
        assert await provider.synthesize("hello") == b"OggS-audio"
    kwargs = post.await_args.kwargs
    assert post.await_args.args[0] == "https://tts.test/v1/audio/speech"
    assert kwargs["json"] == {
        "model": "tts-1", "input": "hello", "voice": "alloy", "response_format": "opus",
    }
    assert kwargs["headers"]["Authorization"] == "Bearer k"

    # Unsupported desired format falls back to the provider's best.
    wav_only = OpenAICompatSpeechProvider(
        api_key="k", api_base="https://tts.test/v1", format="opus", formats=("wav",),
    )
    post = AsyncMock(return_value=_response(200, content=b"RIFF"))
    with patch("httpx.AsyncClient.post", post):
        await wav_only.synthesize("hi")
    assert post.await_args.kwargs["json"]["response_format"] == "wav"

    # gpt-4o-mini-tts only emits mp3/wav even though opus is requested.
    mini = OpenAISpeechProvider(
        api_key="k", api_base="https://api.openai.com/v1",
        model="gpt-4o-mini-tts", format="opus",
        formats=get_speech_provider("openai").formats,
    )
    assert mini.response_format() == "mp3"

    # Speed is omitted at the normal rate and sent when changed.
    fast = OpenAICompatSpeechProvider(api_key="k", api_base="https://tts.test/v1", speed=1.5)
    post = AsyncMock(return_value=_response(200, content=b"x"))
    with patch("httpx.AsyncClient.post", post):
        await fast.synthesize("hi")
    assert post.await_args.kwargs["json"]["speed"] == 1.5

    # 4xx fails fast without retry.
    post = AsyncMock(return_value=_response(400, {"error": "bad"}))
    with patch("httpx.AsyncClient.post", post), patch("asyncio.sleep", AsyncMock()):
        with pytest.raises(SpeechProviderError):
            await provider.synthesize("hi")
    assert post.await_count == 1

    # 429 retries then succeeds.
    post = AsyncMock(side_effect=[_response(429, {}), _response(200, content=b"ok")])
    with patch("httpx.AsyncClient.post", post), patch("asyncio.sleep", AsyncMock()):
        assert await provider.synthesize("hi") == b"ok"
    assert post.await_count == 2


@pytest.mark.asyncio
async def test_openai_compat_retries_rejected_format_with_mp3() -> None:
    def speaches() -> OpenAICompatSpeechProvider:
        return OpenAICompatSpeechProvider(
            api_key="k", api_base="http://127.0.0.1:8000/v1",
            model="speaches-ai/piper-ru_RU-irina-medium", voice="irina", format="opus",
            formats=get_speech_provider("custom").formats,
        )

    provider = speaches()
    post = AsyncMock(side_effect=[
        _response(400, {"detail": "Unsupported response format: opus"}),
        _response(200, content=b"ID3mp3"),
    ])
    with patch("httpx.AsyncClient.post", post):
        assert await provider.synthesize("привет") == b"ID3mp3"
    assert post.await_count == 2
    first, second = (call.kwargs["json"] for call in post.await_args_list)
    assert first["response_format"] == "opus"
    assert second["response_format"] == "mp3"
    assert second["model"] == "speaches-ai/piper-ru_RU-irina-medium"
    assert second["voice"] == "irina"
    # The service sniffs and names the file against the format actually used.
    assert provider.response_format() == "mp3"

    # A pydantic-style 422 about response_format is the same signal.
    post = AsyncMock(side_effect=[
        _response(422, {"detail": [{"loc": ["body", "response_format"],
                                   "msg": "Input should be 'mp3', 'wav' or 'flac'"}]}),
        _response(200, content=b"RIFFwav"),
    ])
    with patch("httpx.AsyncClient.post", post):
        assert await speaches().synthesize("hi") == b"RIFFwav"
    assert post.await_args.kwargs["json"]["response_format"] == "mp3"

    # A rejection naming only the format value is the same signal.
    post = AsyncMock(side_effect=[
        _response(400, {"detail": "opus is not supported by this model"}),
        _response(200, content=b"ID3mp3"),
    ])
    with patch("httpx.AsyncClient.post", post):
        assert await speaches().synthesize("hi") == b"ID3mp3"
    assert post.await_count == 2

    # A 4xx that does not blame the format fails fast.
    post = AsyncMock(return_value=_response(400, {"detail": "Unknown voice: nope"}))
    with patch("httpx.AsyncClient.post", post):
        with pytest.raises(SpeechProviderError):
            await speaches().synthesize("hi")
    assert post.await_count == 1

    # Without mp3 in the provider's formats there is nothing to retry with.
    opus_only = OpenAICompatSpeechProvider(
        api_key="k", api_base="https://tts.test/v1", format="opus", formats=("opus",),
    )
    post = AsyncMock(return_value=_response(400, {"detail": "Unsupported response format: opus"}))
    with patch("httpx.AsyncClient.post", post):
        with pytest.raises(SpeechProviderError):
            await opus_only.synthesize("hi")
    assert post.await_count == 1


@pytest.mark.asyncio
async def test_synthesize_audio_reports_the_retried_format() -> None:
    resolved = EffectiveSpeechConfig(
        enabled=True, mode="always", provider="custom",
        model="speaches-ai/piper-ru_RU-irina-medium", voice="irina",
        format="opus", max_chars=1500, send_text=True, fallback="audio", speed=1.0,
        api_key="k", api_base="http://127.0.0.1:8000/v1", configured=True,
    )
    post = AsyncMock(side_effect=[
        _response(400, {"detail": "Unsupported response format: opus"}),
        _response(200, content=b"ID3mp3"),
    ])
    with patch("httpx.AsyncClient.post", post):
        data, requested = await _synthesize_audio("hi", resolved)
    assert data == b"ID3mp3"
    assert requested == "mp3"


@pytest.mark.asyncio
async def test_minimax_request_hex_and_errors() -> None:
    provider = MiniMaxSpeechProvider(
        api_key="mm", api_base="https://api.minimax.io/v1",
        model="speech-2.8-hd", voice="Russian_ReliableMan", format="opus",
    )
    audio = b"OggS-minimax"
    post = AsyncMock(return_value=_response(200, {
        "data": {"audio": audio.hex(), "status": 2},
        "base_resp": {"status_code": 0, "status_msg": "success"},
    }))
    with patch("httpx.AsyncClient.post", post):
        assert await provider.synthesize("привет") == audio
    args, kwargs = post.await_args
    assert args[0] == "https://api.minimax.io/v1/t2a_v2"
    body = kwargs["json"]
    assert body["model"] == "speech-2.8-hd"
    assert body["text"] == "привет"
    assert body["output_format"] == "hex"
    assert body["voice_setting"]["voice_id"] == "Russian_ReliableMan"
    assert body["audio_setting"] == {"format": "opus", "sample_rate": 24000, "channel": 1}

    # mp3 uses the 32 kHz default.
    mp3 = MiniMaxSpeechProvider(api_key="mm", format="mp3")
    post = AsyncMock(return_value=_response(200, {
        "data": {"audio": b"ID3".hex()}, "base_resp": {"status_code": 0},
    }))
    with patch("httpx.AsyncClient.post", post):
        await mp3.synthesize("hi")
    assert post.await_args.kwargs["json"]["audio_setting"]["sample_rate"] == 32000

    # Non-zero base_resp status is an error.
    post = AsyncMock(return_value=_response(200, {
        "base_resp": {"status_code": 2013, "status_msg": "invalid params"},
    }))
    with patch("httpx.AsyncClient.post", post), patch("asyncio.sleep", AsyncMock()):
        with pytest.raises(SpeechProviderError, match="2013"):
            await provider.synthesize("hi")

    assert _minimax_origin("https://api.minimaxi.com/v1/") == "https://api.minimaxi.com"
    assert _minimax_origin("https://api.minimax.io") == "https://api.minimax.io"


def test_prepare_speech_text_cleanup_and_truncation() -> None:
    raw = (
        "<think>secret plan</think>\n"
        "# Title\n"
        "Some **bold** and _italic_ text with a [link](https://x.test).\n"
        "```python\nprint('code')\n```\n"
        "Done."
    )
    cleaned = prepare_speech_text(raw, 1500)
    assert "secret plan" not in cleaned
    assert "print" not in cleaned
    assert "#" not in cleaned and "**" not in cleaned
    assert "bold" in cleaned and "link" in cleaned
    assert "https://x.test" not in cleaned

    # Truncation prefers a sentence boundary within the limit.
    long = "First sentence. " + "word " * 400 + "Last sentence."
    out = prepare_speech_text(long, 100)
    assert len(out) <= 100
    assert out == "First sentence."

    assert prepare_speech_text("   ", 100) == ""


@pytest.mark.asyncio
async def test_synthesize_reply_sniff_transcode_and_fallback(tmp_path, monkeypatch) -> None:
    cfg = Config()
    cfg.speech.enabled = True
    cfg.speech.provider = "openai"
    cfg.providers.openai.api_key = "sk-test"
    monkeypatch.setattr("nanobot.audio.speech.get_media_dir", lambda _sub: tmp_path)

    async def fake_audio(_text, _resolved, **_kwargs):
        return fake_audio.data, fake_audio.format

    # Real OGG passes through as a voice note.
    fake_audio.data, fake_audio.format = b"OggS-real", "opus"
    with patch("nanobot.audio.speech._synthesize_audio", fake_audio):
        path = await synthesize_speech_reply("hello", config=cfg)
    assert path is not None and path.suffix == ".ogg"
    assert path.read_bytes() == b"OggS-real"

    # Non-OGG with ffmpeg transcodes to OGG.
    fake_audio.data, fake_audio.format = b"ID3mp3", "mp3"

    def fake_run(cmd, **_kwargs):
        Path(cmd[-1]).write_bytes(b"OggS-transcoded")
        return SimpleNamespace(returncode=0)

    monkeypatch.setattr("nanobot.audio.speech.shutil.which", lambda _: "/usr/bin/ffmpeg")
    monkeypatch.setattr("nanobot.audio.speech.subprocess.run", fake_run)
    with patch("nanobot.audio.speech._synthesize_audio", fake_audio):
        path = await synthesize_speech_reply("hello", config=cfg)
    assert path is not None and path.suffix == ".ogg"
    assert path.read_bytes() == b"OggS-transcoded"

    # No ffmpeg + fallback audio keeps the original container.
    monkeypatch.setattr("nanobot.audio.speech.shutil.which", lambda _: None)
    with patch("nanobot.audio.speech._synthesize_audio", fake_audio):
        path = await synthesize_speech_reply("hello", config=cfg)
    assert path is not None and path.suffix == ".mp3"

    # No ffmpeg + fallback text skips audio entirely.
    cfg.speech.fallback = "text"
    with patch("nanobot.audio.speech._synthesize_audio", fake_audio):
        assert await synthesize_speech_reply("hello", config=cfg) is None

    # Disabled or unconfigured never synthesizes.
    cfg.speech.fallback = "audio"
    cfg.speech.enabled = False
    with patch("nanobot.audio.speech._synthesize_audio", AsyncMock()) as synth:
        assert await synthesize_speech_reply("hello", config=cfg) is None
    synth.assert_not_awaited()


@pytest.mark.asyncio
async def test_synthesize_reply_swallows_provider_errors(tmp_path, monkeypatch) -> None:
    cfg = Config()
    cfg.speech.enabled = True
    cfg.providers.openai.api_key = "sk-test"
    monkeypatch.setattr("nanobot.audio.speech.get_media_dir", lambda _sub: tmp_path)
    with patch(
        "nanobot.audio.speech._synthesize_audio",
        AsyncMock(side_effect=SpeechProviderError("boom")),
    ):
        assert await synthesize_speech_reply("hello", config=cfg) is None


@pytest.mark.asyncio
async def test_list_voices_static_minimax_and_custom_probe() -> None:
    # OpenAI static catalog.
    cfg = Config()
    cfg.speech.provider = "openai"
    cfg.providers.openai.api_key = "sk-test"
    voices = await list_speech_voices(cfg)
    ids = [v["id"] for v in voices]
    assert "alloy" in ids and "verse" in ids and len(ids) == 11

    # MiniMax merges system/cloning/generation and derives language.
    mm = Config()
    mm.speech.provider = "minimax"
    mm.providers.minimax.api_key = "mm"
    post = AsyncMock(return_value=_response(200, {
        "system_voice": [
            {"voice_id": "Russian_ReliableMan", "voice_name": "Reliable Man",
             "description": ["calm", "male"], "created_time": 1},
        ],
        "voice_cloning": [{"voice_id": "clone123", "description": "mine", "created_time": 2}],
        "voice_generation": [],
        "base_resp": {"status_code": 0},
    }))
    with patch("httpx.AsyncClient.post", post):
        voices = await list_speech_voices(mm)
    assert post.await_args.args[0] == "https://api.minimax.io/v1/get_voice"
    assert post.await_args.kwargs["json"] == {"voice_type": "all"}
    by_id = {v["id"]: v for v in voices}
    assert by_id["Russian_ReliableMan"]["language"] == "Russian"
    assert by_id["Russian_ReliableMan"]["name"] == "Reliable Man"
    assert by_id["Russian_ReliableMan"]["description"] == "calm male"
    assert by_id["clone123"]["name"] == "clone123"
    assert "language" not in by_id["clone123"]

    # Custom probes /models first, then the OpenAI-compatible voice endpoints.
    custom = Config()
    custom.speech.provider = "custom"
    custom.providers.custom.api_key = "k"
    custom.providers.custom.api_base = "https://tts.test/v1"
    get = AsyncMock(return_value=httpx.Response(
        200, json={"voices": [{"id": "piper-ru", "name": "Irina", "language": "ru"}]},
        request=httpx.Request("GET", "https://tts.test/v1/audio/voices"),
    ))
    with patch("httpx.AsyncClient.get", get):
        voices = await list_speech_voices(custom)
    assert [call.args[0] for call in get.await_args_list] == [
        "https://tts.test/v1/models", "https://tts.test/v1/audio/voices",
    ]
    assert voices == [{"id": "piper-ru", "name": "Irina", "language": "ru"}]

    # Probe failure degrades to an empty list (free text).
    get = AsyncMock(side_effect=httpx.ConnectError("down"))
    with patch("httpx.AsyncClient.get", get):
        assert await list_speech_voices(custom) == []


@pytest.mark.asyncio
async def test_custom_voice_catalog_from_models_and_fallback() -> None:
    base = "http://127.0.0.1:8000/v1"
    provider = OpenAICompatSpeechProvider(api_key="k", api_base=base)

    def get_response(path: str, payload: object, status: int = 200) -> httpx.Response:
        return httpx.Response(status, json=payload, request=httpx.Request("GET", f"{base}{path}"))

    # Speaches lists each Piper/Kokoro model with its voices; the model ID must
    # travel with the voice because /audio/voices does not carry it.
    models = {"object": "list", "data": [
        {"id": "speaches-ai/piper-ru_RU-irina-medium", "object": "model", "task": "text-to-speech",
         "language": ["ru"], "sample_rate": 22050,
         "voices": [{"name": "irina", "language": "ru", "id": "irina"}]},
        {"id": "speaches-ai/piper-ru_RU-denis-medium", "object": "model", "task": "text-to-speech",
         "language": ["ru"], "voices": [{"name": "denis", "language": "ru", "id": "denis"}]},
        {"id": "speaches-ai/kokoro", "object": "model", "task": "text-to-speech", "language": ["en"],
         "voices": [{"name": "irina", "id": "irina"}, {"name": "af_heart", "id": "af_heart"}]},
        {"id": "speaches-ai/whisper-base", "object": "model", "task": "automatic-speech-recognition"},
    ]}
    get = AsyncMock(return_value=get_response("/models", models))
    with patch("httpx.AsyncClient.get", get):
        voices = await provider.list_voices()
    assert get.await_count == 1
    assert get.await_args.args[0] == f"{base}/models"
    assert voices == [
        {"id": "irina", "name": "irina (piper-ru_RU-irina-medium)", "language": "ru",
         "model": "speaches-ai/piper-ru_RU-irina-medium"},
        {"id": "denis", "name": "denis", "language": "ru",
         "model": "speaches-ai/piper-ru_RU-denis-medium"},
        {"id": "irina", "name": "irina (kokoro)", "language": "en", "model": "speaches-ai/kokoro"},
        {"id": "af_heart", "name": "af_heart", "language": "en", "model": "speaches-ai/kokoro"},
    ]

    # No /models endpoint: fall back to /audio/voices, without a model.
    get = AsyncMock(side_effect=[
        get_response("/models", {"detail": "Not Found"}, 404),
        get_response("/audio/voices", {"object": "list", "voices": [
            {"name": "irina", "language": "ru", "id": "irina"},
        ]}),
    ])
    with patch("httpx.AsyncClient.get", get):
        voices = await provider.list_voices()
    assert [call.args[0] for call in get.await_args_list] == [f"{base}/models", f"{base}/audio/voices"]
    assert voices == [{"id": "irina", "name": "irina", "language": "ru"}]

    # Only speech-to-text models advertised: keep probing down to /voices.
    get = AsyncMock(side_effect=[
        get_response("/models", {"data": [{"id": "whisper", "task": "automatic-speech-recognition"}]}),
        get_response("/audio/voices", {"detail": "Not Found"}, 404),
        get_response("/voices", ["irina", "denis"]),
    ])
    with patch("httpx.AsyncClient.get", get):
        voices = await provider.list_voices()
    assert [call.args[0] for call in get.await_args_list] == [
        f"{base}/models", f"{base}/audio/voices", f"{base}/voices",
    ]
    assert voices == [{"id": "irina", "name": "irina"}, {"id": "denis", "name": "denis"}]


def test_normalize_voice_list_shapes() -> None:
    assert _normalize_voice_list(["a", "b"]) == [{"id": "a", "name": "a"}, {"id": "b", "name": "b"}]
    assert _normalize_voice_list({"voices": [{"voice_id": "x", "voice_name": "X"}]}) == [
        {"id": "x", "name": "X"},
    ]
    assert _normalize_voice_list({"nope": 1}) == []
    assert _normalize_voice_list("bad") == []


@pytest.mark.asyncio
async def test_speech_sample_returns_bytes_and_mime() -> None:
    resolved = EffectiveSpeechConfig(
        enabled=True, mode="always", provider="openai", model="tts-1", voice="alloy",
        format="opus", max_chars=1500, send_text=True, fallback="audio", speed=1.0,
        api_key="sk-test", api_base="https://api.openai.com/v1", configured=True,
    )
    with patch(
        "nanobot.audio.speech._synthesize_audio",
        AsyncMock(return_value=(b"OggS-sample", "opus")),
    ):
        data, mime = await synthesize_speech_sample("hi", resolved)
    assert data == b"OggS-sample"
    assert mime == "audio/ogg"


@pytest.mark.asyncio
async def test_groq_static_voices_and_siliconflow_free_text() -> None:
    groq = GroqSpeechProvider(api_key="gsk", api_base="https://api.groq.com/openai/v1")
    voices = await groq.list_voices()
    assert [v["id"] for v in voices] == ["tara", "leah", "jess", "leo", "dan", "mia", "zac", "zoe"]

    sf = SiliconFlowSpeechProvider(api_key="sf", api_base="https://api.siliconflow.cn/v1")
    get = AsyncMock()
    with patch("httpx.AsyncClient.get", get):
        assert await sf.list_voices() == []
    get.assert_not_awaited()
