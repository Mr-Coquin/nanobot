"""Body-capable file routes for one chat's workspace scope.

The WebSocket listener routes POST /api/sessions/<key>/files/... here, so the
same authenticated WebUI client that reads the file routes can add a file and
run the optional file actions the gateway configuration enables.
"""

from __future__ import annotations

import asyncio
import json
import re
from collections.abc import AsyncIterator, Callable
from typing import TYPE_CHECKING, Any
from urllib.parse import unquote

from aiohttp import web

from nanobot.channels.websocket.attachment_policy import AttachmentIngressLimits
from nanobot.webui.http_utils import bearer_token, trusted_proxy_peer
from nanobot.webui.session_identity import is_webui_session_key
from nanobot.webui.workspace_files import (
    WorkspaceFilesActionsConfig,
    WorkspaceFilesError,
    create_workspace_folder,
    move_workspace_entry,
    require_files_action,
    store_workspace_upload,
    trash_workspace_entry,
    write_workspace_text,
)

if TYPE_CHECKING:
    from nanobot.channels.websocket.runtime import WebSocketConfig
    from nanobot.webui.gateway_tokens import GatewayTokenStore
    from nanobot.webui.workspaces import WebUIWorkspaceController

UPLOAD_PATH_RE = re.compile(r"^/api/sessions/([^/]+)/files/upload$")
ACTION_PATH_RE = re.compile(r"^/api/sessions/([^/]+)/files/(mkdir|move|delete|content)$")
FILE_NAME_HEADER = "X-File-Name"
_CHUNK_BYTES = 64 * 1024
# A text file is sent as JSON, where escaping can make the body larger than the file.
MAX_JSON_BODY_BYTES = 4 * 1024 * 1024
_ACTION_SWITCHES = {
    "mkdir": "create_folders",
    "move": "rename_move",
    "delete": "delete",
    "content": "edit_text",
}


def _text_field(body: dict[str, Any], key: str) -> str | None:
    value = body.get(key)
    return value if isinstance(value, str) else None


class WorkspaceFilesHTTP:
    """Stream one declared-length body into the workspace without overwriting."""

    def __init__(
        self,
        tokens: GatewayTokenStore,
        config: WebSocketConfig,
        workspaces: WebUIWorkspaceController,
        limits: AttachmentIngressLimits,
        files_actions: Callable[[], WorkspaceFilesActionsConfig],
    ) -> None:
        self.tokens = tokens
        self.config = config
        self.workspaces = workspaces
        self.limits = limits
        self.files_actions = files_actions

    def matches(self, request: web.BaseRequest) -> bool:
        return request.method == "POST" and (
            UPLOAD_PATH_RE.match(request.path) is not None
            or ACTION_PATH_RE.match(request.path) is not None
        )

    async def handle(self, request: web.BaseRequest) -> web.StreamResponse:
        response = await self._handle(request)
        response.headers["Cache-Control"] = "no-store"
        # A POST connection cannot switch to the GET/WebSocket parser afterwards.
        response.force_close()
        return response

    async def _handle(self, request: web.BaseRequest) -> web.StreamResponse:
        match = UPLOAD_PATH_RE.match(request.path)
        if match is not None:
            return await self._upload(request, match.group(1))
        match = ACTION_PATH_RE.match(request.path)
        if match is None:
            return web.json_response({"error": "not found"}, status=404)
        return await self._action(request, match.group(1), match.group(2))

    def _authorized(self, request: web.BaseRequest) -> bool:
        return bool(
            self.tokens.valid_api_token(bearer_token(request.headers))
            or trusted_proxy_peer(request.remote, request.headers, self.config)
        )

    async def _upload(self, request: web.BaseRequest, session_key: str) -> web.StreamResponse:
        if not self._authorized(request):
            return web.json_response({"error": "unauthorized"}, status=401)
        # aiohttp has already percent-decoded request.path, exactly once.
        if not is_webui_session_key(session_key):
            return web.json_response({"error": "session not found"}, status=404)
        if request.headers.get("Content-Encoding") or request.headers.get("Transfer-Encoding"):
            return web.json_response({"error": "unsupported framing"}, status=400)
        if request.headers.get("Expect", "").lower() not in {"", "100-continue"}:
            return web.json_response({"error": "unsupported expectation"}, status=417)
        size = request.content_length
        if size is None or size <= 0:
            return web.json_response({"error": "a content length is required"}, status=400)
        overwrite = request.query.get("overwrite") == "1"

        async def body() -> AsyncIterator[bytes]:
            # aiohttp answers Expect: 100-continue itself when the body is read.
            async for chunk in request.content.iter_chunked(_CHUNK_BYTES):
                yield chunk

        try:
            actions = await asyncio.to_thread(self.files_actions)
            if overwrite:
                require_files_action(actions, "overwrite_uploads")
            scope = await asyncio.to_thread(self.workspaces.scope_for_session_key, session_key)
            stored = await store_workspace_upload(
                body(),
                scope=scope,
                directory=request.query.get("path", ""),
                name=unquote(request.headers.get(FILE_NAME_HEADER, "")),
                size=size,
                max_bytes=self.limits.max_file_bytes,
                overwrite=overwrite,
            )
        except WorkspaceFilesError as exc:
            return web.json_response({"error": exc.message}, status=exc.status)
        except TimeoutError:
            return web.json_response({"error": "upload timed out"}, status=400)
        except OSError:
            return web.json_response({"error": "upload failed"}, status=500)
        return web.json_response(stored, status=201)

    async def _action(
        self, request: web.BaseRequest, session_key: str, action: str,
    ) -> web.StreamResponse:
        if not self._authorized(request):
            return web.json_response({"error": "unauthorized"}, status=401)
        if not is_webui_session_key(session_key):
            return web.json_response({"error": "session not found"}, status=404)
        if request.headers.get("Content-Encoding") or request.headers.get("Transfer-Encoding"):
            return web.json_response({"error": "unsupported framing"}, status=400)
        try:
            actions = await asyncio.to_thread(self.files_actions)
            require_files_action(actions, _ACTION_SWITCHES[action])
        except WorkspaceFilesError as exc:
            return web.json_response({"error": exc.message}, status=exc.status)
        raw = await request.content.read(MAX_JSON_BODY_BYTES + 1)
        if len(raw) > MAX_JSON_BODY_BYTES:
            return web.json_response({"error": "request body is too large"}, status=413)
        try:
            body = json.loads(raw)
        except (UnicodeDecodeError, ValueError):
            return web.json_response({"error": "invalid JSON body"}, status=400)
        if not isinstance(body, dict):
            return web.json_response({"error": "invalid JSON body"}, status=400)
        try:
            scope = await asyncio.to_thread(self.workspaces.scope_for_session_key, session_key)
            if action == "mkdir":
                result = await asyncio.to_thread(
                    create_workspace_folder, _text_field(body, "path"), _text_field(body, "name"), scope=scope,
                )
            elif action == "move":
                result = await asyncio.to_thread(
                    move_workspace_entry, _text_field(body, "path"), _text_field(body, "target"), scope=scope,
                )
            elif action == "delete":
                result = await asyncio.to_thread(trash_workspace_entry, _text_field(body, "path"), scope=scope)
            else:
                result = await asyncio.to_thread(
                    write_workspace_text,
                    _text_field(body, "path"),
                    body.get("content"),
                    body.get("version"),
                    scope=scope,
                )
        except WorkspaceFilesError as exc:
            return web.json_response({"error": exc.message}, status=exc.status)
        except OSError:
            return web.json_response({"error": "the action failed"}, status=500)
        return web.json_response(result)
