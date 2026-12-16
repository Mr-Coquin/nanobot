"""Thread-safe SQLite WAL Kanban store with zero runtime coupling."""

from __future__ import annotations

import json
import sqlite3
import threading
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, cast

from nanobot.kanban.models import KANBAN_STATUSES, KanbanCard, KanbanStatus

_DEFAULT_MAX_ATTEMPTS = 2
_BUSY_TIMEOUT_MS = 5000


def _utc_now() -> str:
    return datetime.now(UTC).isoformat()


def _encode_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _decode_str_list(raw: str | None) -> list[str]:
    if not raw:
        return []
    data = json.loads(raw)
    if not isinstance(data, list):
        return []
    return [str(item) for item in cast(list[Any], data) if str(item).strip()]


def _decode_dict(raw: str | None) -> dict[str, Any]:
    if not raw:
        return {}
    data = json.loads(raw)
    return dict(cast(dict[str, Any], data)) if isinstance(data, dict) else {}


def _normalize_tags(values: Sequence[str] | None) -> list[str]:
    if not values:
        return []
    seen: dict[str, None] = {}
    for item in values:
        text = str(item or "").strip()
        if text:
            seen.setdefault(text, None)
    return list(seen)


def _sanitize_metadata(metadata: dict[str, Any] | None) -> dict[str, Any]:
    if not metadata:
        return {}
    clean: dict[str, Any] = {}
    for key, value in metadata.items():
        if not isinstance(key, str):
            continue
        try:
            json.dumps(value, ensure_ascii=False)
        except (TypeError, ValueError):
            continue
        clean[key] = value
    return clean


def _row_to_card(row: sqlite3.Row) -> KanbanCard:
    cols = row.keys()
    raw_parent = row["parent_id"] if "parent_id" in cols else None
    parent_id = str(raw_parent).strip() if isinstance(raw_parent, str) and raw_parent.strip() else None
    return KanbanCard(
        id=str(row["id"]),
        title=str(row["title"]),
        description=str(row["description"] or ""),
        status=cast(KanbanStatus, str(row["status"])),
        priority=int(row["priority"]),
        parent_id=parent_id,
        depends_on=_decode_str_list(row["depends_on"]),
        resources=_decode_str_list(row["resources"]),
        notify_channel=row["notify_channel"],
        notify_chat_id=row["notify_chat_id"],
        notify_metadata=_decode_dict(row["notify_metadata"]),
        session_key=str(row["session_key"]),
        result_summary=str(row["result_summary"] or ""),
        artifacts=_decode_str_list(row["artifacts"]),
        error=str(row["error"] or ""),
        attempts=int(row["attempts"]),
        max_attempts=int(row["max_attempts"]),
        approval_note=str(row["approval_note"] or ""),
        created_at=str(row["created_at"]),
        updated_at=str(row["updated_at"]),
    )


class KanbanStore:
    """Persistent SQLite WAL Kanban store."""

    def __init__(self, db_path: Path | str) -> None:
        self.db_path = Path(db_path)
        self._lock = threading.Lock()
        self._init_db()

    @classmethod
    def for_workspace(cls, workspace_path: Path | str) -> KanbanStore:
        """Create a store at ``<workspace>/state/kanban.sqlite3``."""
        return cls(Path(workspace_path) / "state" / "kanban.sqlite3")

    def _connect(self) -> sqlite3.Connection:
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(
            self.db_path,
            timeout=_BUSY_TIMEOUT_MS / 1000.0,
            isolation_level=None,
            check_same_thread=False,
        )
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute(f"PRAGMA busy_timeout={_BUSY_TIMEOUT_MS}")
        conn.execute("PRAGMA foreign_keys=ON")
        return conn

    @contextmanager
    def _write_tx(self) -> Iterator[sqlite3.Connection]:
        with self._lock:
            conn = self._connect()
            try:
                conn.execute("BEGIN IMMEDIATE")
                yield conn
                conn.execute("COMMIT")
            except Exception:
                if conn.in_transaction:
                    conn.execute("ROLLBACK")
                raise
            finally:
                conn.close()

    @contextmanager
    def _read_conn(self) -> Iterator[sqlite3.Connection]:
        with self._lock:
            conn = self._connect()
            try:
                yield conn
            finally:
                conn.close()

    def _init_db(self) -> None:
        with self._write_tx() as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS kanban_meta (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                )
                """
            )
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS cards (
                    id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    description TEXT NOT NULL DEFAULT '',
                    status TEXT NOT NULL,
                    priority INTEGER NOT NULL DEFAULT 0,
                    parent_id TEXT,
                    depends_on TEXT NOT NULL DEFAULT '[]',
                    resources TEXT NOT NULL DEFAULT '[]',
                    notify_channel TEXT,
                    notify_chat_id TEXT,
                    notify_metadata TEXT NOT NULL DEFAULT '{}',
                    session_key TEXT NOT NULL,
                    result_summary TEXT NOT NULL DEFAULT '',
                    artifacts TEXT NOT NULL DEFAULT '[]',
                    error TEXT NOT NULL DEFAULT '',
                    attempts INTEGER NOT NULL DEFAULT 0,
                    max_attempts INTEGER NOT NULL DEFAULT 2,
                    approval_note TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                )
                """
            )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_cards_status_priority "
                "ON cards(status, priority DESC, created_at ASC, id ASC)"
            )
            conn.execute(
                "INSERT OR IGNORE INTO kanban_meta(key, value) VALUES ('next_seq', '1')"
            )
            conn.execute(
                "INSERT OR IGNORE INTO kanban_meta(key, value) VALUES ('paused', '0')"
            )
            cols = {
                str(r["name"])
                for r in conn.execute("PRAGMA table_info(cards)").fetchall()
            }
            if "parent_id" not in cols:
                conn.execute("ALTER TABLE cards ADD COLUMN parent_id TEXT")
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_cards_parent_id ON cards(parent_id)"
            )

    def _next_card_id(self, conn: sqlite3.Connection) -> str:
        row = conn.execute(
            "SELECT value FROM kanban_meta WHERE key = 'next_seq'"
        ).fetchone()
        seq = int(row["value"]) if row is not None else 1
        conn.execute(
            "INSERT OR REPLACE INTO kanban_meta(key, value) VALUES ('next_seq', ?)",
            (str(seq + 1),),
        )
        return f"K-{seq:04d}"

    def _fetch_card(self, conn: sqlite3.Connection, card_id: str) -> KanbanCard:
        row = conn.execute("SELECT * FROM cards WHERE id = ?", (card_id,)).fetchone()
        if row is None:
            raise ValueError(f"Kanban card not found: {card_id}")
        return _row_to_card(row)

    def _validate_dependencies_exist(
        self,
        conn: sqlite3.Connection,
        depends_on: Sequence[str],
        *,
        self_id: str | None = None,
    ) -> list[str]:
        normalized = _normalize_tags(depends_on)
        if not normalized:
            return []
        if self_id and self_id in normalized:
            raise ValueError(f"Card {self_id} cannot depend on itself")
        placeholders = ",".join("?" for _ in normalized)
        rows = conn.execute(
            f"SELECT id FROM cards WHERE id IN ({placeholders})",
            normalized,
        ).fetchall()
        found = {str(r["id"]) for r in rows}
        missing = [dep for dep in normalized if dep not in found]
        if missing:
            raise ValueError(f"Missing dependency card(s): {', '.join(missing)}")
        return normalized

    def _validate_parent_exists(
        self,
        conn: sqlite3.Connection,
        parent_id: str | None,
        *,
        self_id: str | None = None,
    ) -> str | None:
        clean = str(parent_id or "").strip()
        if not clean:
            return None
        if self_id and clean == self_id:
            raise ValueError(f"Card {self_id} cannot be its own parent")
        row = conn.execute("SELECT id FROM cards WHERE id = ?", (clean,)).fetchone()
        if row is None:
            raise ValueError(f"Parent card not found: {clean}")
        return clean

    def _dependencies_all_done(self, conn: sqlite3.Connection, depends_on: Sequence[str]) -> bool:
        if not depends_on:
            return True
        placeholders = ",".join("?" for _ in depends_on)
        rows = conn.execute(
            f"SELECT id, status FROM cards WHERE id IN ({placeholders})",
            list(depends_on),
        ).fetchall()
        statuses = {str(r["id"]): str(r["status"]) for r in rows}
        return all(statuses.get(dep) == "done" for dep in depends_on)

    def is_paused(self) -> bool:
        with self._read_conn() as conn:
            row = conn.execute(
                "SELECT value FROM kanban_meta WHERE key = 'paused'"
            ).fetchone()
            return row is not None and str(row["value"]) == "1"

    def set_paused(self, paused: bool) -> bool:
        val = "1" if paused else "0"
        with self._write_tx() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO kanban_meta(key, value) VALUES ('paused', ?)",
                (val,),
            )
        return paused

    def _promote_ready_in_tx(self, conn: sqlite3.Connection, now: str) -> list[KanbanCard]:
        done_rows = conn.execute("SELECT id FROM cards WHERE status = 'done'").fetchall()
        done_ids = {str(r["id"]) for r in done_rows}
        todo_rows = conn.execute(
            "SELECT * FROM cards WHERE status = 'todo' ORDER BY priority DESC, created_at ASC, id ASC"
        ).fetchall()
        promoted: list[KanbanCard] = []
        for row in todo_rows:
            deps = _decode_str_list(row["depends_on"])
            if deps and all(dep in done_ids for dep in deps):
                conn.execute(
                    "UPDATE cards SET status = 'ready', updated_at = ? WHERE id = ?",
                    (now, row["id"]),
                )
                promoted.append(self._fetch_card(conn, str(row["id"])))
        return promoted

    def create_card(
        self,
        title: str,
        description: str = "",
        priority: int = 0,
        depends_on: Sequence[str] = (),
        resources: Sequence[str] = (),
        notify_channel: str | None = None,
        notify_chat_id: str | None = None,
        notify_metadata: dict[str, Any] | None = None,
        max_attempts: int = _DEFAULT_MAX_ATTEMPTS,
        status: KanbanStatus | None = None,
        parent_id: str | None = None,
    ) -> KanbanCard:
        clean_title = (title or "").strip()
        if not clean_title:
            raise ValueError("Kanban card title must not be empty")
        if max_attempts < 1:
            raise ValueError("max_attempts must be >= 1")
        if status not in (None, "todo", "ready"):
            raise ValueError(f"Initial card status must be 'todo' or 'ready', got '{status}'")
        clean_resources = _normalize_tags(resources)
        clean_metadata = _sanitize_metadata(notify_metadata)
        clean_channel = notify_channel.strip() if isinstance(notify_channel, str) and notify_channel.strip() else None
        clean_chat_id = str(notify_chat_id).strip() if notify_chat_id is not None and str(notify_chat_id).strip() else None
        now = _utc_now()

        with self._write_tx() as conn:
            clean_deps = self._validate_dependencies_exist(conn, depends_on)
            clean_parent = self._validate_parent_exists(conn, parent_id)
            deps_done = self._dependencies_all_done(conn, clean_deps)
            if status == "todo":
                initial_status: KanbanStatus = "todo"
            elif status == "ready":
                if not deps_done:
                    raise ValueError("Cannot create card in 'ready' while dependencies are incomplete")
                initial_status = "ready"
            else:
                initial_status = "ready" if deps_done else "todo"
            card_id = self._next_card_id(conn)
            session_key = f"kanban:{card_id}"
            conn.execute(
                """
                INSERT INTO cards (
                    id, title, description, status, priority, parent_id, depends_on, resources,
                    notify_channel, notify_chat_id, notify_metadata, session_key,
                    result_summary, artifacts, error, attempts, max_attempts,
                    approval_note, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '[]', '', 0, ?, '', ?, ?)
                """,
                (
                    card_id,
                    clean_title,
                    (description or "").strip(),
                    initial_status,
                    int(priority),
                    clean_parent,
                    _encode_json(clean_deps),
                    _encode_json(clean_resources),
                    clean_channel,
                    clean_chat_id,
                    _encode_json(clean_metadata),
                    session_key,
                    int(max_attempts),
                    now,
                    now,
                ),
            )
            return self._fetch_card(conn, card_id)

    def promote_ready_cards(self) -> list[KanbanCard]:
        now = _utc_now()
        with self._write_tx() as conn:
            return self._promote_ready_in_tx(conn, now)

    def claim_next_ready(self) -> KanbanCard | None:
        now = _utc_now()
        with self._write_tx() as conn:
            paused_row = conn.execute(
                "SELECT value FROM kanban_meta WHERE key = 'paused'"
            ).fetchone()
            if paused_row is not None and str(paused_row["value"]) == "1":
                return None

            in_progress_rows = conn.execute(
                "SELECT resources FROM cards WHERE status = 'in_progress'"
            ).fetchall()
            active_resources: set[str] = set()
            for row in in_progress_rows:
                active_resources.update(_decode_str_list(row["resources"]))

            ready_rows = conn.execute(
                """
                SELECT * FROM cards
                WHERE status = 'ready'
                ORDER BY priority DESC, created_at ASC, id ASC
                """
            ).fetchall()
            for row in ready_rows:
                card_resources = set(_decode_str_list(row["resources"]))
                if not card_resources.isdisjoint(active_resources):
                    continue
                card_id = str(row["id"])
                conn.execute(
                    """
                    UPDATE cards
                    SET status = 'in_progress', attempts = attempts + 1, updated_at = ?
                    WHERE id = ?
                    """,
                    (now, card_id),
                )
                return self._fetch_card(conn, card_id)
            return None

    def recover_stale_in_progress(self) -> list[KanbanCard]:
        now = _utc_now()
        with self._write_tx() as conn:
            rows = conn.execute(
                "SELECT * FROM cards WHERE status = 'in_progress' ORDER BY created_at ASC, id ASC"
            ).fetchall()
            recovered: list[KanbanCard] = []
            for row in rows:
                card_id = str(row["id"])
                attempts = int(row["attempts"])
                max_attempts = int(row["max_attempts"])
                if attempts < max_attempts:
                    conn.execute(
                        "UPDATE cards SET status = 'ready', updated_at = ? WHERE id = ?",
                        (now, card_id),
                    )
                else:
                    conn.execute(
                        """
                        UPDATE cards
                        SET status = 'failed', error = ?, updated_at = ?
                        WHERE id = ?
                        """,
                        ("Interrupted on restart after max attempts", now, card_id),
                    )
                recovered.append(self._fetch_card(conn, card_id))
            return recovered

    def complete_card(
        self,
        card_id: str,
        summary: str = "",
        artifacts: Sequence[str] = (),
    ) -> KanbanCard:
        now = _utc_now()
        clean_artifacts = _normalize_tags(artifacts)
        with self._write_tx() as conn:
            self._fetch_card(conn, card_id)
            conn.execute(
                """
                UPDATE cards
                SET status = 'done', result_summary = ?, artifacts = ?, error = '', updated_at = ?
                WHERE id = ?
                """,
                (summary or "", _encode_json(clean_artifacts), now, card_id),
            )
            self._promote_ready_in_tx(conn, now)
            return self._fetch_card(conn, card_id)

    def mark_waiting_approval(
        self,
        card_id: str,
        summary: str = "",
        artifacts: Sequence[str] = (),
    ) -> KanbanCard:
        now = _utc_now()
        clean_artifacts = _normalize_tags(artifacts)
        with self._write_tx() as conn:
            existing = self._fetch_card(conn, card_id)
            next_summary = summary if summary else existing.result_summary
            next_artifacts = clean_artifacts if clean_artifacts else existing.artifacts
            conn.execute(
                """
                UPDATE cards
                SET status = 'waiting_approval', result_summary = ?, artifacts = ?, updated_at = ?
                WHERE id = ?
                """,
                (next_summary, _encode_json(next_artifacts), now, card_id),
            )
            return self._fetch_card(conn, card_id)

    def approve_card(
        self,
        card_id: str,
        note: str = "",
        *,
        resume: bool = True,
    ) -> KanbanCard:
        now = _utc_now()
        clean_note = (note or "").strip()
        with self._write_tx() as conn:
            existing = self._fetch_card(conn, card_id)
            if existing.status != "waiting_approval":
                raise ValueError(
                    f"Cannot approve card {card_id} in status '{existing.status}'"
                )
            next_note = clean_note if clean_note else existing.approval_note
            next_status: KanbanStatus = "ready" if resume else "done"
            conn.execute(
                """
                UPDATE cards
                SET status = ?, approval_note = ?, updated_at = ?
                WHERE id = ?
                """,
                (next_status, next_note, now, card_id),
            )
            if not resume:
                self._promote_ready_in_tx(conn, now)
            return self._fetch_card(conn, card_id)

    def reject_card(self, card_id: str, note: str = "") -> KanbanCard:
        now = _utc_now()
        clean_note = (note or "").strip()
        with self._write_tx() as conn:
            existing = self._fetch_card(conn, card_id)
            if existing.status != "waiting_approval":
                raise ValueError(
                    f"Cannot reject card {card_id} in status '{existing.status}'"
                )
            next_note = clean_note if clean_note else existing.approval_note
            conn.execute(
                """
                UPDATE cards
                SET status = 'cancelled', approval_note = ?, updated_at = ?
                WHERE id = ?
                """,
                (next_note, now, card_id),
            )
            return self._fetch_card(conn, card_id)

    def fail_card(self, card_id: str, error: str) -> KanbanCard:
        now = _utc_now()
        with self._write_tx() as conn:
            self._fetch_card(conn, card_id)
            conn.execute(
                "UPDATE cards SET status = 'failed', error = ?, updated_at = ? WHERE id = ?",
                ((error or "Failed").strip(), now, card_id),
            )
            return self._fetch_card(conn, card_id)

    def cancel_card(self, card_id: str) -> KanbanCard:
        now = _utc_now()
        with self._write_tx() as conn:
            existing = self._fetch_card(conn, card_id)
            if existing.status == "done":
                raise ValueError(f"Cannot cancel completed card {card_id}")
            if existing.status == "cancelled":
                return existing
            conn.execute(
                "UPDATE cards SET status = 'cancelled', updated_at = ? WHERE id = ?",
                (now, card_id),
            )
            return self._fetch_card(conn, card_id)

    def start_card(self, card_id: str) -> KanbanCard:
        now = _utc_now()
        with self._write_tx() as conn:
            existing = self._fetch_card(conn, card_id)
            if existing.status != "todo":
                raise ValueError(
                    f"Cannot start card {card_id} in status '{existing.status}'"
                )
            if not self._dependencies_all_done(conn, existing.depends_on):
                raise ValueError(
                    f"Cannot start card {card_id} while dependencies are incomplete"
                )
            conn.execute(
                "UPDATE cards SET status = 'ready', updated_at = ? WHERE id = ?",
                (now, card_id),
            )
            return self._fetch_card(conn, card_id)

    def pause_card(self, card_id: str) -> KanbanCard:
        now = _utc_now()
        with self._write_tx() as conn:
            existing = self._fetch_card(conn, card_id)
            if existing.status != "ready":
                raise ValueError(
                    f"Cannot move card {card_id} to backlog from status '{existing.status}'"
                )
            conn.execute(
                "UPDATE cards SET status = 'todo', updated_at = ? WHERE id = ?",
                (now, card_id),
            )
            return self._fetch_card(conn, card_id)

    def retry_card(self, card_id: str) -> KanbanCard:
        now = _utc_now()
        with self._write_tx() as conn:
            existing = self._fetch_card(conn, card_id)
            if existing.status not in {"failed", "cancelled", "done"}:
                raise ValueError(
                    f"Cannot retry card {card_id} in status '{existing.status}'"
                )
            next_status: KanbanStatus = (
                "ready" if self._dependencies_all_done(conn, existing.depends_on) else "todo"
            )
            conn.execute(
                """
                UPDATE cards
                SET status = ?, attempts = 0, result_summary = '', artifacts = '[]', error = '', updated_at = ?
                WHERE id = ?
                """,
                (next_status, now, card_id),
            )
            return self._fetch_card(conn, card_id)

    def update_card(
        self,
        card_id: str,
        *,
        title: str | None = None,
        description: str | None = None,
        priority: int | None = None,
        parent_id: str | None = None,
        depends_on: Sequence[str] | None = None,
        resources: Sequence[str] | None = None,
        status: KanbanStatus | None = None,
        approval_note: str | None = None,
        result_summary: str | None = None,
        artifacts: Sequence[str] | None = None,
        error: str | None = None,
        max_attempts: int | None = None,
    ) -> KanbanCard:
        now = _utc_now()
        with self._write_tx() as conn:
            existing = self._fetch_card(conn, card_id)
            next_title = existing.title
            if title is not None:
                next_title = title.strip()
                if not next_title:
                    raise ValueError("Kanban card title must not be empty")
            next_description = existing.description if description is None else description.strip()
            next_priority = existing.priority if priority is None else int(priority)
            next_parent = (
                existing.parent_id
                if parent_id is None
                else self._validate_parent_exists(conn, parent_id, self_id=card_id)
            )
            next_depends_on = (
                existing.depends_on
                if depends_on is None
                else self._validate_dependencies_exist(conn, depends_on, self_id=card_id)
            )
            next_resources = (
                existing.resources if resources is None else _normalize_tags(resources)
            )
            next_status = existing.status
            if status is not None:
                if status not in KANBAN_STATUSES:
                    raise ValueError(f"Invalid Kanban status: {status}")
                next_status = status
            elif depends_on is not None and existing.status in {"todo", "ready"}:
                next_status = (
                    "ready" if self._dependencies_all_done(conn, next_depends_on) else "todo"
                )
            next_approval = existing.approval_note if approval_note is None else approval_note.strip()
            next_summary = existing.result_summary if result_summary is None else result_summary
            next_artifacts = existing.artifacts if artifacts is None else _normalize_tags(artifacts)
            next_error = existing.error if error is None else error
            next_max_attempts = existing.max_attempts
            if max_attempts is not None:
                if max_attempts < 1:
                    raise ValueError("max_attempts must be >= 1")
                next_max_attempts = int(max_attempts)

            conn.execute(
                """
                UPDATE cards
                SET title = ?, description = ?, status = ?, priority = ?, parent_id = ?,
                    depends_on = ?, resources = ?, approval_note = ?,
                    result_summary = ?, artifacts = ?, error = ?, max_attempts = ?, updated_at = ?
                WHERE id = ?
                """,
                (
                    next_title,
                    next_description,
                    next_status,
                    next_priority,
                    next_parent,
                    _encode_json(next_depends_on),
                    _encode_json(next_resources),
                    next_approval,
                    next_summary,
                    _encode_json(next_artifacts),
                    next_error,
                    next_max_attempts,
                    now,
                    card_id,
                ),
            )
            if next_status == "done":
                self._promote_ready_in_tx(conn, now)
            return self._fetch_card(conn, card_id)

    def list_subtasks(self, parent_id: str) -> list[KanbanCard]:
        clean = (parent_id or "").strip()
        if not clean:
            return []
        with self._read_conn() as conn:
            rows = conn.execute(
                """
                SELECT * FROM cards
                WHERE parent_id = ?
                ORDER BY priority DESC, created_at ASC, id ASC
                """,
                (clean,),
            ).fetchall()
            return [_row_to_card(row) for row in rows]

    def get_card(self, card_id: str) -> KanbanCard | None:
        with self._read_conn() as conn:
            row = conn.execute("SELECT * FROM cards WHERE id = ?", (card_id,)).fetchone()
            return _row_to_card(row) if row is not None else None

    def list_cards(
        self,
        status: KanbanStatus | None = None,
        limit: int = 100,
    ) -> list[KanbanCard]:
        safe_limit = max(1, min(int(limit), 1000))
        with self._read_conn() as conn:
            if status is not None:
                if status not in KANBAN_STATUSES:
                    raise ValueError(f"Invalid Kanban status: {status}")
                rows = conn.execute(
                    """
                    SELECT * FROM cards
                    WHERE status = ?
                    ORDER BY priority DESC, created_at ASC, id ASC
                    LIMIT ?
                    """,
                    (status, safe_limit),
                ).fetchall()
            else:
                rows = conn.execute(
                    """
                    SELECT * FROM cards
                    ORDER BY priority DESC, created_at ASC, id ASC
                    LIMIT ?
                    """,
                    (safe_limit,),
                ).fetchall()
            return [_row_to_card(row) for row in rows]

    def board_summary(self) -> dict[str, int]:
        counts: dict[str, int] = {status: 0 for status in KANBAN_STATUSES}
        with self._read_conn() as conn:
            rows = conn.execute(
                "SELECT status, COUNT(*) AS cnt FROM cards GROUP BY status"
            ).fetchall()
            for row in rows:
                key = str(row["status"])
                if key in counts:
                    counts[key] = int(row["cnt"])
        return counts
