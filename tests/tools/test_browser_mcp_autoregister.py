from pathlib import Path
from unittest.mock import MagicMock

import pytest

from nanobot.agent.tools import browser_handoff
from nanobot.agent.tools import mcp as mcp_runtime
from nanobot.config.schema import Config, MCPServerConfig


@pytest.fixture
def config(tmp_path: Path) -> Config:
    config = Config()
    config.agents.defaults.workspace = str(tmp_path / "workspace")
    return config


@pytest.fixture
def wrapper_installed(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    wrapper = tmp_path / "nanobot-browser-mcp"
    wrapper.write_text("#!/bin/sh\n", encoding="utf-8")
    monkeypatch.setattr(browser_handoff, "BROWSER_MCP_WRAPPER_PATH", str(wrapper))
    return wrapper


def test_browser_server_auto_registers_when_installed(
    config: Config, wrapper_installed: Path,
) -> None:
    servers = mcp_runtime._configured_servers(config)
    assert servers["browser"] == MCPServerConfig(command="nanobot-browser-mcp")


def test_configured_browser_server_wins(
    config: Config, wrapper_installed: Path,
) -> None:
    configured = MCPServerConfig(command="custom-browser", args=["--flag"])
    config.tools.mcp_servers = {"browser": configured}
    servers = mcp_runtime._configured_servers(config)
    assert servers["browser"] is configured


def test_no_registration_without_the_wrapper(
    config: Config, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        browser_handoff, "BROWSER_MCP_WRAPPER_PATH", str(tmp_path / "missing"),
    )
    assert "browser" not in mcp_runtime._configured_servers(config)


def test_auto_registration_logs_once(
    config: Config, wrapper_installed: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    log = MagicMock()
    monkeypatch.setattr(mcp_runtime, "logger", log)
    monkeypatch.setattr(mcp_runtime, "_browser_autoregister_logged", False)
    mcp_runtime._configured_servers(config)
    mcp_runtime._configured_servers(config)
    assert log.info.call_count == 1
    assert mcp_runtime._browser_autoregister_logged is True
