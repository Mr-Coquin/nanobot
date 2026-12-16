from __future__ import annotations

import ast
from pathlib import Path

import pytest

from nanobot.kanban.store import KanbanStore


def test_layer1_has_no_runtime_coupling():
    root = Path(__file__).resolve().parents[2] / "nanobot" / "kanban"
    forbidden = ("nanobot.agent", "nanobot.bus", "nanobot.webui", "nanobot.cli")
    for filename in ("models.py", "store.py"):
        tree = ast.parse((root / filename).read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    assert not alias.name.startswith(forbidden), (filename, alias.name)
            elif isinstance(node, ast.ImportFrom) and node.module:
                assert not node.module.startswith(forbidden), (filename, node.module)


def test_crud_validation_and_wal_mode(tmp_path: Path):
    store = KanbanStore.for_workspace(tmp_path)
    assert store.db_path == tmp_path / "state" / "kanban.sqlite3"
    assert store.db_path.exists()

    with store._read_conn() as conn:
        mode = conn.execute("PRAGMA journal_mode").fetchone()[0]
        assert str(mode).lower() == "wal"

    with pytest.raises(ValueError, match="empty"):
        store.create_card("   ")

    with pytest.raises(ValueError, match="Missing dependency"):
        store.create_card("Blocked", depends_on=["K-9999"])

    with pytest.raises(ValueError, match="max_attempts"):
        store.create_card("Bad attempts", max_attempts=0)

    c1 = store.create_card(
        "First task",
        description="Do the thing",
        priority=5,
        resources=["browser", "browser"],
        notify_channel="telegram",
        notify_chat_id="12345",
        notify_metadata={"message_id": "99"},
    )
    assert c1.id == "K-0001"
    assert c1.status == "ready"
    assert c1.session_key == "kanban:K-0001"
    assert c1.resources == ["browser"]
    assert c1.notify_channel == "telegram"
    assert c1.notify_chat_id == "12345"

    fetched = store.get_card(c1.id)
    assert fetched is not None
    assert fetched.title == "First task"

    updated = store.update_card(c1.id, title="Renamed task", priority=10)
    assert updated.title == "Renamed task"
    assert updated.priority == 10

    with pytest.raises(ValueError, match="depend on itself"):
        store.update_card(c1.id, depends_on=[c1.id])

    assert store.board_summary()["ready"] == 1
    assert len(store.list_cards(status="ready")) == 1


def test_dependency_promotion_and_priority_order(tmp_path: Path):
    store = KanbanStore(tmp_path / "kanban.sqlite3")
    parent = store.create_card("Parent", priority=1)
    child = store.create_card("Child", priority=10, depends_on=[parent.id])
    assert parent.status == "ready"
    assert child.status == "todo"

    claimed = store.claim_next_ready()
    assert claimed is not None and claimed.id == parent.id
    assert claimed.status == "in_progress"
    assert claimed.attempts == 1

    # Child must not be promoted until parent is done.
    assert store.promote_ready_cards() == []
    assert store.claim_next_ready() is None

    store.complete_card(parent.id, summary="Parent finished", artifacts=["out.txt"])
    child_after = store.get_card(child.id)
    assert child_after is not None
    assert child_after.status == "ready"
    assert store.get_card(parent.id).artifacts == ["out.txt"]

    # Immediate creation after done dependency starts directly in ready.
    direct = store.create_card("After done", depends_on=[parent.id], priority=2)
    assert direct.status == "ready"

    # Higher priority (10) claimed before lower priority (2).
    next_claimed = store.claim_next_ready()
    assert next_claimed is not None and next_claimed.id == child.id


def test_exclusive_resource_locks_and_crash_recovery(tmp_path: Path):
    store = KanbanStore(tmp_path / "kanban.sqlite3")
    b1 = store.create_card("Browser 1", priority=10, resources=["browser"])
    b2 = store.create_card("Browser 2", priority=9, resources=["browser"])
    n1 = store.create_card("N8N 1", priority=5, resources=["n8n"])

    claimed1 = store.claim_next_ready()
    assert claimed1 is not None and claimed1.id == b1.id

    # b2 shares "browser" so it must be skipped in favor of n1.
    claimed2 = store.claim_next_ready()
    assert claimed2 is not None and claimed2.id == n1.id

    # No other non-conflicting card remains.
    assert store.claim_next_ready() is None

    # Exhaust attempts on n1 so recovery marks it failed, while b1 returns to ready.
    with store._write_tx() as conn:
        conn.execute("UPDATE cards SET attempts = max_attempts WHERE id = ?", (n1.id,))

    recovered = store.recover_stale_in_progress()
    by_id = {c.id: c for c in recovered}
    assert by_id[b1.id].status == "ready"
    assert by_id[n1.id].status == "failed"
    assert "Interrupted on restart after max attempts" in by_id[n1.id].error

    # Once b1 is claimed & completed, b2 becomes claimable.
    assert store.claim_next_ready().id == b1.id
    store.complete_card(b1.id, summary="done")
    assert store.claim_next_ready().id == b2.id


def test_approval_reject_and_cancel_transitions(tmp_path: Path):
    store = KanbanStore(tmp_path / "kanban.sqlite3")
    c1 = store.create_card("Approval task")
    dep = store.create_card("Dependent", depends_on=[c1.id])

    with pytest.raises(ValueError, match="Cannot approve"):
        store.approve_card(c1.id)
    with pytest.raises(ValueError, match="Cannot reject"):
        store.reject_card(c1.id)

    store.claim_next_ready()
    waiting = store.mark_waiting_approval(c1.id, summary="Need confirmation", artifacts=["draft.md"])
    assert waiting.status == "waiting_approval"

    resumed = store.approve_card(c1.id, note="Looks good", resume=True)
    assert resumed.status == "ready"
    assert resumed.approval_note == "Looks good"

    # Approval with resume=False completes immediately and promotes dependents.
    store.claim_next_ready()
    store.mark_waiting_approval(c1.id, summary="Final review")
    done_card = store.approve_card(c1.id, note="Ship it", resume=False)
    assert done_card.status == "done"
    assert store.get_card(dep.id).status == "ready"

    # Cannot cancel a completed card.
    with pytest.raises(ValueError, match="Cannot cancel"):
        store.cancel_card(c1.id)

    # Rejecting a waiting_approval card cancels it with note.
    c2 = store.create_card("Rejectable")
    store.claim_next_ready()
    store.mark_waiting_approval(c2.id, summary="Check")
    rejected = store.reject_card(c2.id, note="Not needed")
    assert rejected.status == "cancelled"
    assert rejected.approval_note == "Not needed"

    # Cancelling a ready card marks it cancelled.
    cancelled_dep = store.cancel_card(dep.id)
    assert cancelled_dep.status == "cancelled"


def test_backlog_lifecycle_start_pause_retry_and_board_pause(tmp_path: Path):
    store = KanbanStore(tmp_path / "kanban.sqlite3")
    done_first = store.create_card("Done first")
    draft = store.create_card("Backlog draft", status="todo")
    assert draft.status == "todo"

    # Completing an unrelated card must NOT auto-promote standalone backlog drafts.
    store.claim_next_ready()
    store.complete_card(done_first.id, summary="finished")
    assert store.get_card(draft.id).status == "todo"

    # Blocked backlog card cannot start until dependency is done.
    blocker = store.create_card("Blocker", status="todo")
    child = store.create_card("Child", depends_on=[blocker.id], status="todo")
    with pytest.raises(ValueError, match="dependencies are incomplete"):
        store.start_card(child.id)

    # Start -> ready -> pause back to todo -> start again.
    started = store.start_card(draft.id)
    assert started.status == "ready"
    paused = store.pause_card(draft.id)
    assert paused.status == "todo"
    store.start_card(draft.id)

    # Board pause blocks claim_next_ready until resumed.
    assert store.is_paused() is False
    assert store.set_paused(True) is True
    assert store.is_paused() is True
    assert store.claim_next_ready() is None
    assert store.set_paused(False) is False

    claimed = store.claim_next_ready()
    assert claimed is not None and claimed.id == draft.id
    failed = store.fail_card(draft.id, "boom")
    assert failed.attempts == 1 and failed.status == "failed"

    # update_card persists artifacts cleanly.
    updated_blocker = store.update_card(blocker.id, artifacts=["spec.md"])
    assert updated_blocker.artifacts == ["spec.md"]

    # Retry resets attempts/error and moves back to ready.
    retried = store.retry_card(draft.id)
    assert retried.status == "ready"
    assert retried.attempts == 0
    assert retried.error == ""


def test_parent_id_subtasks_and_schema_migration(tmp_path: Path):
    import sqlite3

    db_path = tmp_path / "legacy.sqlite3"
    conn = sqlite3.connect(db_path)
    conn.execute(
        """
        CREATE TABLE cards (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL,
            priority INTEGER NOT NULL DEFAULT 0,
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
        """
        CREATE TABLE kanban_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        )
        """
    )
    conn.execute("INSERT INTO kanban_meta(key, value) VALUES ('next_seq', '2')")
    conn.execute(
        """
        INSERT INTO cards (id, title, status, session_key, created_at, updated_at)
        VALUES ('K-0001', 'Legacy parent', 'todo', 'kanban:K-0001', '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z')
        """
    )
    conn.commit()
    conn.close()

    store = KanbanStore(db_path)
    legacy_parent = store.get_card("K-0001")
    assert legacy_parent is not None and legacy_parent.parent_id is None

    with pytest.raises(ValueError, match="Parent card not found"):
        store.create_card("Orphan", parent_id="K-9999")

    sub1 = store.create_card("Subtask 1", parent_id="K-0001", status="todo")
    sub2 = store.create_card("Subtask 2", parent_id="K-0001", depends_on=[sub1.id], status="todo")
    assert sub1.parent_id == "K-0001"
    assert [c.id for c in store.list_subtasks("K-0001")] == [sub1.id, sub2.id]

    with pytest.raises(ValueError, match="own parent"):
        store.update_card(sub1.id, parent_id=sub1.id)
