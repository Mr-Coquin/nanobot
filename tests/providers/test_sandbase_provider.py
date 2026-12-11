import json
from unittest.mock import patch

import httpx
import pytest
from openai import AsyncOpenAI

from nanobot.config.schema import Config, ProvidersConfig
from nanobot.providers.factory import make_provider
from nanobot.providers.openai_compat_provider import OpenAICompatProvider
from nanobot.providers.registry import PROVIDERS, find_by_name


def test_sandbase_config_field_exists() -> None:
    config = ProvidersConfig()

    assert hasattr(config, "sandbase")


def test_sandbase_provider_in_registry() -> None:
    specs = {spec.name: spec for spec in PROVIDERS}

    assert "sandbase" in specs
    sandbase = specs["sandbase"]
    assert sandbase.backend == "openai_compat"
    assert sandbase.env_key == "SANDBASE_API_KEY"
    assert sandbase.display_name == "SandBase"
    assert sandbase.is_gateway is True
    assert sandbase.detect_by_base_keyword == "sandbase"
    assert sandbase.default_api_base == "https://api.sandbase.ai/v1"
    assert sandbase.strip_model_prefix is False
    # SandBase documents chat/completions only; do not offer its Anthropic-compatible
    # /v1/messages endpoint or an undocumented Responses surface.
    assert sandbase.request_apis == ("chat_completions", "responses")


def test_sandbase_forced_provider_uses_default_api_base() -> None:
    config = Config.model_validate({
        "providers": {
            "sandbase": {
                "apiKey": "sk-sandbase-test-key",
            },
        },
        "agents": {
            "defaults": {
                "model": "deepseek/deepseek-v4.1-flash",
                "provider": "sandbase",
            },
        },
    })

    model = "deepseek/deepseek-v4.1-flash"
    assert config.get_provider_name(model) == "sandbase"
    assert config.get_api_key(model) == "sk-sandbase-test-key"
    assert config.get_api_base(model) == "https://api.sandbase.ai/v1"


def test_sandbase_gateway_routes_catalog_model_when_configured() -> None:
    config = Config.model_validate({
        "providers": {
            "sandbase": {
                "apiKey": "sk-sandbase-test-key",
            },
        },
        "agents": {
            "defaults": {
                "model": "deepseek/deepseek-v4.1-flash",
            },
        },
    })

    model = "deepseek/deepseek-v4.1-flash"
    assert config.get_provider_name(model) == "sandbase"
    assert config.get_api_key(model) == "sk-sandbase-test-key"
    assert config.get_api_base(model) == "https://api.sandbase.ai/v1"


@pytest.mark.parametrize("model", [
    "deepseek/deepseek-v4.1-flash",
    "deepseek/deepseek-v4.1-flash:free",
])
def test_sandbase_preserves_namespaced_model_id(model: str) -> None:
    spec = find_by_name("sandbase")
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        provider = OpenAICompatProvider(
            api_key="sk-sandbase-test-key",
            default_model=model,
            spec=spec,
        )

    kwargs = provider._build_kwargs(
        messages=[{"role": "user", "content": "hi"}],
        tools=None,
        model=model,
        max_tokens=1024,
        temperature=0.7,
        reasoning_effort=None,
        tool_choice=None,
    )

    assert kwargs["model"] == model
    assert kwargs["max_tokens"] == 1024
    assert "max_completion_tokens" not in kwargs


async def test_sandbase_chat_sends_bearer_key_and_full_model_id() -> None:
    config = Config.model_validate({
        "providers": {"sandbase": {"apiKey": "sk-sandbase-test-key"}},
        "agents": {
            "defaults": {"provider": "sandbase", "model": "deepseek/deepseek-v4.1-flash:free"},
        },
    })
    requests = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        assert json.loads(request.content)["model"] == "deepseek/deepseek-v4.1-flash:free"
        assert request.headers["Authorization"] == "Bearer sk-sandbase-test-key"
        return httpx.Response(200, json={
            "id": "test", "object": "chat.completion", "created": 0,
            "model": "deepseek/deepseek-v4.1-flash:free",
            "choices": [{"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": "OK"}}],
        })

    provider = make_provider(config)
    assert isinstance(provider, OpenAICompatProvider)
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        provider._client = AsyncOpenAI(
            api_key="sk-sandbase-test-key", base_url=provider._effective_base, http_client=http,
        )
        result = await provider.chat([{"role": "user", "content": "Hello"}])
        assert result.content == "OK"
    assert str(requests[0].url) == "https://api.sandbase.ai/v1/chat/completions"
