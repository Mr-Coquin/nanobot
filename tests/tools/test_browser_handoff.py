from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest

from nanobot.agent.tools import browser_handoff
from nanobot.agent.tools.browser_handoff import BrowserRequestHumanTool
from nanobot.agent.tools.context import RequestContext, ToolContext, request_context
from nanobot.config.schema import ToolsConfig


@pytest.fixture
def wrapper_installed(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    wrapper = tmp_path / "nanobot-browser-mcp"
    wrapper.write_text("#!/bin/sh\n", encoding="utf-8")
    monkeypatch.setattr(browser_handoff, "BROWSER_MCP_WRAPPER_PATH", str(wrapper))
    return wrapper


def _ctx(bus: MagicMock | None = None) -> ToolContext:
    return ToolContext(config=ToolsConfig(), workspace="/tmp", bus=bus)


def test_enabled_follows_the_browser_group_installation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        browser_handoff, "BROWSER_MCP_WRAPPER_PATH", str(tmp_path / "missing"),
    )
    assert BrowserRequestHumanTool.enabled(_ctx()) is False
    wrapper = tmp_path / "nanobot-browser-mcp"
    wrapper.write_text("#!/bin/sh\n", encoding="utf-8")
    monkeypatch.setattr(browser_handoff, "BROWSER_MCP_WRAPPER_PATH", str(wrapper))
    assert BrowserRequestHumanTool.enabled(_ctx()) is True


async def test_execute_requires_a_live_view(
    wrapper_installed: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        "nanobot.webui.browser_view.BrowserViewService.available",
        AsyncMock(return_value=False),
    )
    tool = BrowserRequestHumanTool.create(_ctx())
    result = await tool.execute(reason="solve the CAPTCHA")
    assert result.is_error
    assert "live view is not running" in result


async def test_execute_hands_off_and_waits_for_the_user(
    wrapper_installed: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        "nanobot.webui.browser_view.BrowserViewService.available",
        AsyncMock(return_value=True),
    )
    bus = MagicMock()
    bus.publish_outbound = AsyncMock()
    tool = BrowserRequestHumanTool.create(_ctx(bus))

    # WebUI turns render the native activity card; no extra chat message.
    with request_context(RequestContext(channel="websocket", chat_id="chat-1")):
        result = await tool.execute(reason="solve the CAPTCHA")
    assert not result.is_error
    assert "solve the CAPTCHA" in result
    assert "End your turn" in result
    bus.publish_outbound.assert_not_awaited()

    # Chat channels get a plain-text notice pointing at the Browser panel.
    with request_context(RequestContext(channel="telegram", chat_id="123")):
        result = await tool.execute(reason="enter the 2FA code")
    assert not result.is_error
    bus.publish_outbound.assert_awaited_once()
    notice = bus.publish_outbound.await_args.args[0]
    assert notice.channel == "telegram"
    assert notice.chat_id == "123"
    assert "enter the 2FA code" in notice.content
    assert "Browser panel" in notice.content


def test_schema_requires_a_reason(wrapper_installed: Path) -> None:
    tool = BrowserRequestHumanTool.create(_ctx())
    assert tool.name == "browser_request_human"
    assert tool.validate_params({"reason": "log in"}) == []
    assert tool.validate_params({}) != []
    assert tool.validate_params({"reason": ""}) != []
