"""Assemble the built-in Kanban tool and slash command."""

from __future__ import annotations

from collections.abc import Callable
from typing import TYPE_CHECKING

from nanobot.kanban.command import register_kanban_command
from nanobot.kanban.store import KanbanStore
from nanobot.kanban.tools import KanbanTool

if TYPE_CHECKING:
    from nanobot.agent.tools.registry import ToolRegistry
    from nanobot.bus.queue import MessageBus
    from nanobot.command.router import CommandRouter
    from nanobot.session.manager import SessionManager


def install_kanban(
    sessions: SessionManager,
    bus: MessageBus,
    tools: ToolRegistry,
    commands: CommandRouter,
    store: KanbanStore,
    *,
    on_wake: Callable[[], None] | None = None,
) -> None:
    """Register the `/kanban` slash command and `kanban` tool."""
    del sessions, bus
    register_kanban_command(commands, store=store, on_wake=on_wake)
    tool = KanbanTool(store, on_wake=on_wake)
    if not tools.has(tool.name):
        tools.register(tool)
