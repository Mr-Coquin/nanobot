import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { KanbanView } from "@/components/kanban/KanbanView";
import "@/i18n";
import en from "@/i18n/locales/en/common.json";
import ru from "@/i18n/locales/ru/common.json";
import {
  actOnKanbanBoard,
  actOnKanbanCard,
  createKanbanCard,
  fetchKanbanCards,
  fetchKanbanCardTranscript,
  updateKanbanCard,
} from "@/lib/api";
import type { KanbanCard } from "@/lib/types";
import { readShellRoute, writeShellRoute } from "@/shell-route";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeCard(overrides: Partial<KanbanCard> = {}): KanbanCard {
  const id = overrides.id ?? "K-0001";
  return {
    id,
    title: "Inspect inbox",
    description: "Read unread alerts",
    status: "ready",
    priority: 5,
    parent_id: null,
    depends_on: [],
    resources: ["mail"],
    notify_channel: "websocket",
    notify_chat_id: "chat-1",
    notify_metadata: {},
    session_key: `kanban:${id}`,
    result_summary: "",
    artifacts: [],
    error: "",
    attempts: 0,
    max_attempts: 2,
    approval_note: "",
    created_at: "2026-12-16T10:00:00+00:00",
    updated_at: "2026-12-16T10:00:00+00:00",
    ...overrides,
  };
}

describe("Kanban route, API client, and view", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/#/new");
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("reads and writes the /kanban shell route", () => {
    window.history.replaceState(null, "", "/#/kanban");
    const route = readShellRoute();
    expect(route.view).toBe("kanban");

    writeShellRoute({ view: "kanban", activeKey: "websocket:c1", settingsSection: "overview" });
    expect(window.location.hash).toBe("#/kanban");
    expect(readShellRoute().view).toBe("kanban");
  });

  it("calls Kanban HTTP API endpoints with Bearer auth", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/kanban/cards") && (!init?.method || init.method === "GET")) {
        return jsonResponse({
          enabled: true,
          paused: false,
          cards: [makeCard()],
          summary: { todo: 0, ready: 1, in_progress: 0, waiting_approval: 0, done: 0, failed: 0, cancelled: 0 },
        });
      }
      if (url.endsWith("/api/kanban/cards") && init?.method === "POST") {
        return jsonResponse({ card: makeCard({ id: "K-0002", title: "Created", status: "todo", parent_id: "K-0001" }) }, 201);
      }
      if (url.endsWith("/api/kanban/cards/K-0002") && init?.method === "PATCH") {
        return jsonResponse({ card: makeCard({ id: "K-0002", title: "Updated" }) });
      }
      if (url.endsWith("/api/kanban/cards/K-0002/action") && init?.method === "POST") {
        return jsonResponse({ card: makeCard({ id: "K-0002", status: "cancelled" }) });
      }
      if (url.endsWith("/api/kanban/cards/K-0002/transcript")) {
        return jsonResponse({
          card_id: "K-0002",
          session_key: "kanban:K-0002",
          messages: [{ role: "assistant", content: "Done." }],
        });
      }
      if (url.endsWith("/api/kanban/board/action") && init?.method === "POST") {
        return jsonResponse({ paused: true });
      }
      return jsonResponse({ error: "unexpected" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    const list = await fetchKanbanCards("tok-1");
    expect(list.enabled).toBe(true);
    expect(list.paused).toBe(false);
    expect(list.cards).toHaveLength(1);

    const created = await createKanbanCard("tok-1", { title: "Created", parent_id: "K-0001", status: "todo" });
    expect(created.card.id).toBe("K-0002");
    expect(created.card.parent_id).toBe("K-0001");

    const updated = await updateKanbanCard("tok-1", "K-0002", { title: "Updated" });
    expect(updated.card.title).toBe("Updated");

    const transcript = await fetchKanbanCardTranscript("tok-1", "K-0002");
    expect(transcript.messages).toHaveLength(1);

    const acted = await actOnKanbanCard("tok-1", "K-0002", "cancel");
    expect(acted.card.status).toBe("cancelled");

    const boardAct = await actOnKanbanBoard("tok-1", "pause");
    expect(boardAct.paused).toBe(true);
  });

  it("renders modals, blocked status hint, worker log tab, subtasks, and drag-and-drop", async () => {
    const user = userEvent.setup();
    let paused = false;
    const cards: KanbanCard[] = [
      makeCard({ id: "K-0000", title: "Draft item", status: "todo" }),
      makeCard({ id: "K-0001", title: "Queued work", status: "ready" }),
      makeCard({ id: "K-0002", title: "Running job", status: "in_progress", resources: ["browser"], attempts: 1 }),
      makeCard({ id: "K-0003", title: "Send newsletter", status: "waiting_approval", result_summary: "Draft ready" }),
      makeCard({ id: "K-0004", title: "Completed job", status: "done", result_summary: "All finished", attempts: 1 }),
      makeCard({ id: "K-0005", title: "Blocked subtask", status: "todo", parent_id: "K-0004", depends_on: ["K-0000"] }),
    ];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/kanban/cards" && (!init?.method || init.method === "GET")) {
        return jsonResponse({
          enabled: true,
          paused,
          cards: [...cards],
          summary: { todo: 2, ready: 1, in_progress: 1, waiting_approval: 1, done: 1, failed: 0, cancelled: 0 },
        });
      }
      if (url === "/api/kanban/cards" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as {
          title: string;
          parent_id?: string | null;
          resources?: string[];
          depends_on?: string[];
          status?: "todo" | "ready";
        };
        const created = makeCard({
          id: `K-000${cards.length + 1}`,
          title: body.title,
          parent_id: body.parent_id ?? null,
          resources: body.resources ?? [],
          depends_on: body.depends_on ?? [],
          status: body.status ?? "todo",
        });
        cards.push(created);
        return jsonResponse({ card: created }, 201);
      }
      if (url === "/api/kanban/cards/K-0004/transcript") {
        return jsonResponse({
          card_id: "K-0004",
          session_key: "kanban:K-0004",
          messages: [
            { role: "user", content: "Run completed job" },
            { role: "assistant", content: "All finished", tool_calls: [{ name: "list_dir", arguments: "{}" }] },
          ],
        });
      }
      if (url.startsWith("/api/kanban/cards/") && url.endsWith("/action") && init?.method === "POST") {
        const id = url.split("/").slice(-2)[0];
        const body = JSON.parse(String(init.body)) as { action: string; note?: string; resume?: boolean };
        const target = cards.find((c) => c.id === id)!;
        if (body.action === "approve") {
          target.status = body.resume === false ? "done" : "ready";
          target.approval_note = body.note ?? "";
        } else if (body.action === "start") {
          target.status = "ready";
        } else if (body.action === "decompose") {
          const decomp = makeCard({
            id: `K-000${cards.length + 1}`,
            title: `Decompose: ${target.title}`,
            status: "ready",
            resources: [`decompose:${target.id}`],
          });
          cards.push(decomp);
          return jsonResponse({ card: decomp });
        }
        return jsonResponse({ card: target });
      }
      if (url === "/api/kanban/board/action" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { action: "pause" | "resume" };
        paused = body.action === "pause";
        return jsonResponse({ paused });
      }
      return jsonResponse({ error: "not found" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<KanbanView getToken={() => "tok-1"} />);

    expect(await screen.findByText("Draft item")).toBeInTheDocument();
    expect(screen.getByText("Waiting: K-0000")).toBeInTheDocument();
    expect(screen.getAllByText("Attempts: 1/2").length).toBeGreaterThanOrEqual(1);

    // Pause dispatcher via board control.
    await user.click(screen.getByRole("button", { name: "Pause dispatcher" }));
    expect(await screen.findByText(/Dispatcher is paused/)).toBeInTheDocument();

    // Create a new card via modal dialog & test segmented toggle (defaults to backlog `todo`).
    await user.click(screen.getByRole("button", { name: "New card" }));
    const createDialog = await screen.findByRole("dialog", { name: "New Kanban card" });
    expect(within(createDialog).getByRole("radio", { name: "Save to Backlog" })).toHaveAttribute("aria-checked", "true");
    await user.click(within(createDialog).getByRole("radio", { name: "Queue in Ready now" }));
    expect(within(createDialog).getByRole("radio", { name: "Queue in Ready now" })).toHaveAttribute("aria-checked", "true");
    await user.click(within(createDialog).getByRole("radio", { name: "Save to Backlog" }));
    await user.type(within(createDialog).getByLabelText("Title"), "Sync calendar");
    await user.type(within(createDialog).getByLabelText("Exclusive resources (comma-separated)"), "browser, n8n");
    await user.click(within(createDialog).getByRole("button", { name: "Create card" }));

    expect(await screen.findByText("Sync calendar")).toBeInTheDocument();
    const syncArticle = screen.getByText("Sync calendar").closest("article")!;
    expect(syncArticle).toHaveAttribute("data-kanban-fresh", "true");
    expect(within(syncArticle).getByText("New")).toBeInTheDocument();
    expect(cards.find((c) => c.title === "Sync calendar")?.status).toBe("todo");

    // Click Decompose on Draft item -> animated split indicator appears immediately without dry text notice.
    const draftCardForDecomp = screen.getByText("Draft item").closest("article")!;
    await user.click(within(draftCardForDecomp).getByRole("button", { name: "Decompose" }));
    expect(await within(draftCardForDecomp).findByTestId("kanban-decompose-anim")).toBeInTheDocument();

    // Open detail modal on Completed job -> view subtask and switch to Worker log tab.
    await user.click(screen.getByText("Completed job"));
    const detailDialog = await screen.findByRole("dialog", { name: "Completed job" });
    expect(within(detailDialog).getByText("All finished")).toBeInTheDocument();
    expect(within(detailDialog).getByText("Blocked subtask")).toBeInTheDocument();

    await user.click(within(detailDialog).getByRole("button", { name: "Worker log" }));
    expect(await within(detailDialog).findByText("Run completed job")).toBeInTheDocument();
    expect(within(detailDialog).getByText("list_dir({})")).toBeInTheDocument();
    await user.click(within(detailDialog).getByRole("button", { name: "Close" }));

    // Create a subtask via Subtask modal directly from Completed job -> preserves parent_id.
    const completedCard = screen.getByText("Completed job").closest("article")!;
    await user.click(within(completedCard).getByRole("button", { name: "Subtask" }));
    const subtaskDialog = await screen.findByRole("dialog", { name: "New subtask" });
    expect(within(subtaskDialog).getByLabelText("Depends on card IDs (comma-separated)")).toHaveValue("K-0004");
    await user.type(within(subtaskDialog).getByLabelText("Title"), "Follow-up task");
    await user.click(within(subtaskDialog).getByRole("button", { name: "Create card" }));
    await waitFor(() => {
      const followUp = cards.find((c) => c.title === "Follow-up task");
      expect(followUp?.parent_id).toBe("K-0004");
      expect(followUp?.depends_on).toEqual(["K-0004"]);
    });

    // Drag & drop Draft item (todo) into Ready column -> starts it.
    const draftArticle = screen.getByText("Draft item").closest("article")!;
    const readyColumn = document.querySelector('[data-kanban-column="ready"]')!;
    const dataTransfer = {
      data: {} as Record<string, string>,
      effectAllowed: "move",
      dropEffect: "move",
      setData(key: string, val: string) {
        this.data[key] = val;
      },
      getData(key: string) {
        return this.data[key] ?? "";
      },
    };
    fireEvent.dragStart(draftArticle, { dataTransfer });
    fireEvent.dragOver(readyColumn, { dataTransfer });
    fireEvent.drop(readyColumn, { dataTransfer });
    await waitFor(() => {
      expect(cards.find((c) => c.id === "K-0000")?.status).toBe("ready");
    });

    // Approve the waiting_approval card with a note.
    const approvalCard = screen.getByText("Send newsletter").closest("article")!;
    await user.type(within(approvalCard).getByPlaceholderText("Optional approval or rejection note"), "Go ahead");
    await user.click(within(approvalCard).getByRole("button", { name: "Approve & resume" }));

    await waitFor(() => {
      expect(cards.find((c) => c.id === "K-0003")?.status).toBe("ready");
    });
  });

  it("keeps en and ru kanban locale keys aligned without double plus prefix", () => {
    expect(en.sidebar.kanban).toBeTruthy();
    expect(ru.sidebar.kanban).toBeTruthy();
    expect(ru.kanban.actions.addSubtask.startsWith("+")).toBe(false);
    expect(Object.keys(ru.kanban).sort()).toEqual(Object.keys(en.kanban).sort());
  });
});
