"""SQLite WAL Kanban board models."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal

KanbanStatus = Literal[
    "todo",
    "ready",
    "in_progress",
    "waiting_approval",
    "done",
    "failed",
    "cancelled",
]

KANBAN_STATUSES: tuple[KanbanStatus, ...] = (
    "todo",
    "ready",
    "in_progress",
    "waiting_approval",
    "done",
    "failed",
    "cancelled",
)

TERMINAL_KANBAN_STATUSES: frozenset[KanbanStatus] = frozenset({"done", "failed", "cancelled"})


@dataclass(slots=True)
class KanbanCard:
    """One persistent Kanban work item stored in SQLite."""

    id: str
    title: str
    description: str = ""
    status: KanbanStatus = "todo"
    priority: int = 0
    parent_id: str | None = None
    depends_on: list[str] = field(default_factory=list)
    resources: list[str] = field(default_factory=list)
    notify_channel: str | None = None
    notify_chat_id: str | None = None
    notify_metadata: dict[str, Any] = field(default_factory=dict)
    session_key: str = ""
    result_summary: str = ""
    artifacts: list[str] = field(default_factory=list)
    error: str = ""
    attempts: int = 0
    max_attempts: int = 2
    approval_note: str = ""
    created_at: str = ""
    updated_at: str = ""

    def to_dict(self) -> dict[str, Any]:
        """Return a JSON-serializable representation of this card."""
        return {
            "id": self.id,
            "title": self.title,
            "description": self.description,
            "status": self.status,
            "priority": self.priority,
            "parent_id": self.parent_id,
            "depends_on": list(self.depends_on),
            "resources": list(self.resources),
            "notify_channel": self.notify_channel,
            "notify_chat_id": self.notify_chat_id,
            "notify_metadata": dict(self.notify_metadata),
            "session_key": self.session_key,
            "result_summary": self.result_summary,
            "artifacts": list(self.artifacts),
            "error": self.error,
            "attempts": self.attempts,
            "max_attempts": self.max_attempts,
            "approval_note": self.approval_note,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }
