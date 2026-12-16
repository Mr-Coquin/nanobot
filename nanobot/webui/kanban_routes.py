"""HTTP API routes for the WebUI Kanban board."""

from __future__ import annotations

import asyncio
import json
import re
from collections.abc import Callable
from typing import TYPE_CHECKING, Any, cast
from urllib.parse import unquote

from aiohttp import web
from loguru import logger
from websockets.http11 import Request as WsRequest
from websockets.http11 import Response

from nanobot.kanban.models import KANBAN_STATUSES, KanbanStatus
from nanobot.kanban.store import KanbanStore
from nanobot.webui.http_utils import (
    combined_list_header as _combined_list_header,
)
from nanobot.webui.http_utils import (
    http_error as _http_error,
)
from nanobot.webui.http_utils import (
    http_json_response as _http_json_response,
)
from nanobot.webui.http_utils import (
    parse_query as _parse_query,
)
from nanobot.webui.http_utils import (
    query_first as _query_first,
)
from nanobot.webui.http_utils import (
    read_bounded_json_body,
)

if TYPE_CHECKING:
    pass

_KANBAN_BODY_BYTES = 64 * 1024
_KANBAN_BOARD_ACTION_PATH = "/api/kanban/board/action"
_KANBAN_CARD_RE = re.compile(r"^/api/kanban/cards/([^/]+)$")
_KANBAN_ACTION_RE = re.compile(r"^/api/kanban/cards/([^/]+)/action$")
_KANBAN_TRANSCRIPT_RE = re.compile(r"^/api/kanban/cards/([^/]+)/transcript$")
_CARD_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_TRANSCRIPT_CONTENT_MAX_CHARS = 8_000


def _empty_summary() -> dict[str, int]:
    return {status: 0 for status in KANBAN_STATUSES}


def _optional_str(data: dict[str, Any], key: str) -> str | None:
    if key not in data or data[key] is None:
        return None
    val = data[key]
    if not isinstance(val, str):
        raise ValueError(f"{key} must be a string")
    return val


def _optional_int(data: dict[str, Any], key: str) -> int | None:
    if key not in data or data[key] is None:
        return None
    val = data[key]
    if isinstance(val, bool) or not isinstance(val, int):
        raise ValueError(f"{key} must be an integer")
    return val


def _optional_str_list(data: dict[str, Any], key: str) -> list[str] | None:
    if key not in data or data[key] is None:
        return None
    val = data[key]
    if not isinstance(val, list) or not all(isinstance(item, str) for item in cast(list[object], val)):
        raise ValueError(f"{key} must be a list of strings")
    return [str(item) for item in cast(list[str], val)]


def _decode_card_id(raw: str) -> str | None:
    card_id = unquote(raw).strip()
    if not card_id or _CARD_ID_RE.fullmatch(card_id) is None:
        return None
    return card_id


def _normalize_transcript_messages(raw_messages: list[Any]) -> list[dict[str, Any]]:
    normalized: list[dict[str, Any]] = []
    for item in raw_messages:
        if not isinstance(item, dict):
            continue
        msg = cast(dict[str, Any], item)
        role = str(msg.get("role") or "unknown")
        raw_content = msg.get("content")
        if isinstance(raw_content, list):
            parts: list[str] = []
            for block in cast(list[Any], raw_content):
                if isinstance(block, dict):
                    b = cast(dict[str, Any], block)
                    if b.get("type") == "text" and isinstance(b.get("text"), str):
                        parts.append(b["text"])
                    else:
                        parts.append(json.dumps(b, ensure_ascii=False))
                else:
                    parts.append(str(block))
            content = "\n".join(parts)
        elif raw_content is None:
            content = ""
        else:
            content = str(raw_content)
        if len(content) > _TRANSCRIPT_CONTENT_MAX_CHARS:
            content = content[:_TRANSCRIPT_CONTENT_MAX_CHARS] + "\n...[truncated]"

        tool_calls_out: list[dict[str, str]] = []
        raw_tcs = msg.get("tool_calls")
        if isinstance(raw_tcs, list):
            for tc in cast(list[Any], raw_tcs):
                if not isinstance(tc, dict):
                    continue
                tc_dict = cast(dict[str, Any], tc)
                fn = tc_dict.get("function")
                if isinstance(fn, dict):
                    fn_dict = cast(dict[str, Any], fn)
                    tc_name = str(fn_dict.get("name") or "")
                    tc_args = fn_dict.get("arguments")
                else:
                    tc_name = str(tc_dict.get("name") or "")
                    tc_args = tc_dict.get("arguments")
                if not isinstance(tc_args, str):
                    tc_args = json.dumps(tc_args, ensure_ascii=False) if tc_args is not None else ""
                if len(tc_args) > 1_000:
                    tc_args = tc_args[:1_000] + "..."
                tool_calls_out.append({"name": tc_name, "arguments": tc_args})

        entry: dict[str, Any] = {
            "role": role,
            "content": content,
        }
        if msg.get("name"):
            entry["name"] = str(msg["name"])
        if tool_calls_out:
            entry["tool_calls"] = tool_calls_out
        if msg.get("timestamp"):
            entry["timestamp"] = str(msg["timestamp"])
        normalized.append(entry)
    return normalized


class WebUIKanbanRoutes:
    """Handle Kanban board reads and mutations for the WebUI gateway."""

    def __init__(
        self,
        *,
        store: KanbanStore | None = None,
        wake: Callable[[], None] | None = None,
        session_manager: Any = None,
        log: Any = logger,
    ) -> None:
        self.store = store
        self.wake = wake
        self.session_manager = session_manager
        self._log = log

    def _notify_wake(self) -> None:
        if self.wake is not None:
            self.wake()

    def _list_payload(
        self,
        *,
        status: str | None = None,
        limit: int = 100,
    ) -> tuple[int, dict[str, Any]]:
        if self.store is None:
            return 200, {
                "enabled": False,
                "paused": False,
                "cards": [],
                "summary": _empty_summary(),
            }
        parsed_status: KanbanStatus | None = None
        if status is not None and status.strip():
            candidate = status.strip()
            if candidate not in KANBAN_STATUSES:
                return 400, {"error": f"Invalid status: {candidate}"}
            parsed_status = cast(KanbanStatus, candidate)
        cards = self.store.list_cards(status=parsed_status, limit=limit)
        return 200, {
            "enabled": True,
            "paused": self.store.is_paused(),
            "cards": [card.to_dict() for card in cards],
            "summary": self.store.board_summary(),
        }

    def _create_payload(self, data: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        if self.store is None:
            return 503, {"error": "Kanban board is disabled"}
        try:
            title = _optional_str(data, "title") or ""
            description = _optional_str(data, "description") or ""
            priority = _optional_int(data, "priority")
            parent_id = _optional_str(data, "parent_id")
            depends_on = _optional_str_list(data, "depends_on")
            resources = _optional_str_list(data, "resources")
            max_attempts = _optional_int(data, "max_attempts")
            status_val = _optional_str(data, "status")
            notify_channel = _optional_str(data, "notify_channel")
            notify_chat_id = _optional_str(data, "notify_chat_id")
            raw_meta = data.get("notify_metadata")
            if raw_meta is not None and not isinstance(raw_meta, dict):
                raise ValueError("notify_metadata must be an object")
            card = self.store.create_card(
                title=title,
                description=description,
                priority=0 if priority is None else priority,
                depends_on=depends_on or (),
                resources=resources or (),
                notify_channel=notify_channel,
                notify_chat_id=notify_chat_id,
                notify_metadata=cast(dict[str, Any] | None, raw_meta),
                max_attempts=2 if max_attempts is None else max_attempts,
                status=cast(KanbanStatus, status_val) if status_val is not None else None,
                parent_id=parent_id,
            )
        except ValueError as exc:
            return 400, {"error": str(exc)}
        if card.status == "ready":
            self._notify_wake()
        return 201, {"card": card.to_dict()}

    def _update_payload(self, card_id: str, data: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        if self.store is None:
            return 503, {"error": "Kanban board is disabled"}
        if self.store.get_card(card_id) is None:
            return 404, {"error": f"Kanban card not found: {card_id}"}
        try:
            status_val = _optional_str(data, "status")
            if status_val is not None and status_val not in KANBAN_STATUSES:
                raise ValueError(f"Invalid Kanban status: {status_val}")
            card = self.store.update_card(
                card_id,
                title=_optional_str(data, "title"),
                description=_optional_str(data, "description"),
                priority=_optional_int(data, "priority"),
                parent_id=_optional_str(data, "parent_id"),
                depends_on=_optional_str_list(data, "depends_on"),
                resources=_optional_str_list(data, "resources"),
                status=cast(KanbanStatus, status_val) if status_val is not None else None,
                approval_note=_optional_str(data, "approval_note"),
                result_summary=_optional_str(data, "result_summary"),
                artifacts=_optional_str_list(data, "artifacts"),
                error=_optional_str(data, "error"),
                max_attempts=_optional_int(data, "max_attempts"),
            )
        except ValueError as exc:
            return 400, {"error": str(exc)}
        self._notify_wake()
        return 200, {"card": card.to_dict()}

    def _action_payload(self, card_id: str, data: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        if self.store is None:
            return 503, {"error": "Kanban board is disabled"}
        target = self.store.get_card(card_id)
        if target is None:
            return 404, {"error": f"Kanban card not found: {card_id}"}
        raw_action = data.get("action")
        if not isinstance(raw_action, str):
            return 400, {"error": "action must be a string"}
        action = raw_action.strip().lower()
        if action not in {"approve", "reject", "cancel", "start", "pause", "retry", "decompose"}:
            return 400, {"error": f"Unsupported kanban action: {raw_action}"}
        note = _optional_str(data, "note") or ""
        raw_resume = data.get("resume")
        if raw_resume is not None and not isinstance(raw_resume, bool):
            return 400, {"error": "resume must be a boolean"}
        resume = True if raw_resume is None else raw_resume

        try:
            if action == "approve":
                card = self.store.approve_card(card_id, note=note, resume=resume)
                self._notify_wake()
            elif action == "reject":
                card = self.store.reject_card(card_id, note=note)
            elif action == "cancel":
                card = self.store.cancel_card(card_id)
            elif action == "start":
                card = self.store.start_card(card_id)
                self._notify_wake()
            elif action == "pause":
                card = self.store.pause_card(card_id)
            elif action == "retry":
                card = self.store.retry_card(card_id)
                self._notify_wake()
            else:
                decomp_title = f"Decompose: {target.title}"[:300]
                decomp_resource = f"decompose:{target.id}"
                active_cards = [
                    *self.store.list_cards(status="ready", limit=100),
                    *self.store.list_cards(status="in_progress", limit=100),
                ]
                for existing in active_cards:
                    if decomp_resource in existing.resources or existing.title == decomp_title:
                        raise ValueError(
                            f"Decomposition already in progress ({existing.id})"
                        )
                decomp_desc = (
                    f"Break down Kanban card {target.id} ({target.title}) into 2-5 concrete, "
                    "ordered subtasks.\n\n"
                    f"Source task description:\n{target.description or '(no description)'}\n\n"
                    "Instructions:\n"
                    f"1. Use `kanban` with `action='create'`, `status='todo'`, and `parent_id='{target.id}'` "
                    f"for EVERY subtask so they appear under {target.id}.\n"
                    "2. Give the first subtask `depends_on=[]` so it can be started immediately; link "
                    "subsequent steps via `depends_on`.\n"
                    "3. Do NOT start or execute the subtasks yourself.\n"
                    "4. Return a concise list of the created subtask IDs and titles."
                )
                card = self.store.create_card(
                    title=decomp_title,
                    description=decomp_desc,
                    priority=target.priority,
                    resources=[decomp_resource],
                    notify_channel=target.notify_channel,
                    notify_chat_id=target.notify_chat_id,
                    notify_metadata=target.notify_metadata,
                    status="ready",
                )
                self._notify_wake()
        except ValueError as exc:
            return 409, {"error": str(exc)}
        return 200, {"card": card.to_dict()}

    def _board_action_payload(self, data: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        if self.store is None:
            return 503, {"error": "Kanban board is disabled"}
        raw_action = data.get("action")
        if not isinstance(raw_action, str):
            return 400, {"error": "action must be a string"}
        action = raw_action.strip().lower()
        if action not in {"pause", "resume"}:
            return 400, {"error": f"Unsupported board action: {raw_action}"}
        paused = action == "pause"
        self.store.set_paused(paused)
        if not paused:
            self._notify_wake()
        return 200, {"paused": paused}

    def _transcript_payload(self, card_id: str) -> tuple[int, dict[str, Any]]:
        if self.store is None:
            return 503, {"error": "Kanban board is disabled"}
        card = self.store.get_card(card_id)
        if card is None:
            return 404, {"error": f"Kanban card not found: {card_id}"}
        raw_messages: list[Any] = []
        if self.session_manager is not None and card.session_key:
            session_data = self.session_manager.read_session_file(card.session_key)
            if isinstance(session_data, dict):
                candidate = session_data.get("messages")
                if isinstance(candidate, list):
                    raw_messages = candidate
        return 200, {
            "card_id": card.id,
            "session_key": card.session_key,
            "messages": _normalize_transcript_messages(raw_messages),
        }

    async def dispatch_read(
        self,
        request: WsRequest,
        path: str,
        authorize: Callable[[WsRequest], bool],
    ) -> Response | None:
        if (transcript_match := _KANBAN_TRANSCRIPT_RE.match(path)) is not None:
            if not authorize(request):
                return _http_error(401, "Unauthorized")
            card_id = _decode_card_id(transcript_match.group(1))
            if card_id is None:
                return _http_json_response({"error": "invalid card id"}, status=400)
            status_code, payload = await asyncio.to_thread(self._transcript_payload, card_id)
            if status_code >= 400:
                return _http_json_response(payload, status=status_code)
            return _http_json_response(
                payload,
                accept_encoding=_combined_list_header(request.headers, "Accept-Encoding"),
            )
        if path != "/api/kanban/cards":
            return None
        if not authorize(request):
            return _http_error(401, "Unauthorized")
        query = _parse_query(request.path)
        status_filter = _query_first(query, "status")
        raw_limit = _query_first(query, "limit")
        limit = 100
        if raw_limit is not None and raw_limit.strip():
            try:
                limit = int(raw_limit)
            except ValueError:
                return _http_error(400, "invalid limit")
            if limit <= 0:
                return _http_error(400, "invalid limit")
        status_code, payload = await asyncio.to_thread(
            self._list_payload,
            status=status_filter,
            limit=limit,
        )
        if status_code >= 400:
            return _http_json_response(payload, status=status_code)
        return _http_json_response(
            payload,
            accept_encoding=_combined_list_header(request.headers, "Accept-Encoding"),
        )

    async def handle_body(
        self,
        request: web.BaseRequest,
        *,
        authorize: Callable[[web.BaseRequest], bool],
    ) -> web.StreamResponse:
        """Handle POST/PATCH JSON mutations arriving via BinaryHTTPBridge."""
        try:
            if not authorize(request):
                raise web.HTTPUnauthorized()
            path = request.path
            if path == "/api/kanban/cards":
                if request.method != "POST":
                    raise web.HTTPMethodNotAllowed(request.method, ["POST"])
                data = await self._read_json_dict(request)
                status_code, payload = await asyncio.to_thread(self._create_payload, data)
            elif path == _KANBAN_BOARD_ACTION_PATH:
                if request.method != "POST":
                    raise web.HTTPMethodNotAllowed(request.method, ["POST"])
                data = await self._read_json_dict(request)
                status_code, payload = await asyncio.to_thread(self._board_action_payload, data)
            elif (action_match := _KANBAN_ACTION_RE.match(path)) is not None:
                if request.method != "POST":
                    raise web.HTTPMethodNotAllowed(request.method, ["POST"])
                card_id = _decode_card_id(action_match.group(1))
                if card_id is None:
                    status_code, payload = 400, {"error": "invalid card id"}
                else:
                    data = await self._read_json_dict(request)
                    status_code, payload = await asyncio.to_thread(
                        self._action_payload, card_id, data,
                    )
            elif (card_match := _KANBAN_CARD_RE.match(path)) is not None:
                if request.method != "PATCH":
                    raise web.HTTPMethodNotAllowed(request.method, ["PATCH"])
                card_id = _decode_card_id(card_match.group(1))
                if card_id is None:
                    status_code, payload = 400, {"error": "invalid card id"}
                else:
                    data = await self._read_json_dict(request)
                    status_code, payload = await asyncio.to_thread(
                        self._update_payload, card_id, data,
                    )
            else:
                status_code, payload = 404, {"error": "API route not found"}
            response = web.json_response(payload, status=status_code)
        except web.HTTPException as exc:
            response = web.json_response({"error": exc.reason}, status=exc.status)
        except (ValueError, json.JSONDecodeError, asyncio.IncompleteReadError) as exc:
            response = web.json_response({"error": str(exc) or "Invalid JSON request"}, status=400)
        except Exception:
            self._log.exception("Kanban HTTP request failed")
            response = web.json_response({"error": "Internal server error"}, status=500)
        response.headers["Cache-Control"] = "no-store"
        response.force_close()
        return response

    @staticmethod
    async def _read_json_dict(request: web.BaseRequest) -> dict[str, Any]:
        raw = await read_bounded_json_body(request, _KANBAN_BODY_BYTES)
        parsed = json.loads(raw)
        if not isinstance(parsed, dict):
            raise ValueError("JSON body must be an object")
        return cast(dict[str, Any], parsed)
