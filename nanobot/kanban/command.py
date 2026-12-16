"""User slash commands for inspecting and managing the Kanban board."""

from __future__ import annotations

from collections.abc import Callable

from nanobot.bus.events import OutboundMessage
from nanobot.command.results import command_reply, line
from nanobot.command.router import CommandContext, CommandRouter
from nanobot.command.spec import BuiltinCommandSpec
from nanobot.kanban.models import KanbanCard
from nanobot.kanban.store import KanbanStore

KANBAN_COMMAND = "/kanban"

KANBAN_COMMAND_SPEC = BuiltinCommandSpec.localized(
    KANBAN_COMMAND,
    "columns-3",
    "[list|add <title>|show <id>|approve <id> [note]|reject <id> [note]|cancel <id>]",
    lifecycle="side_channel",
    accepts_args=True,
)


def _format_board_summary(store: KanbanStore) -> str:
    summary = store.board_summary()
    cards = store.list_cards(limit=100)
    if not cards:
        return ""
    order = ("in_progress", "waiting_approval", "ready", "todo", "done", "failed", "cancelled")
    by_status: dict[str, list[KanbanCard]] = {s: [] for s in order}
    for card in cards:
        by_status.setdefault(card.status, []).append(card)

    sections: list[str] = []
    counts_line = " | ".join(f"{status}: {summary.get(status, 0)}" for status in order if summary.get(status, 0))
    if counts_line:
        sections.append(counts_line)

    for status in ("in_progress", "waiting_approval", "ready", "todo"):
        group = by_status.get(status, [])
        if not group:
            continue
        rows = [f"- {c.id}: {c.title}" + (f" [{', '.join(c.resources)}]" if c.resources else "") for c in group[:10]]
        sections.append(f"[{status}]\n" + "\n".join(rows))

    for status in ("done", "failed"):
        group = sorted(by_status.get(status, []), key=lambda c: c.updated_at, reverse=True)[:5]
        if not group:
            continue
        rows = [f"- {c.id}: {c.title}" for c in group]
        sections.append(f"[{status} (recent)]\n" + "\n".join(rows))

    return "\n\n".join(sections)


def _format_card_detail(card: KanbanCard) -> str:
    lines = [
        f"{card.id} [{card.status}] {card.title}",
        f"priority={card.priority} attempts={card.attempts}/{card.max_attempts} session={card.session_key}",
    ]
    if card.resources:
        lines.append(f"resources: {', '.join(card.resources)}")
    if card.depends_on:
        lines.append(f"depends_on: {', '.join(card.depends_on)}")
    if card.description:
        lines.append(f"description: {card.description}")
    if card.approval_note:
        lines.append(f"approval_note: {card.approval_note}")
    if card.result_summary:
        lines.append(f"summary: {card.result_summary}")
    if card.artifacts:
        lines.append("artifacts: " + ", ".join(card.artifacts))
    if card.error:
        lines.append(f"error: {card.error}")
    return "\n".join(lines)


def register_kanban_command(
    router: CommandRouter,
    *,
    store: KanbanStore | None = None,
    on_wake: Callable[[], None] | None = None,
) -> None:
    """Register `/kanban` inspection and mutation commands."""

    async def cmd_kanban(ctx: CommandContext) -> OutboundMessage:
        if store is None:
            return command_reply(ctx.msg, KANBAN_COMMAND, line("kanban.disabled"))

        raw_args = ctx.args.strip()
        if not raw_args or raw_args.lower() == "list":
            board_text = _format_board_summary(store)
            if not board_text:
                return command_reply(ctx.msg, KANBAN_COMMAND, line("kanban.empty"))
            return command_reply(ctx.msg, KANBAN_COMMAND, board_text)

        subcommand, _, rest = raw_args.partition(" ")
        op = subcommand.lower()
        rest = rest.strip()

        if op == "add":
            if not rest:
                return command_reply(ctx.msg, KANBAN_COMMAND, line("kanban.usage"))
            try:
                card = store.create_card(
                    title=rest,
                    notify_channel=ctx.msg.channel,
                    notify_chat_id=ctx.msg.chat_id,
                    notify_metadata=dict(ctx.msg.metadata or {}),
                )
            except ValueError as exc:
                return command_reply(ctx.msg, KANBAN_COMMAND, line("kanban.error", error=str(exc)))
            if on_wake is not None:
                on_wake()
            return command_reply(
                ctx.msg, KANBAN_COMMAND, line("kanban.added", id=card.id, title=card.title),
            )

        if op == "show":
            if not rest:
                return command_reply(ctx.msg, KANBAN_COMMAND, line("kanban.usage"))
            card = store.get_card(rest.split()[0])
            if card is None:
                return command_reply(ctx.msg, KANBAN_COMMAND, line("kanban.notFound", id=rest.split()[0]))
            return command_reply(ctx.msg, KANBAN_COMMAND, _format_card_detail(card))

        if op in {"approve", "reject", "cancel"}:
            if not rest:
                return command_reply(ctx.msg, KANBAN_COMMAND, line("kanban.usage"))
            card_id, _, note = rest.partition(" ")
            card_id = card_id.strip()
            note = note.strip()
            try:
                if op == "approve":
                    store.approve_card(card_id, note=note, resume=True)
                    if on_wake is not None:
                        on_wake()
                    return command_reply(ctx.msg, KANBAN_COMMAND, line("kanban.approved", id=card_id))
                if op == "reject":
                    store.reject_card(card_id, note=note)
                    return command_reply(ctx.msg, KANBAN_COMMAND, line("kanban.rejected", id=card_id))
                store.cancel_card(card_id)
                return command_reply(ctx.msg, KANBAN_COMMAND, line("kanban.cancelled", id=card_id))
            except ValueError as exc:
                return command_reply(ctx.msg, KANBAN_COMMAND, line("kanban.error", error=str(exc)))

        return command_reply(ctx.msg, KANBAN_COMMAND, line("kanban.usage"))

    router.exact(KANBAN_COMMAND, cmd_kanban)
    router.prefix(f"{KANBAN_COMMAND} ", cmd_kanban)
    router.add_spec(KANBAN_COMMAND_SPEC, after="/trigger")
