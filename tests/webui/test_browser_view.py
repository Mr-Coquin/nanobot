import asyncio
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager

from nanobot.webui.browser_view import BrowserViewService

_VncHandler = Callable[[asyncio.StreamReader, asyncio.StreamWriter], Awaitable[None]]


class FakeViewer:
    """The WebSocket surface BrowserViewService.proxy uses: frames, send, close."""

    def __init__(self) -> None:
        self.incoming: asyncio.Queue[bytes | str | None] = asyncio.Queue()
        self.sent: list[bytes] = []
        self.closed: tuple[int, str] | None = None

    def __aiter__(self) -> AsyncIterator[bytes | str]:
        return self

    async def __anext__(self) -> bytes | str:
        frame = await self.incoming.get()
        if frame is None:
            raise StopAsyncIteration
        return frame

    async def send(self, data: bytes) -> None:
        self.sent.append(data)

    async def close(self, code: int = 1000, reason: str = "") -> None:
        if self.closed is None:
            self.closed = (code, reason)
            self.incoming.put_nowait(None)


@asynccontextmanager
async def _vnc_server(handler: _VncHandler) -> AsyncIterator[int]:
    server = await asyncio.start_server(handler, "127.0.0.1", 0)
    try:
        yield server.sockets[0].getsockname()[1]
    finally:
        server.close()
        await server.wait_closed()


async def _until(predicate: Callable[[], bool]) -> None:
    async with asyncio.timeout(2):
        while not predicate():
            await asyncio.sleep(0.01)


async def _closed_port() -> int:
    server = await asyncio.start_server(lambda r, w: None, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    server.close()
    await server.wait_closed()
    return port


async def test_available_probes_display_and_caches_briefly() -> None:
    port = await _closed_port()
    service = BrowserViewService(port=port)
    assert await service.available() is False

    async def handler(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        writer.close()

    server = await asyncio.start_server(handler, "127.0.0.1", 0)
    live_port = server.sockets[0].getsockname()[1]
    try:
        service = BrowserViewService(port=live_port)
        assert await service.available() is True
        server.close()
        await server.wait_closed()
        # Within the TTL the cached answer stands even though the display is gone.
        assert await service.available() is True
        service._probe_at = 0.0
        assert await service.available() is False
    finally:
        server.close()
        await server.wait_closed()


async def test_proxy_pumps_binary_frames_in_both_directions() -> None:
    async def handler(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        writer.write(b"RFB 003.008\n")
        await writer.drain()
        try:
            while data := await reader.read(4096):
                writer.write(data)
                await writer.drain()
        finally:
            writer.close()

    async with _vnc_server(handler) as port:
        service = BrowserViewService(port=port)
        viewer = FakeViewer()
        task = asyncio.create_task(service.proxy(viewer))
        try:
            viewer.incoming.put_nowait("text frames are not RFB input")
            viewer.incoming.put_nowait(b"\x01\x02\x03")
            await _until(
                lambda: b"RFB 003.008\n" in viewer.sent and b"\x01\x02\x03" in viewer.sent
            )
            assert service._viewers == 1
            # WebSocket EOF closes the TCP side, which closes the viewer.
            viewer.incoming.put_nowait(None)
            await asyncio.wait_for(task, 2)
            assert viewer.closed is not None
            assert service._viewers == 0
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)


async def test_proxy_closes_viewer_when_display_disconnects() -> None:
    async def handler(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        writer.write(b"RFB 003.008\n")
        await writer.drain()
        writer.close()

    async with _vnc_server(handler) as port:
        service = BrowserViewService(port=port)
        viewer = FakeViewer()
        await asyncio.wait_for(service.proxy(viewer), 2)
        assert b"RFB 003.008\n" in viewer.sent
        assert viewer.closed is not None
        assert service._viewers == 0


async def test_proxy_rejects_viewers_over_the_cap() -> None:
    async def handler(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            await reader.read()
        finally:
            writer.close()

    async with _vnc_server(handler) as port:
        service = BrowserViewService(port=port, max_viewers=1)
        first = FakeViewer()
        task = asyncio.create_task(service.proxy(first))
        try:
            await _until(lambda: service._viewers == 1)
            second = FakeViewer()
            await service.proxy(second)
            assert second.closed == (4001, "too many browser viewers")
            first.incoming.put_nowait(None)
            await asyncio.wait_for(task, 2)
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)


async def test_proxy_closes_viewer_when_display_is_unavailable() -> None:
    service = BrowserViewService(port=await _closed_port())
    viewer = FakeViewer()
    await service.proxy(viewer)
    assert viewer.closed == (4004, "browser view unavailable")
    assert viewer.sent == []
