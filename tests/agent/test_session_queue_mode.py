from __future__ import annotations

import asyncio
import sqlite3
from contextlib import asynccontextmanager
from unittest.mock import AsyncMock, MagicMock

import pytest
from pydantic import ValidationError

from agent.session_helpers import make_agent_loop, stop_loop
from nanobot.bus.events import InboundMessage
from nanobot.bus.outbound_events import CommandResultEvent
from nanobot.bus.queue import MessageBus
from nanobot.config.live_settings import SettingsStore
from nanobot.config.schema import AgentDefaults, Config
from nanobot.cron.session_turns import CRON_DEFER_UNTIL_IDLE_META, CRON_TRIGGER_META
from nanobot.providers.base import GenerationSettings, LLMResponse, ToolCallRequest
from nanobot.session.recovery import pending_followups
from nanobot.webui.settings_apply import SettingsApplyState


@asynccontextmanager
async def _open_loop(workspace):
    workspace.mkdir(parents=True, exist_ok=True)
    provider = MagicMock(aclose=AsyncMock())
    provider.get_default_model.return_value = "test-model"
    provider.generation = GenerationSettings(max_tokens=100)
    provider.can_resume_conversation_state.return_value = False
    provider.estimate_prompt_tokens.return_value = (100, "test")
    agent = make_agent_loop(
        bus=MessageBus(), provider=provider, workspace=workspace, model="test-model",
    )
    agent.tools.get_definitions = MagicMock(return_value=[])
    try:
        yield agent
    finally:
        await agent.aclose()


def _pending_input_rows(workspace, session_key: str) -> list[tuple[str, str]]:
    db_path = workspace / "sessions" / "sessions.db"
    if not db_path.exists():
        return []
    with sqlite3.connect(db_path) as conn:
        return conn.execute(
            "SELECT kind, record FROM pending_inputs WHERE session_key=?",
            (session_key,),
        ).fetchall()


def test_agent_defaults_queue_mode_schema() -> None:
    defaults = AgentDefaults()
    assert defaults.queue_mode == "steer"
    assert defaults.model_dump(mode="json", by_alias=True)["queueMode"] == "steer"

    assert AgentDefaults.model_validate({"queueMode": "followup"}).queue_mode == "followup"
    assert AgentDefaults.model_validate({"queue_mode": "followup"}).queue_mode == "followup"
    assert AgentDefaults.model_validate({"queueMode": "steer"}).queue_mode == "steer"

    for bad_value in ("invalid", "", "queue", 123, None):
        with pytest.raises(ValidationError):
            AgentDefaults.model_validate({"queueMode": bad_value})
        with pytest.raises(ValidationError):
            AgentDefaults.model_validate({"queue_mode": bad_value})


async def test_settings_store_live_reload_queue_mode() -> None:
    store = SettingsStore.from_defaults(AgentDefaults())
    assert store.current.queue_mode == "steer"

    saved = Config()
    saved.agents.defaults.queue_mode = "followup"
    applied = store.apply_config(saved, frozenset({"agents.defaults.queue_mode"}))
    assert applied == frozenset({"agents.defaults.queue_mode"})
    assert store.current.queue_mode == "followup"

    # SettingsApplyState also propagates disk config edits to SettingsStore.
    state = SettingsApplyState(Config(), store.apply_config)
    store.update(queue_mode="steer")
    await state.file_changed(lambda: saved, AsyncMock(return_value={"ok": True}))
    assert store.current.queue_mode == "followup"


async def test_steer_mode_injects_mid_turn_user_message(tmp_path) -> None:
    async with _open_loop(tmp_path / "steer") as loop:
        assert loop.settings_store.current.queue_mode == "steer"
        first_call = asyncio.Event()
        release = asyncio.Event()
        calls: list[str] = []

        async def chat(**kwargs):
            calls.append(str(kwargs["messages"]))
            if len(calls) == 1:
                first_call.set()
                await release.wait()
                return LLMResponse(content=None, tool_calls=[
                    ToolCallRequest(id="t1", name="list_dir", arguments={"path": "."}),
                ])
            return LLMResponse(content="steered reply")

        loop.provider.chat_stream_with_retry = AsyncMock(side_effect=chat)
        loop.runner.run = AsyncMock(wraps=loop.runner.run)
        loop._process_message = AsyncMock(wraps=loop._process_message)
        worker = asyncio.create_task(loop.run())
        try:
            await loop.bus.publish_inbound(InboundMessage(
                channel="telegram", sender_id="u", chat_id="chat", content="first task",
            ))
            await asyncio.wait_for(first_call.wait(), timeout=10)
            await loop.bus.publish_inbound(InboundMessage(
                channel="telegram", sender_id="u", chat_id="chat", content="second task",
            ))
            async with asyncio.timeout(10):
                while loop._pending_queues["telegram:chat"].empty():
                    await asyncio.sleep(0.01)
            assert not loop._pending_queues["telegram:chat"].deferred
            release.set()

            async with asyncio.timeout(10):
                while True:
                    reply = await loop.bus.consume_outbound()
                    if reply.event is None:
                        break
            assert reply.content == "steered reply"
            assert loop._process_message.await_count == 1
            assert loop.runner.run.await_count == 1
            assert "second task" in calls[1]
        finally:
            release.set()
            await stop_loop(loop, worker, timeout=10)


@pytest.mark.parametrize("channel", ["telegram", "websocket"])
async def test_followup_mode_defers_mid_turn_user_message_to_next_turn(tmp_path, channel: str) -> None:
    workspace = tmp_path / f"followup_{channel}"
    async with _open_loop(workspace) as loop:
        loop.settings_store.update(queue_mode="followup")
        key = f"{channel}:chat"
        first_call = asyncio.Event()
        release = asyncio.Event()
        calls: list[str] = []

        async def chat(**kwargs):
            calls.append(str(kwargs["messages"]))
            if len(calls) == 1:
                first_call.set()
                await release.wait()
                return LLMResponse(content=None, tool_calls=[
                    ToolCallRequest(id="t1", name="list_dir", arguments={"path": "."}),
                ])
            if len(calls) == 2:
                return LLMResponse(content="first reply")
            return LLMResponse(content="second reply")

        loop.provider.chat_stream_with_retry = AsyncMock(side_effect=chat)
        loop.runner.run = AsyncMock(wraps=loop.runner.run)
        loop._process_message = AsyncMock(wraps=loop._process_message)
        worker = asyncio.create_task(loop.run())
        try:
            await loop.bus.publish_inbound(InboundMessage(
                channel=channel, sender_id="u", chat_id="chat", content="first task",
            ))
            await asyncio.wait_for(first_call.wait(), timeout=10)

            await loop.bus.publish_inbound(InboundMessage(
                channel=channel, sender_id="u", chat_id="chat", content="second task",
            ))
            async with asyncio.timeout(10):
                while not loop._pending_queues[key].deferred:
                    await asyncio.sleep(0.01)

            inbox = loop._pending_queues[key]
            assert inbox.empty()
            assert [m.content for m in inbox.deferred] == ["second task"]
            session = await loop.sessions.state.read(key)
            assert session is not None
            assert pending_followups(session) == []
            assert _pending_input_rows(workspace, key) == []

            release.set()
            replies: list[str] = []
            async with asyncio.timeout(10):
                while len(replies) < 2:
                    msg = await loop.bus.consume_outbound()
                    if msg.event is None:
                        replies.append(msg.content)
                while key in loop._pending_queues:
                    await asyncio.sleep(0.01)

            assert replies == ["first reply", "second reply"]
            assert loop._process_message.await_count == 2
            assert loop.runner.run.await_count == 2
            assert "second task" not in calls[0]
            assert "second task" not in calls[1]
            assert "second task" in calls[2]
            assert _pending_input_rows(workspace, key) == []
        finally:
            release.set()
            await stop_loop(loop, worker, timeout=10)


async def test_followup_mode_still_injects_system_announcements_mid_turn(tmp_path) -> None:
    async with _open_loop(tmp_path / "system_inject") as loop:
        loop.settings_store.update(queue_mode="followup")
        key = "telegram:chat"
        first_call = asyncio.Event()
        release = asyncio.Event()
        calls: list[str] = []

        async def chat(**kwargs):
            calls.append(str(kwargs["messages"]))
            if len(calls) == 1:
                first_call.set()
                await release.wait()
                return LLMResponse(content=None, tool_calls=[
                    ToolCallRequest(id="t1", name="list_dir", arguments={"path": "."}),
                ])
            if len(calls) == 2:
                return LLMResponse(content="turn 1 with system notice")
            return LLMResponse(content="turn 2 user followup")

        loop.provider.chat_stream_with_retry = AsyncMock(side_effect=chat)
        loop.runner.run = AsyncMock(wraps=loop.runner.run)
        worker = asyncio.create_task(loop.run())
        try:
            await loop.bus.publish_inbound(InboundMessage(
                channel="telegram", sender_id="u", chat_id="chat", content="first task",
            ))
            await asyncio.wait_for(first_call.wait(), timeout=10)

            await loop.bus.publish_inbound(InboundMessage(
                channel="telegram", sender_id="u", chat_id="chat", content="deferred user followup",
            ))
            await loop.bus.publish_inbound(InboundMessage(
                channel="system",
                sender_id="subagent",
                chat_id="telegram:chat",
                session_key_override="telegram:chat",
                content="Subagent finished work.",
            ))
            async with asyncio.timeout(10):
                inbox = loop._pending_queues[key]
                while inbox.empty() or not inbox.deferred:
                    await asyncio.sleep(0.01)

            assert [m.content for m in inbox.deferred] == ["deferred user followup"]
            release.set()

            replies: list[str] = []
            async with asyncio.timeout(10):
                while len(replies) < 2:
                    msg = await loop.bus.consume_outbound()
                    if msg.event is None:
                        replies.append(msg.content)
                while key in loop._pending_queues:
                    await asyncio.sleep(0.01)

            assert replies == ["turn 1 with system notice", "turn 2 user followup"]
            assert loop.runner.run.await_count == 2
            assert "Subagent finished work." in calls[1]
            assert "deferred user followup" not in calls[1]
            assert "deferred user followup" in calls[2]
        finally:
            release.set()
            await stop_loop(loop, worker, timeout=10)


async def test_followup_mode_stop_cancels_deferred_and_status_stays_inline(tmp_path) -> None:
    workspace = tmp_path / "stop_and_status"
    async with _open_loop(workspace) as loop:
        loop.settings_store.update(queue_mode="followup")
        key = "telegram:chat"
        started = asyncio.Event()
        cancelled = asyncio.Event()

        async def chat(**kwargs):
            started.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                cancelled.set()
                raise

        loop.provider.chat_stream_with_retry = AsyncMock(side_effect=chat)
        process_spy = AsyncMock(wraps=loop._process_message)
        loop._process_message = process_spy
        worker = asyncio.create_task(loop.run())
        try:
            await loop.bus.publish_inbound(InboundMessage(
                channel="telegram", sender_id="u", chat_id="chat", content="running task",
            ))
            await asyncio.wait_for(started.wait(), timeout=10)

            await loop.bus.publish_inbound(InboundMessage(
                channel="telegram", sender_id="u", chat_id="chat", content="deferred task",
            ))
            async with asyncio.timeout(10):
                while not loop._pending_queues[key].deferred:
                    await asyncio.sleep(0.01)

            # /status responds inline without waiting behind the busy turn.
            await loop.bus.publish_inbound(InboundMessage(
                channel="telegram", sender_id="u", chat_id="chat", content="/status",
            ))
            async with asyncio.timeout(10):
                while True:
                    status_reply = await loop.bus.consume_outbound()
                    if isinstance(status_reply.event, CommandResultEvent) and status_reply.event.command == "/status":
                        break
            assert len(loop._pending_queues[key].deferred) == 1

            # /stop cancels the active turn and drains deferred user messages.
            await loop.bus.publish_inbound(InboundMessage(
                channel="telegram", sender_id="u", chat_id="chat", content="/stop",
            ))
            async with asyncio.timeout(10):
                while True:
                    stop_reply = await loop.bus.consume_outbound()
                    if isinstance(stop_reply.event, CommandResultEvent) and stop_reply.event.command == "/stop":
                        break
                while key in loop._pending_queues:
                    await asyncio.sleep(0.01)

            assert cancelled.is_set()
            assert process_spy.await_count == 1
            assert _pending_input_rows(workspace, key) == []
        finally:
            await stop_loop(loop, worker, timeout=10)


async def test_followup_mode_preserves_automation_deferral_first(tmp_path) -> None:
    async with _open_loop(tmp_path / "automation_first") as loop:
        loop.settings_store.update(queue_mode="followup")
        key = "websocket:auto"
        started = asyncio.Event()
        release = asyncio.Event()

        async def chat(**kwargs):
            if not started.is_set():
                started.set()
                await release.wait()
                return LLMResponse(content="user done")
            return LLMResponse(content="cron done")

        loop.provider.chat_stream_with_retry = AsyncMock(side_effect=chat)
        worker = asyncio.create_task(loop.run())
        try:
            await loop.bus.publish_inbound(InboundMessage(
                channel="websocket", sender_id="u", chat_id="auto", content="user turn",
            ))
            await asyncio.wait_for(started.wait(), timeout=10)

            cron_msg = InboundMessage(
                channel="websocket",
                sender_id="cron",
                chat_id="auto",
                content="cron job",
                metadata={
                    CRON_TRIGGER_META: {"job_id": "job-1", "run_id": "run-1", "persist_content": "cron job"},
                    CRON_DEFER_UNTIL_IDLE_META: True,
                },
            )
            cron_task = asyncio.create_task(loop.submit_automation_turn(cron_msg))
            async with asyncio.timeout(10):
                while not loop._pending_queues[key].deferred:
                    await asyncio.sleep(0.01)

            assert loop.pending_automations_for_session(key) == {("cron", "job-1")}
            release.set()
            result = await asyncio.wait_for(cron_task, timeout=10)
            assert result is not None and result.content == "cron done"
            assert loop.pending_automations_for_session(key) == set()
        finally:
            release.set()
            await stop_loop(loop, worker, timeout=10)
