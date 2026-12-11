"""Ask a human to complete a step in the agent's browser (CAPTCHA, login, 2FA)."""

from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING, Any

from nanobot.agent.tools.base import Tool, ToolResult, tool_parameters
from nanobot.agent.tools.context import ToolContext, current_request_context
from nanobot.agent.tools.schema import StringSchema, tool_parameters_schema
from nanobot.bus.events import OutboundMessage

if TYPE_CHECKING:
    from nanobot.bus.queue import MessageBus

# Installed by the Docker ``browser`` system tools group; takeover with a live
# view is that group's default mode.
BROWSER_MCP_WRAPPER_PATH = "/usr/local/bin/nanobot-browser-mcp"


@tool_parameters(
    tool_parameters_schema(
        reason=StringSchema(
            "What the human needs to do in the browser, "
            "for example 'solve the CAPTCHA on the login page'.",
            min_length=1,
            max_length=500,
        ),
        required=["reason"],
    )
)
class BrowserRequestHumanTool(Tool):
    """Hand the browser over to the user and end the turn until they reply."""

    def __init__(self, bus: MessageBus | None = None) -> None:
        self._bus = bus

    @classmethod
    def enabled(cls, ctx: ToolContext) -> bool:
        return Path(BROWSER_MCP_WRAPPER_PATH).is_file()

    @classmethod
    def create(cls, ctx: ToolContext) -> Tool:
        return cls(bus=ctx.bus)

    @property
    def name(self) -> str:
        return "browser_request_human"

    @property
    def description(self) -> str:
        return (
            "Ask the user to complete a step in the agent's browser (CAPTCHA, login, "
            "2FA code, payment confirmation). The user sees the request in the WebUI "
            "Browser panel and takes over the live view. After calling this tool, end "
            "your turn and wait for the user's reply before continuing."
        )

    async def execute(self, reason: str, **kwargs: Any) -> Any:
        from nanobot.webui.browser_view import BrowserViewService

        if not await BrowserViewService().available():
            return ToolResult.error(
                "Error: the browser live view is not running. Use the browser tools to "
                "start the browser first, then request the handoff again."
            )
        request_ctx = current_request_context()
        if (
            self._bus is not None
            and request_ctx is not None
            and request_ctx.channel != "websocket"
        ):
            await self._bus.publish_outbound(OutboundMessage(
                channel=request_ctx.channel,
                chat_id=request_ctx.chat_id,
                content=(
                    f"The agent needs your help in the browser: {reason}. "
                    "Open the WebUI Browser panel to complete the step, then reply here."
                ),
            ))
        return ToolResult(
            f"Browser handoff requested: {reason}. End your turn now and wait for the "
            "user's reply. The user completes the step in the Browser panel; do not "
            "retry or continue browsing until they respond."
        )
