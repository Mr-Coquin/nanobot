import asyncio
import json
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest
import websockets

from nanobot.channels.websocket.runtime import WebSocketChannel, WebSocketConfig
from nanobot.webui.browser_view import BROWSER_VIEW_PATH
from nanobot.webui.gateway_services import build_gateway_services

from .ws_test_client import http_get as _http_get

_SECRET = "route-secret"


@pytest.fixture
def bus() -> MagicMock:
    b = MagicMock()
    b.publish_inbound = AsyncMock()
    return b


def _channel(bus: MagicMock, tmp_path: Path) -> WebSocketChannel:
    cfg = WebSocketConfig.model_validate({
        "enabled": True, "allowFrom": ["*"], "host": "127.0.0.1", "port": 0,
        "path": "/ws", "tokenIssueSecret": _SECRET, "websocketRequiresToken": True,
    })
    gateway = build_gateway_services(
        config=cfg, bus=bus, session_manager=None, static_dist_path=None,
        workspace_path=tmp_path, default_restrict_to_workspace=False,
        runtime_model_name=None, runtime_surface="browser",
        runtime_capabilities_overrides=None,
    )
    return WebSocketChannel(cfg.model_dump(), bus, gateway=gateway)


@pytest.fixture
async def start_listener():
    listeners = []

    async def start(channel: WebSocketChannel):
        assert channel.config.port == 0
        task = asyncio.create_task(channel.start())
        listeners.append((channel, task))
        async with asyncio.timeout(5):
            while True:
                if task.done():
                    await task
                    raise AssertionError("listener stopped before becoming ready")
                server = channel._server
                if server is not None and server.sockets and server.is_serving():
                    return server.sockets[0].getsockname()[1]
                await asyncio.sleep(0.01)

    try:
        yield start
    finally:
        for channel, task in reversed(listeners):
            try:
                await asyncio.wait_for(channel.stop(), timeout=5)
                await asyncio.wait_for(asyncio.shield(task), timeout=5)
            finally:
                if not task.done():
                    task.cancel()
                await asyncio.gather(task, return_exceptions=True)


@asynccontextmanager
async def _vnc_display() -> AsyncIterator[int]:
    async def handler(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        writer.write(b"RFB 003.008\n")
        await writer.drain()
        try:
            while data := await reader.read(4096):
                writer.write(data)
                await writer.drain()
        finally:
            writer.close()

    server = await asyncio.start_server(handler, "127.0.0.1", 0)
    try:
        yield server.sockets[0].getsockname()[1]
    finally:
        server.close()
        await server.wait_closed()


async def _bootstrap(port: int) -> dict[str, Any]:
    resp = await _http_get(
        f"http://127.0.0.1:{port}/webui/bootstrap",
        headers={"X-Nanobot-Auth": _SECRET},
    )
    assert resp.status_code == 200
    return resp.json()


async def _ticket_response(port: int, token: str) -> dict[str, Any]:
    async with websockets.connect(f"ws://127.0.0.1:{port}/ws?token={token}") as chat:
        assert json.loads(await chat.recv())["event"] == "ready"
        await chat.send(json.dumps({
            "type": "webui_request", "request_id": "ticket-1",
            "action": "browser_view.ticket", "payload": {},
        }))
        async with asyncio.timeout(5):
            while True:
                event = json.loads(await chat.recv())
                if event.get("event") == "webui_response" and event.get("request_id") == "ticket-1":
                    return event


async def _wait_no_webui_connections(channel: WebSocketChannel) -> None:
    async with asyncio.timeout(2):
        while channel._webui_connections:
            await asyncio.sleep(0.01)


async def test_view_handshake_auth_and_binary_proxy(
    bus: MagicMock, tmp_path: Path, start_listener, monkeypatch: pytest.MonkeyPatch,
) -> None:
    channel = _channel(bus, tmp_path)
    port = await start_listener(channel)
    view_uri = f"ws://127.0.0.1:{port}{BROWSER_VIEW_PATH}"

    # Missing and wrong tokens are rejected before the display is probed.
    for query in ("", "?token=wrong"):
        with pytest.raises(websockets.exceptions.InvalidStatus) as exc:
            async with websockets.connect(f"{view_uri}{query}"):
                pass
        assert exc.value.response.status_code == 401

    async with _vnc_display() as vnc_port:
        monkeypatch.setattr(channel.gateway.browser_view, "_port", vnc_port)
        body = await _bootstrap(port)

        # The one-time bootstrap token authorizes the view path directly.
        async with websockets.connect(
            f"{view_uri}?token={body['token']}", subprotocols=["binary"],
        ) as view:
            assert view.subprotocol == "binary"
            assert await asyncio.wait_for(view.recv(), 2) == b"RFB 003.008\n"
        # View connections stay out of the WebUI JSON broadcast audience.
        await _wait_no_webui_connections(channel)
        with pytest.raises(websockets.exceptions.InvalidStatus) as reuse:
            async with websockets.connect(f"{view_uri}?token={body['token']}"):
                pass
        assert reuse.value.response.status_code == 401

        # A dedicated ticket comes from the authenticated chat socket.
        chat_body = await _bootstrap(port)
        response = await _ticket_response(port, chat_body["token"])
        assert response["ok"] is True
        ticket = response["result"]
        assert ticket["ws_path"] == BROWSER_VIEW_PATH
        assert ticket["ws_url"].endswith(BROWSER_VIEW_PATH)
        assert ticket["token"].startswith("nbwt_")

        async with websockets.connect(
            f"{view_uri}?token={ticket['token']}", subprotocols=["binary"],
        ) as view:
            assert await asyncio.wait_for(view.recv(), 2) == b"RFB 003.008\n"
            await view.send(b"\x05\x00\x00\x01")
            assert await asyncio.wait_for(view.recv(), 2) == b"\x05\x00\x00\x01"
        await _wait_no_webui_connections(channel)

        # Chat clients that offer no subprotocol keep negotiating none.
        plain_body = await _bootstrap(port)
        async with websockets.connect(
            f"ws://127.0.0.1:{port}/ws?token={plain_body['token']}",
        ) as chat:
            assert chat.subprotocol is None
            assert json.loads(await chat.recv())["event"] == "ready"


async def test_view_path_404_when_display_unavailable(
    bus: MagicMock, tmp_path: Path, start_listener,
) -> None:
    channel = _channel(bus, tmp_path)
    port = await start_listener(channel)
    body = await _bootstrap(port)
    with pytest.raises(websockets.exceptions.InvalidStatus) as exc:
        async with websockets.connect(
            f"ws://127.0.0.1:{port}{BROWSER_VIEW_PATH}?token={body['token']}",
        ):
            pass
    assert exc.value.response.status_code == 404


async def test_ticket_mutation_and_status_route_boundaries(
    bus: MagicMock, tmp_path: Path, start_listener, monkeypatch: pytest.MonkeyPatch,
) -> None:
    channel = _channel(bus, tmp_path)
    port = await start_listener(channel)

    # The ticket mutation is WebSocket-only; plain HTTP gets 405.
    async with httpx.AsyncClient(timeout=5.0, trust_env=False, verify=False) as client:
        posted = await client.get(f"http://127.0.0.1:{port}/api/webui/browser-view/ticket")
    assert posted.status_code == 405

    # Status requires an API token and reports the live probe.
    assert (await _http_get(f"http://127.0.0.1:{port}/api/webui/browser-view")).status_code == 401
    body = await _bootstrap(port)
    status = await _http_get(
        f"http://127.0.0.1:{port}/api/webui/browser-view",
        headers={"Authorization": f"Bearer {body['api_token']}"},
    )
    assert status.status_code == 200
    assert status.json() == {"available": False}
    assert status.headers["Cache-Control"] == "no-store"

    async with _vnc_display() as vnc_port:
        monkeypatch.setattr(channel.gateway.browser_view, "_port", vnc_port)
        channel.gateway.browser_view._probe_at = 0.0
        live = await _http_get(
            f"http://127.0.0.1:{port}/api/webui/browser-view",
            headers={"Authorization": f"Bearer {body['api_token']}"},
        )
        assert live.json() == {"available": True}

    # Without a display the ticket mutation fails instead of issuing a token.
    channel.gateway.browser_view._probe_at = 0.0
    chat_body = await _bootstrap(port)
    response = await _ticket_response(port, chat_body["token"])
    assert response["ok"] is False
    assert response["error"]["status"] == 404
