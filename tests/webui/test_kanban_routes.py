from __future__ import annotations

import json
from pathlib import Path

import pytest
from aiohttp.test_utils import make_mocked_request
from websockets.datastructures import Headers
from websockets.http11 import Request as WsRequest

from nanobot.bus.queue import MessageBus
from nanobot.channels.websocket.runtime import WebSocketConfig
from nanobot.kanban.store import KanbanStore
from nanobot.webui.gateway_services import build_gateway_services


def _build_services(tmp_path: Path, store: KanbanStore | None, wake=None, session_manager=None):
    return build_gateway_services(
        config=WebSocketConfig(),
        bus=MessageBus(),
        session_manager=session_manager,
        static_dist_path=None,
        workspace_path=tmp_path,
        default_restrict_to_workspace=True,
        runtime_model_name=None,
        runtime_surface="browser",
        runtime_capabilities_overrides=None,
        kanban_store=store,
        kanban_wake=wake,
    )


class _DummyConn:
    remote_address = ("127.0.0.1", 12345)


class _StreamPayload:
    def __init__(self, body: bytes) -> None:
        self._body = body
        self._offset = 0

    async def readexactly(self, n: int) -> bytes:
        chunk = self._body[self._offset : self._offset + n]
        self._offset += len(chunk)
        return chunk


def _make_json_aiohttp_request(method: str, path: str, payload: dict | None, token: str | None = None):
    raw = json.dumps(payload).encode("utf-8") if payload is not None else b""
    headers = {"Content-Type": "application/json", "Content-Length": str(len(raw))}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    return make_mocked_request(
        method,
        path,
        headers=headers,
        payload=_StreamPayload(raw),
    )


@pytest.mark.asyncio
async def test_kanban_http_routes_auth_and_disabled(tmp_path: Path):
    services = _build_services(tmp_path, store=None)
    token = services.tokens.issue_api_token(60)

    # Unauthenticated GET is rejected.
    unauth_resp = await services.http.dispatch(_DummyConn(), WsRequest("/api/kanban/cards", Headers({})))
    assert unauth_resp is not None and unauth_resp.status_code == 401

    # Authenticated GET returns disabled payload cleanly.
    ok_resp = await services.http.dispatch(
        _DummyConn(),
        WsRequest("/api/kanban/cards", Headers({"Authorization": f"Bearer {token}"})),
    )
    assert ok_resp is not None and ok_resp.status_code == 200
    body = json.loads(ok_resp.body)
    assert body["enabled"] is False
    assert body["cards"] == []

    # Unauthenticated POST returns 401.
    unauth_post = await services.handle_body_request(
        _make_json_aiohttp_request("POST", "/api/kanban/cards", {"title": "Test"}),
    )
    assert unauth_post.status == 401

    # Authenticated POST when disabled returns 503.
    disabled_post = await services.handle_body_request(
        _make_json_aiohttp_request("POST", "/api/kanban/cards", {"title": "Test"}, token=token),
    )
    assert disabled_post.status == 503


@pytest.mark.asyncio
async def test_kanban_http_routes_crud_and_actions(tmp_path: Path):
    store = KanbanStore.for_workspace(tmp_path)
    woke = 0

    def wake() -> None:
        nonlocal woke
        woke += 1

    services = _build_services(tmp_path, store=store, wake=wake)
    token = services.tokens.issue_api_token(60)

    # Create card via POST /api/kanban/cards.
    create_resp = await services.handle_body_request(
        _make_json_aiohttp_request(
            "POST",
            "/api/kanban/cards",
            {"title": "Deploy staging", "description": "Run smoke checks", "priority": 5, "resources": ["browser"]},
            token=token,
        ),
    )
    assert create_resp.status == 201
    created = json.loads(create_resp.text)["card"]
    assert created["id"] == "K-0001"
    assert created["status"] == "ready"
    assert created["resources"] == ["browser"]
    assert woke == 1

    # List via GET /api/kanban/cards.
    list_resp = await services.http.dispatch(
        _DummyConn(),
        WsRequest("/api/kanban/cards?status=ready", Headers({"Authorization": f"Bearer {token}"})),
    )
    assert list_resp is not None and list_resp.status_code == 200
    listed = json.loads(list_resp.body)
    assert listed["enabled"] is True
    assert len(listed["cards"]) == 1
    assert listed["summary"]["ready"] == 1

    # Update via PATCH /api/kanban/cards/K-0001.
    patch_resp = await services.handle_body_request(
        _make_json_aiohttp_request(
            "PATCH",
            "/api/kanban/cards/K-0001",
            {"title": "Deploy production", "priority": 10},
            token=token,
        ),
    )
    assert patch_resp.status == 200
    assert json.loads(patch_resp.text)["card"]["title"] == "Deploy production"
    assert json.loads(patch_resp.text)["card"]["priority"] == 10

    # Invalid approve before waiting_approval returns 409.
    bad_action = await services.handle_body_request(
        _make_json_aiohttp_request(
            "POST",
            "/api/kanban/cards/K-0001/action",
            {"action": "approve"},
            token=token,
        ),
    )
    assert bad_action.status == 409

    # Move to waiting_approval then approve via /action.
    store.claim_next_ready()
    store.mark_waiting_approval("K-0001", summary="Confirm release")
    approve_resp = await services.handle_body_request(
        _make_json_aiohttp_request(
            "POST",
            "/api/kanban/cards/K-0001/action",
            {"action": "approve", "note": "Approved from WebUI", "resume": True},
            token=token,
        ),
    )
    assert approve_resp.status == 200
    approved = json.loads(approve_resp.text)["card"]
    assert approved["status"] == "ready"
    assert approved["approval_note"] == "Approved from WebUI"

    # Cancel via /action.
    cancel_resp = await services.handle_body_request(
        _make_json_aiohttp_request(
            "POST",
            "/api/kanban/cards/K-0001/action",
            {"action": "cancel"},
            token=token,
        ),
    )
    assert cancel_resp.status == 200
    assert json.loads(cancel_resp.text)["card"]["status"] == "cancelled"

    # Unknown card returns 404.
    missing_resp = await services.handle_body_request(
        _make_json_aiohttp_request(
            "POST",
            "/api/kanban/cards/K-9999/action",
            {"action": "cancel"},
            token=token,
        ),
    )
    assert missing_resp.status == 404

    # Create card in backlog (`todo`), start -> pause -> cancel -> retry -> decompose.
    backlog_resp = await services.handle_body_request(
        _make_json_aiohttp_request(
            "POST",
            "/api/kanban/cards",
            {"title": "Draft backlog task", "description": "Split me", "status": "todo"},
            token=token,
        ),
    )
    assert backlog_resp.status == 201
    draft = json.loads(backlog_resp.text)["card"]
    assert draft["status"] == "todo"

    start_resp = await services.handle_body_request(
        _make_json_aiohttp_request("POST", f"/api/kanban/cards/{draft['id']}/action", {"action": "start"}, token=token),
    )
    assert start_resp.status == 200
    assert json.loads(start_resp.text)["card"]["status"] == "ready"

    pause_resp = await services.handle_body_request(
        _make_json_aiohttp_request("POST", f"/api/kanban/cards/{draft['id']}/action", {"action": "pause"}, token=token),
    )
    assert pause_resp.status == 200
    assert json.loads(pause_resp.text)["card"]["status"] == "todo"

    decompose_resp = await services.handle_body_request(
        _make_json_aiohttp_request("POST", f"/api/kanban/cards/{draft['id']}/action", {"action": "decompose"}, token=token),
    )
    assert decompose_resp.status == 200
    decomp = json.loads(decompose_resp.text)["card"]
    assert decomp["status"] == "ready"
    assert decomp["title"].startswith("Decompose: Draft backlog task")

    cancel_decomp = await services.handle_body_request(
        _make_json_aiohttp_request("POST", f"/api/kanban/cards/{decomp['id']}/action", {"action": "cancel"}, token=token),
    )
    assert cancel_decomp.status == 200
    retry_decomp = await services.handle_body_request(
        _make_json_aiohttp_request("POST", f"/api/kanban/cards/{decomp['id']}/action", {"action": "retry"}, token=token),
    )
    assert retry_decomp.status == 200
    assert json.loads(retry_decomp.text)["card"]["status"] == "ready"

    # Board pause/resume endpoint + GET paused state.
    board_pause = await services.handle_body_request(
        _make_json_aiohttp_request("POST", "/api/kanban/board/action", {"action": "pause"}, token=token),
    )
    assert board_pause.status == 200
    assert json.loads(board_pause.text)["paused"] is True

    list_paused = await services.http.dispatch(
        _DummyConn(),
        WsRequest("/api/kanban/cards", Headers({"Authorization": f"Bearer {token}"})),
    )
    assert list_paused is not None and json.loads(list_paused.body)["paused"] is True

    board_resume = await services.handle_body_request(
        _make_json_aiohttp_request("POST", "/api/kanban/board/action", {"action": "resume"}, token=token),
    )
    assert board_resume.status == 200
    assert json.loads(board_resume.text)["paused"] is False

    # Duplicate decompose on the same card while active returns 409.
    dup_target = store.create_card("Goal to split", status="todo")
    d1 = await services.handle_body_request(
        _make_json_aiohttp_request("POST", f"/api/kanban/cards/{dup_target.id}/action", {"action": "decompose"}, token=token),
    )
    assert d1.status == 200
    d2 = await services.handle_body_request(
        _make_json_aiohttp_request("POST", f"/api/kanban/cards/{dup_target.id}/action", {"action": "decompose"}, token=token),
    )
    assert d2.status == 409

    # Subtask creation preserves parent_id.
    sub_resp = await services.handle_body_request(
        _make_json_aiohttp_request(
            "POST",
            "/api/kanban/cards",
            {"title": "Step 1", "parent_id": dup_target.id, "status": "todo"},
            token=token,
        ),
    )
    assert sub_resp.status == 201
    assert json.loads(sub_resp.text)["card"]["parent_id"] == dup_target.id


@pytest.mark.asyncio
async def test_kanban_transcript_route_reads_session_messages(tmp_path: Path):
    class _FakeSessionManager:
        rename_model_preset = None
        state = None

        def read_session_file(self, key: str):
            if key == "kanban:K-0001":
                return {
                    "messages": [
                        {"role": "user", "content": "Run task"},
                        {
                            "role": "assistant",
                            "content": "Checking files",
                            "tool_calls": [{"function": {"name": "read_file", "arguments": '{"path":"a.md"}'}}],
                        },
                        {"role": "tool", "name": "read_file", "content": "ok"},
                    ]
                }
            return None

    store = KanbanStore.for_workspace(tmp_path)
    card = store.create_card("Inspect transcript")
    services = _build_services(tmp_path, store=store, session_manager=_FakeSessionManager())
    token = services.tokens.issue_api_token(60)

    unauth = await services.http.dispatch(
        _DummyConn(),
        WsRequest(f"/api/kanban/cards/{card.id}/transcript", Headers({})),
    )
    assert unauth is not None and unauth.status_code == 401

    resp = await services.http.dispatch(
        _DummyConn(),
        WsRequest(f"/api/kanban/cards/{card.id}/transcript", Headers({"Authorization": f"Bearer {token}"})),
    )
    assert resp is not None and resp.status_code == 200
    payload = json.loads(resp.body)
    assert payload["card_id"] == card.id
    assert payload["session_key"] == "kanban:K-0001"
    assert len(payload["messages"]) == 3
    assert payload["messages"][1]["tool_calls"][0]["name"] == "read_file"
