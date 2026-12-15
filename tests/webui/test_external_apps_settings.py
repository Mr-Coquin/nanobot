from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

import pytest
from pydantic import ValidationError
from websockets.datastructures import Headers

from nanobot.bus.queue import MessageBus
from nanobot.config.loader import load_config, save_config
from nanobot.config.schema import Config, ExternalAppConfig, WebUIConfig
from nanobot.webui.settings_api import settings_payload as api_settings_payload
from nanobot.webui.settings_api import update_external_apps_settings
from nanobot.webui.settings_contracts import MutationParams, WebUISettingsError
from nanobot.webui.settings_routes import WebUISettingsRouter
from nanobot.webui.settings_services import WebUISettingsServices
from nanobot.webui.settings_system import system_settings_payload
from nanobot.webui.settings_system import (
    update_external_apps_settings as update_external_apps_system_settings,
)

GRAFANA = {"id": "grafana", "name": "Grafana", "url": "https://dash.example.com"}
JENKINS = {"id": "jenkins", "name": "Jenkins", "url": "http://127.0.0.1:8080/job"}


def test_external_app_schema_accepts_http_and_https_urls() -> None:
    apps = [
        ExternalAppConfig(id="grafana", name="Grafana", url="https://dash.example.com"),
        ExternalAppConfig(id="local-jobs_1", name="Jobs", url="http://localhost:8080/path?q=1"),
    ]
    assert [app.id for app in apps] == ["grafana", "local-jobs_1"]


@pytest.mark.parametrize(
    "url",
    [
        "javascript:alert(1)",
        "data:text/html,<script>",
        "file:///etc/passwd",
        "ftp://example.com",
        "example.com/app",
        "//example.com/app",
        "http://",
        "https://bad host.com",
        "https://example.com\nfoo",
        "https://example.com:bad",
        "https://example.com:99999",
        "  ",
    ],
)
def test_external_app_schema_rejects_non_http_urls(url: str) -> None:
    with pytest.raises(ValidationError):
        ExternalAppConfig(id="app", name="App", url=url)


def test_external_app_schema_strips_and_bounds_fields() -> None:
    app = ExternalAppConfig(id="  grafana  ", name="  Grafana  ", url="  https://dash.example.com  ")
    assert (app.id, app.name, app.url) == ("grafana", "Grafana", "https://dash.example.com")
    with pytest.raises(ValidationError):
        ExternalAppConfig(id="app", name="   ", url="https://example.com")
    with pytest.raises(ValidationError):
        ExternalAppConfig(id="app", name="x" * 81, url="https://example.com")
    with pytest.raises(ValidationError):
        ExternalAppConfig(id="has space", name="App", url="https://example.com")
    with pytest.raises(ValidationError):
        ExternalAppConfig(id="x" * 65, name="App", url="https://example.com")


def test_webui_config_rejects_duplicates_and_more_than_twenty_entries() -> None:
    with pytest.raises(ValidationError, match="unique"):
        WebUIConfig(external_apps=[GRAFANA, dict(GRAFANA, url="https://other.example.com")])
    many = [dict(GRAFANA, id=f"app-{index}") for index in range(21)]
    with pytest.raises(ValidationError, match="20"):
        WebUIConfig(external_apps=many)
    assert len(WebUIConfig(external_apps=many[:20]).external_apps) == 20


def test_config_accepts_camel_case_and_snake_case_external_apps() -> None:
    camel = Config.model_validate({"webui": {"externalApps": [GRAFANA]}})
    snake = Config.model_validate({"webui": {"external_apps": [GRAFANA]}})
    assert camel.webui.external_apps == snake.webui.external_apps
    assert camel.webui.external_apps[0].url == GRAFANA["url"]
    dumped = camel.model_dump(by_alias=True)
    assert dumped["webui"]["externalApps"] == [GRAFANA]
    assert camel.model_dump()["webui"]["external_apps"] == [GRAFANA]
    assert Config().webui.external_apps == []


def test_external_apps_round_trip_through_saved_config(tmp_path: Path) -> None:
    config_path = tmp_path / "config.json"
    config = Config.model_validate({"webui": {"externalApps": [GRAFANA]}})
    save_config(config, config_path)
    assert json.loads(config_path.read_text(encoding="utf-8"))["webui"]["externalApps"] == [GRAFANA]
    loaded = load_config(config_path)
    assert loaded.webui.external_apps == [ExternalAppConfig(**GRAFANA)]


def test_system_settings_payload_exposes_external_apps(tmp_path: Path) -> None:
    config = Config.model_validate({"webui": {"external_apps": [GRAFANA, JENKINS]}})
    payload = system_settings_payload(
        config,
        config_path=tmp_path / "config.json",
        version="0.0.0-test",
        include_usage=False,
    )
    assert payload["external_apps"] == [GRAFANA, JENKINS]
    empty = system_settings_payload(
        Config(),
        config_path=tmp_path / "config.json",
        version="0.0.0-test",
        include_usage=False,
    )
    assert empty["external_apps"] == []
    assert api_settings_payload(config_path=tmp_path / "missing.json")["external_apps"] == []


def test_update_external_apps_settings_replaces_list_and_reports_changes() -> None:
    config = Config.model_validate({"webui": {"external_apps": [GRAFANA]}})
    assert update_external_apps_system_settings(
        config,
        MutationParams({"external_apps": [GRAFANA, JENKINS]}),
    ) is True
    assert [app.id for app in config.webui.external_apps] == ["grafana", "jenkins"]
    assert update_external_apps_system_settings(
        config,
        MutationParams({"externalApps": [GRAFANA, JENKINS]}),
    ) is False
    assert update_external_apps_system_settings(
        config,
        MutationParams({"external_apps": json.dumps([GRAFANA])}),
    ) is True
    assert config.webui.external_apps == [ExternalAppConfig(**GRAFANA)]
    # HTTP query params arrive as JSON strings.
    assert update_external_apps_system_settings(
        config,
        {"external_apps": [json.dumps([GRAFANA, JENKINS])]},
    ) is True
    assert len(config.webui.external_apps) == 2


@pytest.mark.parametrize(
    "params",
    [
        MutationParams({"external_apps": [{"id": "bad", "name": "Bad", "url": "javascript:alert(1)"}]}),
        MutationParams({"externalApps": [{"id": "bad", "name": "Bad", "url": "javascript:alert(1)"}]}),
        MutationParams({"external_apps": [{"id": "bad", "name": "", "url": "https://example.com"}]}),
        MutationParams({"external_apps": [{"id": "a", "name": "A", "url": "https://a.test"}, {"id": "a", "name": "B", "url": "https://b.test"}]}),
        MutationParams({"external_apps": [{"id": f"a{i}", "name": "A", "url": "https://a.test"} for i in range(21)]}),
        MutationParams({"external_apps": "not-json"}),
        MutationParams({"external_apps": {"id": "a"}}),
        MutationParams({}),
    ],
)
def test_update_external_apps_settings_rejects_invalid_input(params: MutationParams) -> None:
    config = Config.model_validate({"webui": {"external_apps": [GRAFANA]}})
    with pytest.raises(WebUISettingsError) as exc_info:
        update_external_apps_system_settings(config, params)
    assert exc_info.value.status == 400
    assert config.webui.external_apps == [ExternalAppConfig(**GRAFANA)]


def _settings_router(config_path: Path) -> WebUISettingsRouter:
    return WebUISettingsRouter(
        settings=WebUISettingsServices.create(config_path),
        bus=MessageBus(),
        logger=SimpleNamespace(exception=lambda *_args: None, warning=lambda *_args: None),
        check_api_token=lambda _request: True,
        parse_query=lambda path: {},
        json_response=lambda payload, **_kwargs: SimpleNamespace(payload=payload),
        error_response=lambda status, message: (status, message),
        runtime_surface="browser",
        runtime_capabilities={},
        mcp_runtime_snapshot=None,
        mcp_reload=None,
        mcp_apply_proxy=None,
        image_generation_reload=None,
        mcp_oauth_redirect_uri=lambda _request: "https://gateway.example/auth/mcp/callback",
    )


@pytest.mark.asyncio
async def test_external_apps_update_route_round_trip_and_errors(tmp_path: Path) -> None:
    config_path = tmp_path / "config.json"
    save_config(Config(), config_path)
    router = _settings_router(config_path)

    result = await router.dispatch_mutation(
        None,
        Headers(),
        "settings.external_apps.update",
        MutationParams({"external_apps": [GRAFANA, JENKINS]}),
    )
    assert result.status_code == 200
    assert result.result is not None
    assert result.result["external_apps"] == [GRAFANA, JENKINS]
    assert load_config(config_path).webui.external_apps == [
        ExternalAppConfig(**GRAFANA),
        ExternalAppConfig(**JENKINS),
    ]

    # Idempotent repeat keeps the same saved state.
    result = await router.dispatch_mutation(
        None,
        Headers(),
        "settings.external_apps.update",
        MutationParams({"externalApps": [GRAFANA, JENKINS]}),
    )
    assert result.status_code == 200

    failure = await router.dispatch_mutation(
        None,
        Headers(),
        "settings.external_apps.update",
        MutationParams({"external_apps": [{"id": "evil", "name": "Evil", "url": "javascript:alert(1)"}]}),
    )
    assert failure.status_code == 400
    assert "url" in str(failure.message)
    assert load_config(config_path).webui.external_apps == [
        ExternalAppConfig(**GRAFANA),
        ExternalAppConfig(**JENKINS),
    ]


@pytest.mark.asyncio
async def test_external_apps_update_settings_api_wrapper_saves_payload(tmp_path: Path) -> None:
    config_path = tmp_path / "config.json"
    save_config(Config.model_validate({"webui": {"external_apps": [GRAFANA]}}), config_path)
    payload = update_external_apps_settings(
        MutationParams({"external_apps": [GRAFANA, JENKINS]}),
        config_path=config_path,
    )
    assert payload["external_apps"] == [GRAFANA, JENKINS]
    assert payload["requires_restart"] is False
    assert load_config(config_path).webui.external_apps == [
        ExternalAppConfig(**GRAFANA),
        ExternalAppConfig(**JENKINS),
    ]
    with pytest.raises(WebUISettingsError) as exc_info:
        update_external_apps_settings(
            MutationParams({"external_apps": [{"id": "x", "name": "X", "url": "data:text/html,x"}]}),
            config_path=config_path,
        )
    assert exc_info.value.status == 400


def test_external_apps_route_is_registered_as_a_mutation() -> None:
    from nanobot.webui.settings_routes import (
        _SETTINGS_MUTATION_PATHS,
        _SETTINGS_ROUTES,
        _SETTINGS_WS_ROUTES,
    )

    path = "/api/settings/external-apps/update"
    assert path in _SETTINGS_ROUTES
    assert path in _SETTINGS_MUTATION_PATHS
    assert _SETTINGS_WS_ROUTES["settings.external_apps.update"].action == "external-apps-update"
