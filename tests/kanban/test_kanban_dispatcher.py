from __future__ import annotations

import asyncio
import json
from collections import defaultdict
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest

from nanobot.agent.autocompact import AutoCompact
from nanobot.agent.tools.context import RequestContext, request_context
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.command.results import message_text
from nanobot.command.router import CommandContext, CommandRouter
from nanobot.config.live_settings import SettingsStore
from nanobot.config.schema import AgentDefaults, Config
from nanobot.kanban.assembly import install_kanban
from nanobot.kanban.dispatcher import KanbanDispatcher
from nanobot.kanban.models import KanbanCard
from nanobot.kanban.store import KanbanStore
from nanobot.kanban.tools import KanbanTool
from nanobot.session.manager import Session, SessionManager


def test_kanban_config_defaults():
    cfg = Config()
    kanban = cfg.agents.defaults.kanban
    assert kanban.enabled is False
    assert kanban.max_concurrent_workers == 1
    assert kanban.poll_interval_seconds == 2.0
    assert kanban.record_to_dream is True


@pytest.mark.asyncio
async def test_dispatcher_execution_notifications_and_dream(tmp_path: Path):
    store = KanbanStore.for_workspace(tmp_path)
    card = store.create_card(
        "Send report",
        notify_channel="telegram",
        notify_chat_id="chat-42",
        notify_metadata={"message_id": "10"},
    )
    outbound: list[OutboundMessage] = []
    dream_records: list[tuple[str, str]] = []

    async def run_card(item: KanbanCard) -> str:
        assert item.session_key == "kanban:K-0001"
        return "Report delivered successfully."

    async def publish_outbound(msg: OutboundMessage) -> None:
        outbound.append(msg)

    def record_history(entry: str, session_key: str) -> None:
        dream_records.append((entry, session_key))

    dispatcher = KanbanDispatcher(
        store,
        run_card,
        publish_outbound,
        record_history=record_history,
        max_concurrent_workers=1,
        poll_interval=0.05,
        is_channel_enabled=lambda ch: ch == "telegram",
        record_to_dream=True,
    )
    task = asyncio.create_task(dispatcher.run())
    try:
        for _ in range(50):
            done_card = store.get_card(card.id)
            if done_card is not None and done_card.status == "done" and outbound:
                break
            await asyncio.sleep(0.02)
    finally:
        dispatcher.stop()
        await asyncio.wait_for(task, timeout=2.0)

    final_card = store.get_card(card.id)
    assert final_card is not None
    assert final_card.status == "done"
    assert final_card.result_summary == "Report delivered successfully."
    assert len(outbound) == 1
    assert outbound[0].channel == "telegram"
    assert outbound[0].chat_id == "chat-42"
    assert "Report delivered successfully." in outbound[0].content
    assert dream_records == [
        ("[Kanban K-0001: Send report] Report delivered successfully.", "kanban:K-0001"),
    ]


@pytest.mark.asyncio
async def test_dispatcher_serializes_shared_resource_across_two_workers(tmp_path: Path):
    store = KanbanStore.for_workspace(tmp_path)
    c1 = store.create_card("Browser A", priority=10, resources=["browser"])
    c2 = store.create_card("Browser B", priority=9, resources=["browser"])
    c3 = store.create_card("Mail C", priority=8, resources=["mail"])

    active: set[str] = set()
    browser_overlap = False
    concurrent_with_other = False
    c1_entered = asyncio.Event()
    c3_entered = asyncio.Event()
    release_c1 = asyncio.Event()

    async def run_card(item: KanbanCard) -> str:
        nonlocal browser_overlap, concurrent_with_other
        if "browser" in item.resources:
            if any(x in active for x in (c1.id, c2.id)):
                browser_overlap = True
        active.add(item.id)
        try:
            if item.id == c1.id:
                c1_entered.set()
                await release_c1.wait()
            elif item.id == c3.id:
                if c1.id in active:
                    concurrent_with_other = True
                c3_entered.set()
            return f"finished {item.id}"
        finally:
            active.discard(item.id)

    dispatcher = KanbanDispatcher(
        store,
        run_card,
        AsyncMock(),
        max_concurrent_workers=2,
        poll_interval=0.05,
    )
    task = asyncio.create_task(dispatcher.run())
    try:
        await asyncio.wait_for(c1_entered.wait(), timeout=2.0)
        await asyncio.wait_for(c3_entered.wait(), timeout=2.0)
        assert concurrent_with_other is True
        # While c1 holds "browser", c2 must still be ready.
        assert store.get_card(c2.id).status == "ready"
        release_c1.set()

        for _ in range(50):
            if store.get_card(c2.id).status == "done":
                break
            await asyncio.sleep(0.02)
    finally:
        dispatcher.stop()
        await asyncio.wait_for(task, timeout=2.0)

    assert browser_overlap is False
    assert store.get_card(c1.id).status == "done"
    assert store.get_card(c2.id).status == "done"
    assert store.get_card(c3.id).status == "done"


@pytest.mark.asyncio
async def test_dispatcher_waiting_approval_and_failure_flow(tmp_path: Path):
    store = KanbanStore.for_workspace(tmp_path)
    tool = KanbanTool(store)
    c1 = store.create_card(
        "Send external email",
        notify_channel="telegram",
        notify_chat_id="99",
    )
    c2 = store.create_card(
        "Broken task",
        notify_channel="telegram",
        notify_chat_id="99",
    )
    outbound: list[OutboundMessage] = []

    async def run_card(item: KanbanCard) -> str:
        if item.id == c1.id:
            if not item.approval_note:
                with request_context(RequestContext(channel="cli", chat_id=item.id, session_key=item.session_key)):
                    await tool.execute(action="request_approval", summary="Ready to send email")
                return "Paused for approval."
            return f"Sent after note: {item.approval_note}"
        raise RuntimeError("SMTP timeout")

    async def publish(msg: OutboundMessage) -> None:
        outbound.append(msg)

    dispatcher = KanbanDispatcher(
        store,
        run_card,
        publish,
        poll_interval=0.05,
        is_channel_enabled=lambda ch: ch == "telegram",
    )
    task = asyncio.create_task(dispatcher.run())
    try:
        for _ in range(50):
            s1 = store.get_card(c1.id)
            s2 = store.get_card(c2.id)
            if s1 and s1.status == "waiting_approval" and s2 and s2.status == "failed" and len(outbound) >= 2:
                break
            await asyncio.sleep(0.02)

        approval_msg = next(m for m in outbound if m.buttons)
        assert approval_msg.buttons == [[f"/kanban approve {c1.id}", f"/kanban reject {c1.id}"]]
        assert f"/kanban approve {c1.id}" in approval_msg.content

        store.approve_card(c1.id, note="Proceed", resume=True)
        dispatcher.wake()

        for _ in range(50):
            if store.get_card(c1.id).status == "done":
                break
            await asyncio.sleep(0.02)
    finally:
        dispatcher.stop()
        await asyncio.wait_for(task, timeout=2.0)

    done_c1 = store.get_card(c1.id)
    assert done_c1.status == "done"
    assert done_c1.result_summary == "Sent after note: Proceed"
    failed_c2 = store.get_card(c2.id)
    assert failed_c2.status == "failed"
    assert failed_c2.error == "SMTP timeout"


@pytest.mark.asyncio
async def test_kanban_tool_and_slash_commands(tmp_path: Path):
    store = KanbanStore.for_workspace(tmp_path)
    woke = 0

    def wake() -> None:
        nonlocal woke
        woke += 1

    sessions = MagicMock(spec=SessionManager)
    bus = MessageBus()
    tools = ToolRegistry()
    router = CommandRouter()
    install_kanban(sessions, bus, tools, router, store, on_wake=wake)

    tool = tools.get("kanban")
    assert isinstance(tool, KanbanTool)

    with request_context(
        RequestContext(
            channel="telegram",
            chat_id="room-7",
            session_key="telegram:room-7",
            metadata={"topic": "ops"},
        )
    ):
        created_raw = await tool.execute(
            action="create",
            title="Check inbox",
            resources=["mail"],
        )
    created = json.loads(created_raw)["card"]
    assert created["notify_channel"] == "telegram"
    assert created["notify_chat_id"] == "room-7"
    assert created["notify_metadata"] == {"topic": "ops"}
    assert woke == 1

    loop = MagicMock()
    for text, expected in (
        ("/kanban add Write summary", "Added K-0002: Write summary"),
        ("/kanban", "K-0001"),
        ("/kanban show K-0002", "K-0002 [ready] Write summary"),
        ("/kanban cancel K-0002", "Cancelled K-0002."),
    ):
        msg = InboundMessage(channel="telegram", sender_id="u1", chat_id="room-7", content=text)
        out = await router.dispatch(CommandContext(msg=msg, session=None, key=msg.session_key, raw=text, loop=loop))
        assert out is not None
        assert expected in message_text(out)

    # Disabled command registration replies cleanly.
    disabled_router = CommandRouter()
    from nanobot.kanban.command import register_kanban_command

    register_kanban_command(disabled_router)
    msg = InboundMessage(channel="websocket", sender_id="u1", chat_id="c1", content="/kanban")
    out = await disabled_router.dispatch(CommandContext(msg=msg, session=None, key=msg.session_key, raw="/kanban", loop=loop))
    assert out is not None
    assert "disabled" in message_text(out).lower()


@pytest.mark.asyncio
async def test_autocompact_skips_kanban_sessions():
    old_dt = datetime.now() - timedelta(minutes=30)
    sessions = MagicMock(spec=SessionManager)
    sessions.state.list_session_activity = AsyncMock(return_value=[("kanban:K-0001", old_dt)])
    sessions.state.has_unarchived_messages = AsyncMock(return_value=True)
    sessions.state.get_header = AsyncMock(return_value=Session(key="kanban:K-0001"))

    consolidator = MagicMock()
    consolidator.compact_idle_session = AsyncMock()
    ac = AutoCompact(
        sessions=sessions,
        consolidator=consolidator,
        settings_store=SettingsStore.from_defaults(AgentDefaults(session_ttl_minutes=15)),
        session_lock=defaultdict(asyncio.Lock).__getitem__,
    )
    scheduled: list = []

    def schedule_bg(coro):
        coro.close()
        scheduled.append(coro)

    await ac.check_expired(schedule_bg, AsyncMock())
    assert scheduled == []
    sessions.state.has_unarchived_messages.assert_not_awaited()


def test_kanban_tool_schema_is_json_serializable(tmp_path: Path):
    import json

    tool = KanbanTool(KanbanStore.for_workspace(tmp_path))
    schema = tool.to_schema()
    rendered = json.dumps(schema)
    assert rendered
    params = schema["function"]["parameters"]
    assert "description" in params["properties"]
    assert params["properties"]["description"]["type"] == ["string", "null"]
    assert "description" not in params or isinstance(params["description"], str)


@pytest.mark.asyncio
async def test_dispatcher_preserves_self_completed_summary_or_falls_back_to_reply(tmp_path: Path):
    store = KanbanStore.for_workspace(tmp_path)
    tool = KanbanTool(store)
    card1 = store.create_card(
        "Tool summary card",
        notify_channel="websocket",
        notify_chat_id="chat-1",
    )
    card2 = store.create_card(
        "Reply fallback card",
        notify_channel="websocket",
        notify_chat_id="chat-2",
    )
    outbound: list[OutboundMessage] = []
    history_entries: list[tuple[str, str]] = []

    async def run_card(card):
        if card.id == card1.id:
            await tool.execute(
                action="update",
                card_id=card.id,
                status="done",
                summary="Saved from tool",
                artifacts=["out.txt"],
            )
            return "Final chat reply"
        await tool.execute(action="update", card_id=card.id, status="done")
        return "Fallback reply text"

    async def publish_outbound(msg: OutboundMessage):
        outbound.append(msg)

    dispatcher = KanbanDispatcher(
        store,
        run_card,
        publish_outbound,
        record_history=lambda entry, session_key: history_entries.append((entry, session_key)),
        max_concurrent_workers=1,
        poll_interval=0.05,
    )
    task = asyncio.create_task(dispatcher.run())
    try:
        for _ in range(80):
            c1 = store.get_card(card1.id)
            c2 = store.get_card(card2.id)
            if c1 and c2 and c1.status == "done" and c2.status == "done":
                break
            await asyncio.sleep(0.05)
    finally:
        dispatcher.stop()
        await asyncio.wait_for(task, timeout=2.0)

    c1_done = store.get_card(card1.id)
    c2_done = store.get_card(card2.id)
    assert c1_done is not None and c1_done.result_summary == "Saved from tool"
    assert c1_done.artifacts == ["out.txt"]
    assert c2_done is not None and c2_done.result_summary == "Fallback reply text"
    assert len(history_entries) == 2
    assert len(outbound) == 2


@pytest.mark.asyncio
async def test_dispatcher_respects_board_pause(tmp_path: Path):
    store = KanbanStore.for_workspace(tmp_path)
    store.set_paused(True)
    card = store.create_card("Paused work")
    ran: list[str] = []

    async def run_card(c):
        ran.append(c.id)
        return "done"

    dispatcher = KanbanDispatcher(
        store,
        run_card,
        AsyncMock(),
        max_concurrent_workers=1,
        poll_interval=0.05,
    )
    task = asyncio.create_task(dispatcher.run())
    try:
        await asyncio.sleep(0.15)
        assert ran == []
        assert store.get_card(card.id).status == "ready"
        store.set_paused(False)
        dispatcher.wake()
        for _ in range(60):
            if store.get_card(card.id).status == "done":
                break
            await asyncio.sleep(0.05)
        assert ran == [card.id]
    finally:
        dispatcher.stop()
        await asyncio.wait_for(task, timeout=2.0)
