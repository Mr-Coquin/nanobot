"""Asynchronous Kanban worker dispatcher."""

from __future__ import annotations

import asyncio
import inspect
from collections.abc import Awaitable, Callable
from contextlib import nullcontext, suppress
from typing import Any

from loguru import logger

from nanobot.bus.events import OutboundMessage
from nanobot.kanban.models import KanbanCard
from nanobot.kanban.store import KanbanStore
from nanobot.runtime_admission import RuntimeAdmission


class KanbanDispatcher:
    """Claim ready Kanban cards and execute them concurrently with resource locking."""

    def __init__(
        self,
        store: KanbanStore,
        run_card: Callable[[KanbanCard], Awaitable[str]],
        publish_outbound: Callable[[OutboundMessage], Awaitable[None]],
        record_history: Callable[[str, str], Awaitable[None] | None] | None = None,
        admission: RuntimeAdmission | None = None,
        max_concurrent_workers: int = 1,
        poll_interval: float = 2.0,
        *,
        is_channel_enabled: Callable[[str], bool] | None = None,
        record_to_dream: bool = True,
    ) -> None:
        self.store = store
        self.run_card = run_card
        self.publish_outbound = publish_outbound
        self.record_history = record_history
        self.admission = admission
        self.max_concurrent_workers = max(1, int(max_concurrent_workers))
        self.poll_interval = max(0.05, float(poll_interval))
        self.is_channel_enabled = is_channel_enabled
        self.record_to_dream = record_to_dream

        self._wake_event = asyncio.Event()
        self._stop_event = asyncio.Event()
        self._active_tasks: dict[str, asyncio.Task[None]] = {}

    def wake(self) -> None:
        """Wake the dispatcher loop immediately to inspect ready cards."""
        self._wake_event.set()

    def stop(self) -> None:
        """Signal the dispatcher loop to stop claiming new cards."""
        self._stop_event.set()
        self._wake_event.set()

    async def run(self) -> None:
        """Recover interrupted work on startup and dispatch ready cards until stopped."""
        recovered = self.store.recover_stale_in_progress()
        if recovered:
            logger.warning(
                "Kanban: recovered {} interrupted card(s) on startup",
                len(recovered),
            )
        self._stop_event.clear()
        try:
            while not self._stop_event.is_set():
                if self.admission is not None:
                    await self.admission.wait_until_open()
                    if self._stop_event.is_set():
                        break

                self._reap_finished_tasks()
                while (
                    not self._stop_event.is_set()
                    and len(self._active_tasks) < self.max_concurrent_workers
                ):
                    card = self.store.claim_next_ready()
                    if card is None:
                        break
                    task = asyncio.create_task(
                        self._execute_card(card),
                        name=f"kanban-worker-{card.id}",
                    )
                    self._active_tasks[card.id] = task

                if self._stop_event.is_set():
                    break

                self._wake_event.clear()
                if (
                    len(self._active_tasks) < self.max_concurrent_workers
                    and self._has_claimable_ready_card()
                ):
                    continue

                await self._wait_for_wakeup_or_worker()
        except asyncio.CancelledError:
            await self._cancel_active_tasks()
            raise
        finally:
            await self._cancel_active_tasks()

    def _has_claimable_ready_card(self) -> bool:
        if self.store.is_paused():
            return False
        ready_cards = self.store.list_cards(status="ready", limit=50)
        if not ready_cards:
            return False
        in_progress = self.store.list_cards(status="in_progress", limit=50)
        active_resources = {res for card in in_progress for res in card.resources}
        return any(set(card.resources).isdisjoint(active_resources) for card in ready_cards)

    def _reap_finished_tasks(self) -> None:
        done_ids = [cid for cid, task in self._active_tasks.items() if task.done()]
        for cid in done_ids:
            task = self._active_tasks.pop(cid)
            if not task.cancelled():
                exc = task.exception()
                if exc is not None:
                    logger.error("Kanban worker {} raised unhandled error: {}", cid, exc)

    async def _wait_for_wakeup_or_worker(self) -> None:
        wake_task = asyncio.create_task(self._wake_event.wait())
        wait_set: set[asyncio.Task[Any]] = {wake_task, *self._active_tasks.values()}
        try:
            done, _ = await asyncio.wait(
                wait_set,
                timeout=self.poll_interval,
                return_when=asyncio.FIRST_COMPLETED,
            )
            if wake_task not in done:
                wake_task.cancel()
                with suppress(asyncio.CancelledError):
                    await wake_task
        except asyncio.CancelledError:
            wake_task.cancel()
            with suppress(asyncio.CancelledError):
                await wake_task
            raise

    async def _cancel_active_tasks(self) -> None:
        if not self._active_tasks:
            return
        tasks = list(self._active_tasks.values())
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self._active_tasks.clear()

    def _can_notify(self, channel: str | None) -> bool:
        if not channel or channel == "cli":
            return False
        if self.is_channel_enabled is None:
            return True
        return self.is_channel_enabled(channel)

    async def _notify_card(
        self,
        card: KanbanCard,
        content: str,
        *,
        buttons: list[list[str]] | None = None,
    ) -> None:
        if not card.notify_chat_id or not self._can_notify(card.notify_channel):
            return
        assert card.notify_channel is not None
        metadata = dict(card.notify_metadata or {})
        metadata["kanban_card_id"] = card.id
        try:
            await self.publish_outbound(
                OutboundMessage(
                    channel=card.notify_channel,
                    chat_id=card.notify_chat_id,
                    content=content,
                    metadata=metadata,
                    buttons=buttons or [],
                )
            )
        except Exception:
            logger.exception("Kanban: failed to deliver notification for {}", card.id)

    async def _record_dream_history(self, card: KanbanCard, summary: str) -> None:
        if not self.record_to_dream or self.record_history is None:
            return
        entry = f"[Kanban {card.id}: {card.title}] {summary[:600]}"
        try:
            result = self.record_history(entry, card.session_key)
            if inspect.isawaitable(result):
                await result
        except Exception:
            logger.exception("Kanban: failed to record Dream history for {}", card.id)

    async def _execute_card(self, card: KanbanCard) -> None:
        cm = self.admission.activity() if self.admission is not None else nullcontext()
        with cm:
            try:
                reply_text = (await self.run_card(card)) or ""
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                error_msg = str(exc) or exc.__class__.__name__
                logger.exception("Kanban: card {} failed: {}", card.id, error_msg)
                failed = self.store.fail_card(card.id, error_msg)
                await self._notify_card(
                    failed,
                    f"Kanban task {failed.id} ({failed.title}) failed: {error_msg}",
                )
                return

            latest = self.store.get_card(card.id)
            if latest is None or latest.status in {"failed", "cancelled"}:
                return

            if latest.status == "waiting_approval":
                if not latest.result_summary and reply_text.strip():
                    latest = self.store.mark_waiting_approval(card.id, summary=reply_text.strip())
                summary_part = f"\n\n{latest.result_summary}" if latest.result_summary else ""
                await self._notify_card(
                    latest,
                    f"Kanban task {latest.id} ({latest.title}) is waiting for approval.{summary_part}\n\n"
                    f"Approve with `/kanban approve {latest.id}` or reject with `/kanban reject {latest.id}`.",
                    buttons=[[f"/kanban approve {latest.id}", f"/kanban reject {latest.id}"]],
                )
                return

            if latest.status == "done":
                summary = latest.result_summary.strip() or reply_text.strip()
                if not latest.result_summary.strip() and summary:
                    latest = self.store.complete_card(
                        card.id,
                        summary=summary,
                        artifacts=latest.artifacts,
                    )
                await self._record_dream_history(latest, summary)
                body = summary or "Completed."
                await self._notify_card(
                    latest,
                    f"Kanban task {latest.id} ({latest.title}) completed.\n\n{body}",
                )
                return

            summary = reply_text.strip()
            completed = self.store.complete_card(card.id, summary=summary)
            await self._record_dream_history(completed, summary)
            body = summary or "Completed."
            await self._notify_card(
                completed,
                f"Kanban task {completed.id} ({completed.title}) completed.\n\n{body}",
            )
