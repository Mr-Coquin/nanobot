"""Browser live view: proxy the local VNC display over the authenticated WebUI WebSocket.

The Docker ``browser`` group runs x11vnc on loopback only. This service is the
sole VNC client boundary: it probes the display for availability and pumps
binary frames between one authenticated WebSocket viewer and one TCP
connection. There is no RFB parsing; the browser's noVNC client speaks RFB
end to end.
"""

from __future__ import annotations

import asyncio
import time
from contextlib import suppress
from typing import Any

from loguru import logger
from websockets.asyncio.server import ServerConnection
from websockets.exceptions import ConnectionClosed

BROWSER_VIEW_PATH = "/webui/browser-view"

_VNC_HOST = "127.0.0.1"
_VNC_PORT = 5900
_PROBE_TIMEOUT_S = 0.5
_PROBE_TTL_S = 2.0
_CHUNK_BYTES = 65_536
_MAX_VIEWERS = 4
# Application close codes: 4001 too many viewers, 4004 display unavailable.
_TOO_MANY_VIEWERS_CODE = 4001
_UNAVAILABLE_CODE = 4004


class BrowserViewService:
    """Probe the local VNC display and pump binary frames for authenticated viewers."""

    def __init__(
        self,
        *,
        host: str = _VNC_HOST,
        port: int = _VNC_PORT,
        max_viewers: int = _MAX_VIEWERS,
        log: Any = logger,
    ) -> None:
        self._host = host
        self._port = port
        self._max_viewers = max_viewers
        self._log = log
        self._viewers = 0
        self._probe_at = 0.0
        self._probe_available = False

    async def available(self) -> bool:
        """Whether the VNC display accepts connections, cached briefly to bound probing."""
        now = time.monotonic()
        if now - self._probe_at < _PROBE_TTL_S:
            return self._probe_available
        try:
            _, writer = await asyncio.wait_for(
                asyncio.open_connection(self._host, self._port),
                timeout=_PROBE_TIMEOUT_S,
            )
        except (OSError, TimeoutError):
            available = False
        else:
            available = True
            writer.close()
            with suppress(OSError):
                await writer.wait_closed()
        self._probe_at = now
        self._probe_available = available
        return available

    async def proxy(self, connection: ServerConnection) -> None:
        """Bridge one authenticated WebSocket viewer to the VNC display until either closes."""
        if self._viewers >= self._max_viewers:
            await connection.close(code=_TOO_MANY_VIEWERS_CODE, reason="too many browser viewers")
            return
        if not await self.available():
            await connection.close(code=_UNAVAILABLE_CODE, reason="browser view unavailable")
            return
        try:
            reader, writer = await asyncio.open_connection(self._host, self._port)
        except OSError:
            await connection.close(code=_UNAVAILABLE_CODE, reason="browser view unavailable")
            return
        self._viewers += 1
        try:
            await self._pump(connection, reader, writer)
        finally:
            self._viewers -= 1
            writer.close()
            with suppress(OSError, ConnectionClosed):
                await writer.wait_closed()
            with suppress(ConnectionClosed):
                await connection.close()

    async def _pump(
        self,
        connection: ServerConnection,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
    ) -> None:
        async def ws_to_vnc() -> None:
            try:
                async for frame in connection:
                    if isinstance(frame, bytes):
                        writer.write(frame)
                        await writer.drain()
            finally:
                writer.close()

        async def vnc_to_ws() -> None:
            try:
                while chunk := await reader.read(_CHUNK_BYTES):
                    await connection.send(chunk)
            finally:
                with suppress(ConnectionClosed):
                    await connection.close()

        pumps = (asyncio.create_task(ws_to_vnc()), asyncio.create_task(vnc_to_ws()))
        try:
            await asyncio.wait(pumps, return_when=asyncio.FIRST_COMPLETED)
        finally:
            for task in pumps:
                task.cancel()
            await asyncio.gather(*pumps, return_exceptions=True)
