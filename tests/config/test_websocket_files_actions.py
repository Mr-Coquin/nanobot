import json
from pathlib import Path

import pytest

from nanobot.channels.websocket.runtime import WebSocketConfig
from nanobot.config.loader import load_config, save_config
from nanobot.config.schema import Config
from nanobot.webui import settings_capabilities
from nanobot.webui.settings_contracts import MutationParams, WebUISettingsError
from nanobot.webui.workspace_files import (
    WorkspaceFilesActionsConfig,
    workspace_files_actions,
)

_OFF = {
    "createFolders": False,
    "renameMove": False,
    "editText": False,
    "overwriteUploads": False,
    "delete": False,
}


def test_every_files_action_is_off_by_default() -> None:
    assert WebSocketConfig().files_actions.model_dump(by_alias=True) == _OFF
    assert workspace_files_actions(Config()) == WorkspaceFilesActionsConfig()
    assert workspace_files_actions(Config.model_validate({"channels": {"websocket": {}}})) == (
        WorkspaceFilesActionsConfig()
    )


def test_switches_are_read_from_the_websocket_channel_section() -> None:
    config = Config.model_validate({
        "channels": {"websocket": {"filesActions": {"delete": True, "editText": True}}},
    })
    assert workspace_files_actions(config).model_dump(by_alias=True) == {
        **_OFF, "delete": True, "editText": True,
    }
    # An unusable section leaves every action off rather than failing open.
    broken = Config.model_validate({"channels": {"websocket": {"filesActions": "yes"}}})
    assert workspace_files_actions(broken) == WorkspaceFilesActionsConfig()
    # The channel config model carries the same switches.
    parsed = WebSocketConfig.model_validate({"filesActions": {"renameMove": True}})
    assert parsed.files_actions.rename_move is True
    assert parsed.files_actions.delete is False


def test_settings_update_stores_the_switches_without_touching_the_channel(tmp_path: Path) -> None:
    path = tmp_path / "config.json"
    path.write_text(
        json.dumps({"channels": {"websocket": {"enabled": True, "port": 9000}}}),
        encoding="utf-8",
    )
    config = load_config(path)
    changed = settings_capabilities.update_file_actions_settings(
        config, MutationParams({"delete": True, "createFolders": True, "editText": False}),
    )
    assert changed is True
    save_config(config, path)
    saved = json.loads(path.read_text(encoding="utf-8"))
    assert saved["channels"]["websocket"] == {
        "enabled": True,
        "port": 9000,
        "filesActions": {**_OFF, "createFolders": True, "delete": True},
    }
    assert workspace_files_actions(load_config(path)).model_dump(by_alias=True) == {
        **_OFF, "createFolders": True, "delete": True,
    }

    # Saving the same values changes nothing.
    assert settings_capabilities.update_file_actions_settings(
        load_config(path), MutationParams({"delete": True}),
    ) is False


def test_settings_update_keeps_a_channel_section_that_is_not_a_dict() -> None:
    class Channels:
        def __init__(self, websocket: object) -> None:
            self.websocket = websocket

    class LoadedConfig:
        def __init__(self, websocket: object) -> None:
            self.channels = Channels(websocket)

    # A section that arrives as a model keeps every other channel setting.
    config = LoadedConfig(WebSocketConfig.model_validate({"enabled": True, "port": 9000}))
    assert settings_capabilities.update_file_actions_settings(
        config, MutationParams({"delete": True}),
    ) is True
    stored = config.channels.websocket
    assert isinstance(stored, dict)
    assert stored["enabled"] is True
    assert stored["port"] == 9000
    assert stored["filesActions"] == {**_OFF, "delete": True}

    # A section that is neither a dict nor a model is refused, never flattened.
    with pytest.raises(WebUISettingsError):
        settings_capabilities.update_file_actions_settings(
            LoadedConfig("nonsense"), MutationParams({"delete": True}),
        )


def test_settings_update_validates_its_input() -> None:
    config = Config()
    with pytest.raises(WebUISettingsError):
        settings_capabilities.update_file_actions_settings(config, MutationParams({}))
    with pytest.raises(WebUISettingsError):
        settings_capabilities.update_file_actions_settings(config, MutationParams({"delete": "maybe"}))
    assert workspace_files_actions(config) == WorkspaceFilesActionsConfig()
