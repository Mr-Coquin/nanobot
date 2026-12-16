"""Agent tool for managing SQLite Kanban board cards."""

from __future__ import annotations

import json
from collections.abc import Callable, Sequence
from typing import Any, cast

from nanobot.agent.tools.base import Tool, ToolResult, tool_parameters
from nanobot.agent.tools.context import current_request_context
from nanobot.agent.tools.schema import (
    ArraySchema,
    BooleanSchema,
    IntegerSchema,
    ObjectSchema,
    StringSchema,
)
from nanobot.kanban.models import KANBAN_STATUSES, KanbanStatus
from nanobot.kanban.store import KanbanStore

_KANBAN_ACTIONS = (
    "create",
    "list",
    "get",
    "update",
    "approve",
    "reject",
    "cancel",
    "request_approval",
)


def _json_text(payload: Any) -> str:
    return json.dumps(payload, ensure_ascii=False, indent=2)


def _clean_str_list(values: Any) -> list[str] | None:
    if values is None:
        return None
    if not isinstance(values, Sequence) or isinstance(values, (str, bytes)):
        raise ValueError("Expected a list of strings")
    return [str(item).strip() for item in values if str(item).strip()]


@tool_parameters(
    ObjectSchema(
        {
            "action": StringSchema(
                "Kanban operation to perform.",
                enum=_KANBAN_ACTIONS,
            ),
            "card_id": StringSchema(
                "Target card ID (for example K-0001). Optional on request_approval inside a kanban session.",
                nullable=True,
            ),
            "parent_id": StringSchema(
                "Optional parent card ID for subtasks.",
                nullable=True,
            ),
            "title": StringSchema(
                "Card title (required for create).",
                max_length=300,
                nullable=True,
            ),
            "description": StringSchema(
                "Detailed task instructions or acceptance criteria.",
                max_length=16_000,
                nullable=True,
            ),
            "priority": IntegerSchema(
                description="Scheduling priority (higher runs first).",
                minimum=-1000,
                maximum=1000,
                nullable=True,
            ),
            "depends_on": ArraySchema(
                StringSchema("Upstream card ID that must finish first."),
                description="Card IDs this card depends on.",
                nullable=True,
            ),
            "resources": ArraySchema(
                StringSchema("Exclusive resource lock tag, e.g. 'browser' or 'n8n'."),
                description="Resource tags that cannot run concurrently with another active card sharing the same tag.",
                nullable=True,
            ),
            "status": StringSchema(
                "Optional status filter for list, or target status for update.",
                enum=KANBAN_STATUSES,
                nullable=True,
            ),
            "summary": StringSchema(
                "Summary or approval request message.",
                max_length=16_000,
                nullable=True,
            ),
            "artifacts": ArraySchema(
                StringSchema("Artifact file path or URL."),
                description="Optional artifact paths or URLs produced by the task.",
                nullable=True,
            ),
            "note": StringSchema(
                "Optional note for approve or reject.",
                max_length=4000,
                nullable=True,
            ),
            "resume": BooleanSchema(
                description="For approve: true moves back to ready for worker completion; false marks done.",
                nullable=True,
            ),
            "limit": IntegerSchema(
                description="Maximum cards to return for list.",
                minimum=1,
                maximum=500,
                nullable=True,
            ),
        },
        required=["action"],
        additional_properties=False,
    ).to_json_schema()
)
class KanbanTool(Tool):
    """Manage persistent Kanban tasks, dependencies, locks, and approvals."""

    def __init__(
        self,
        store: KanbanStore,
        *,
        on_wake: Callable[[], None] | None = None,
    ) -> None:
        self._store = store
        self._on_wake = on_wake

    @property
    def name(self) -> str:
        return "kanban"

    @property
    def description(self) -> str:
        return (
            "Manage persistent Kanban board cards (create, list, get, update, approve, "
            "reject, cancel, request_approval). Cards with satisfied dependencies are "
            "executed asynchronously by full-MCP background workers."
        )

    def _wake(self) -> None:
        if self._on_wake is not None:
            self._on_wake()

    def _resolve_card_id(self, card_id: str | None, *, infer_from_session: bool = False) -> str:
        clean = (card_id or "").strip()
        if clean:
            return clean
        if infer_from_session:
            rc = current_request_context()
            session_key = rc.session_key if rc is not None else None
            if session_key and session_key.startswith("kanban:"):
                inferred = session_key.removeprefix("kanban:").strip()
                if inferred:
                    return inferred
        raise ValueError("card_id is required")

    async def execute(
        self,
        action: str,
        card_id: str | None = None,
        parent_id: str | None = None,
        title: str | None = None,
        description: str | None = None,
        priority: int | None = None,
        depends_on: list[str] | None = None,
        resources: list[str] | None = None,
        status: str | None = None,
        summary: str | None = None,
        artifacts: list[str] | None = None,
        note: str | None = None,
        resume: bool | None = None,
        limit: int | None = None,
        **kwargs: Any,
    ) -> str:
        op = (action or "").strip().lower()
        if op not in _KANBAN_ACTIONS:
            return ToolResult.error(f"Error: unsupported kanban action '{action}'.")

        try:
            if op == "create":
                rc = current_request_context()
                notify_channel = kwargs.get("notify_channel")
                notify_chat_id = kwargs.get("notify_chat_id")
                notify_metadata = kwargs.get("notify_metadata")
                if rc is not None:
                    if notify_channel is None:
                        notify_channel = rc.channel
                    if notify_chat_id is None:
                        notify_chat_id = rc.chat_id
                    if notify_metadata is None:
                        notify_metadata = dict(rc.metadata or {})
                card = self._store.create_card(
                    title=title or "",
                    description=description or "",
                    priority=0 if priority is None else int(priority),
                    depends_on=_clean_str_list(depends_on) or (),
                    resources=_clean_str_list(resources) or (),
                    notify_channel=notify_channel,
                    notify_chat_id=notify_chat_id,
                    notify_metadata=notify_metadata if isinstance(notify_metadata, dict) else None,
                    max_attempts=kwargs.get("max_attempts", 2) if isinstance(kwargs.get("max_attempts"), int) else 2,
                    status=cast(KanbanStatus, status) if status in {"todo", "ready"} else None,
                    parent_id=parent_id,
                )
                if card.status == "ready":
                    self._wake()
                return _json_text({"card": card.to_dict()})

            if op == "list":
                status_filter = cast(KanbanStatus, status) if status else None
                cards = self._store.list_cards(status=status_filter, limit=limit or 100)
                return _json_text({
                    "summary": self._store.board_summary(),
                    "cards": [c.to_dict() for c in cards],
                })

            if op == "get":
                target_id = self._resolve_card_id(card_id)
                card = self._store.get_card(target_id)
                if card is None:
                    return ToolResult.error(f"Error: Kanban card not found: {target_id}")
                return _json_text({"card": card.to_dict()})

            if op == "update":
                target_id = self._resolve_card_id(card_id)
                card = self._store.update_card(
                    target_id,
                    title=title,
                    description=description,
                    priority=priority,
                    parent_id=parent_id,
                    depends_on=_clean_str_list(depends_on),
                    resources=_clean_str_list(resources),
                    status=cast(KanbanStatus, status) if status is not None else None,
                    result_summary=summary,
                    artifacts=_clean_str_list(artifacts),
                )
                self._wake()
                return _json_text({"card": card.to_dict()})

            if op == "request_approval":
                target_id = self._resolve_card_id(card_id, infer_from_session=True)
                card = self._store.mark_waiting_approval(
                    target_id,
                    summary=summary or "",
                    artifacts=_clean_str_list(artifacts) or (),
                )
                return _json_text({"card": card.to_dict()})

            if op == "approve":
                target_id = self._resolve_card_id(card_id)
                should_resume = True if resume is None else bool(resume)
                card = self._store.approve_card(target_id, note=note or "", resume=should_resume)
                self._wake()
                return _json_text({"card": card.to_dict()})

            if op == "reject":
                target_id = self._resolve_card_id(card_id)
                card = self._store.reject_card(target_id, note=note or "")
                return _json_text({"card": card.to_dict()})

            target_id = self._resolve_card_id(card_id)
            card = self._store.cancel_card(target_id)
            return _json_text({"card": card.to_dict()})
        except ValueError as exc:
            return ToolResult.error(f"Error: {exc}")
