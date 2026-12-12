"""Body-capable upload into one chat's workspace scope.

The WebSocket listener routes POST /api/sessions/<key>/files/upload here, so
the same authenticated WebUI client that reads the file routes can add a file.
"""

from __future__ import annotations

import asyncio
import re
from collections.abc import AsyncIterator
from typing import TYPE_CHECKING
from urllib.parse import unquote

from aiohttp import web

from nanobot.channels.websocket.attachment_policy import AttachmentIngressLimits
from nanobot.webui.http_utils import bearer_token, trusted_proxy_peer
from nanobot.webui.session_identity import is_webui_session_key
from nanobot.webui.workspace_files import WorkspaceFilesError, store_workspace_upload

if TYPE_CHECKING:
    from nanobot.channels.websocket.runtime import WebSocketConfig
    from nanobot.webui.gateway_tokens import GatewayTokenStore
    from nanobot.webui.workspaces import WebUIWorkspaceController

UPLOAD_PATH_RE = re.compile(r"^/api/sessions/([^/]+)/files/upload$")
FILE_NAME_HEADER = "X-File-Name"
_CHUNK_BYTES = 64 * 1024


class WorkspaceFilesHTTP:
    """Stream one declared-length body into the workspace without overwriting."""

    def __init__(
        self,
        tokens: GatewayTokenStore,
        config: WebSocketConfig,
        workspaces: WebUIWorkspaceController,
        limits: AttachmentIngressLimits,
    ) -> None:
        self.tokens = tokens
        self.config = config
        self.workspaces = workspaces
        self.limits = limits

    def matches(self, request: web.BaseRequest) -> bool:
        return request.method == "POST" and UPLOAD_PATH_RE.match(request.path) is not None

    async def handle(self, request: web.BaseRequest) -> web.StreamResponse:
        response = await self._handle(request)
        response.headers["Cache-Control"] = "no-store"
        # A POST connection cannot switch to the GET/WebSocket parser afterwards.
        response.force_close()
        return response

    async def _handle(self, request: web.BaseRequest) -> web.StreamResponse:
        match = UPLOAD_PATH_RE.match(request.path)
        if match is None:
            return web.json_response({"error": "not found"}, status=404)
        if not (self.tokens.valid_api_token(bearer_token(request.headers))
                or trusted_proxy_peer(request.remote, request.headers, self.config)):
            return web.json_response({"error": "unauthorized"}, status=401)
        # aiohttp has already percent-decoded request.path, exactly once.
        session_key = match.group(1)
        if not is_webui_session_key(session_key):
            return web.json_response({"error": "session not found"}, status=404)
        if request.headers.get("Content-Encoding") or request.headers.get("Transfer-Encoding"):
            return web.json_response({"error": "unsupported framing"}, status=400)
        if request.headers.get("Expect", "").lower() not in {"", "100-continue"}:
            return web.json_response({"error": "unsupported expectation"}, status=417)
        size = request.content_length
        if size is None or size <= 0:
            return web.json_response({"error": "a content length is required"}, status=400)

        async def body() -> AsyncIterator[bytes]:
            # aiohttp answers Expect: 100-continue itself when the body is read.
            async for chunk in request.content.iter_chunked(_CHUNK_BYTES):
                yield chunk

        try:
            scope = await asyncio.to_thread(self.workspaces.scope_for_session_key, session_key)
            stored = await store_workspace_upload(
                body(),
                scope=scope,
                directory=request.query.get("path", ""),
                name=unquote(request.headers.get(FILE_NAME_HEADER, "")),
                size=size,
                max_bytes=self.limits.max_file_bytes,
            )
        except WorkspaceFilesError as exc:
            return web.json_response({"error": exc.message}, status=exc.status)
        except TimeoutError:
            return web.json_response({"error": "upload timed out"}, status=400)
        except OSError:
            return web.json_response({"error": "upload failed"}, status=500)
        return web.json_response(stored, status=201)
