import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import {
  Check,
  Columns2,
  Copy,
  EditIcon,
  MessageSquare,
  PauseCircle,
  PlayCircle,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  X,
} from "@/icons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  actOnKanbanBoard,
  actOnKanbanCard,
  ApiError,
  createKanbanCard,
  fetchKanbanCards,
  fetchKanbanCardTranscript,
  updateKanbanCard,
} from "@/lib/api";
import type {
  KanbanBoardAction,
  KanbanCard,
  KanbanCardAction,
  KanbanCardStatus,
  KanbanTranscriptMessage,
} from "@/lib/types";
import { cn } from "@/lib/utils";

const POLL_INTERVAL_MS = 5_000;
const FAST_POLL_INTERVAL_MS = 2_000;
const FRESH_HIGHLIGHT_MS = 4_000;

type KanbanColumnId = "todo" | "ready" | "in_progress" | "waiting_approval" | "done_failed";

interface KanbanColumnSpec {
  id: KanbanColumnId;
  titleKey: string;
  defaultTitle: string;
  statuses: readonly KanbanCardStatus[];
  borderClass: string;
  dotClass: string;
  dropRingClass: string;
}

const COLUMNS: readonly KanbanColumnSpec[] = [
  {
    id: "todo",
    titleKey: "kanban.columns.todo",
    defaultTitle: "Backlog",
    statuses: ["todo"],
    borderClass: "border-t-2 border-t-slate-400/80",
    dotClass: "bg-slate-400",
    dropRingClass: "ring-2 ring-slate-400/60 bg-slate-500/5",
  },
  {
    id: "ready",
    titleKey: "kanban.columns.ready",
    defaultTitle: "Ready",
    statuses: ["ready"],
    borderClass: "border-t-2 border-t-sky-500",
    dotClass: "bg-sky-500",
    dropRingClass: "ring-2 ring-sky-500/60 bg-sky-500/10",
  },
  {
    id: "in_progress",
    titleKey: "kanban.columns.inProgress",
    defaultTitle: "In Progress",
    statuses: ["in_progress"],
    borderClass: "border-t-2 border-t-amber-500",
    dotClass: "bg-amber-500",
    dropRingClass: "",
  },
  {
    id: "waiting_approval",
    titleKey: "kanban.columns.waitingApproval",
    defaultTitle: "Waiting Approval",
    statuses: ["waiting_approval"],
    borderClass: "border-t-2 border-t-violet-500",
    dotClass: "bg-violet-500",
    dropRingClass: "",
  },
  {
    id: "done_failed",
    titleKey: "kanban.columns.doneFailed",
    defaultTitle: "Done / Failed",
    statuses: ["done", "failed", "cancelled"],
    borderClass: "border-t-2 border-t-emerald-500",
    dotClass: "bg-emerald-500",
    dropRingClass: "",
  },
];

const STATUS_BADGE_CLASS: Record<KanbanCardStatus, string> = {
  todo: "bg-slate-500/15 text-slate-600 dark:text-slate-300",
  ready: "bg-sky-500/15 text-sky-600 dark:text-sky-400",
  in_progress: "bg-amber-500/15 text-amber-600 dark:text-amber-400",
  waiting_approval: "bg-violet-500/15 text-violet-600 dark:text-violet-400",
  done: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400",
  failed: "bg-destructive/15 text-destructive",
  cancelled: "bg-muted text-muted-foreground",
};

const TERMINAL_OR_DONE_STATUSES = new Set<KanbanCardStatus>(["done", "failed", "cancelled"]);
const DRAGGABLE_STATUSES = new Set<KanbanCardStatus>(["todo", "ready", "done", "failed", "cancelled"]);

function parseTagList(raw: string): string[] {
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

function formatTimestamp(iso: string): string {
  if (!iso) return "";
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return iso;
  return new Date(parsed).toLocaleString();
}

function canDropInColumn(source: KanbanCard | undefined, targetCol: KanbanColumnId): boolean {
  if (!source) return false;
  if (source.status === "todo" && targetCol === "ready") return true;
  if (source.status === "ready" && targetCol === "todo") return true;
  if (TERMINAL_OR_DONE_STATUSES.has(source.status) && (targetCol === "ready" || targetCol === "todo")) {
    return true;
  }
  return false;
}

function DecomposeSplitAnimation({ compact = false }: { compact?: boolean }) {
  return (
    <span
      className={cn(
        "relative inline-block shrink-0",
        compact ? "h-3.5 w-3.5" : "h-5 w-5",
      )}
      aria-hidden
    >
      <style>{`
        @keyframes nanobotKanbanSplitTL {
          0%, 15% { transform: translate(25%, 25%) scale(1.1); border-radius: 3px; opacity: 0.95; }
          50%, 75% { transform: translate(-8%, -8%) scale(0.88); border-radius: 2px; opacity: 1; }
          100% { transform: translate(25%, 25%) scale(1.1); border-radius: 3px; opacity: 0.95; }
        }
        @keyframes nanobotKanbanSplitTR {
          0%, 15% { transform: translate(-25%, 25%) scale(1.1); border-radius: 3px; opacity: 0.85; }
          50%, 75% { transform: translate(8%, -8%) scale(0.88); border-radius: 2px; opacity: 1; }
          100% { transform: translate(-25%, 25%) scale(1.1); border-radius: 3px; opacity: 0.85; }
        }
        @keyframes nanobotKanbanSplitBL {
          0%, 15% { transform: translate(25%, -25%) scale(1.1); border-radius: 3px; opacity: 0.85; }
          50%, 75% { transform: translate(-8%, 8%) scale(0.88); border-radius: 2px; opacity: 1; }
          100% { transform: translate(25%, -25%) scale(1.1); border-radius: 3px; opacity: 0.85; }
        }
        @keyframes nanobotKanbanSplitBR {
          0%, 15% { transform: translate(-25%, -25%) scale(1.1); border-radius: 3px; opacity: 0.95; }
          50%, 75% { transform: translate(8%, 8%) scale(0.88); border-radius: 2px; opacity: 1; }
          100% { transform: translate(-25%, -25%) scale(1.1); border-radius: 3px; opacity: 0.95; }
        }
        @media (prefers-reduced-motion: reduce) {
          .nanobot-split-cell { animation: none !important; transform: none !important; }
        }
      `}</style>
      <span className="nanobot-split-cell absolute left-0 top-0 h-[44%] w-[44%] bg-violet-500" style={{ animation: "nanobotKanbanSplitTL 1.6s ease-in-out infinite" }} />
      <span className="nanobot-split-cell absolute right-0 top-0 h-[44%] w-[44%] bg-violet-400" style={{ animation: "nanobotKanbanSplitTR 1.6s ease-in-out infinite" }} />
      <span className="nanobot-split-cell absolute bottom-0 left-0 h-[44%] w-[44%] bg-violet-400" style={{ animation: "nanobotKanbanSplitBL 1.6s ease-in-out infinite" }} />
      <span className="nanobot-split-cell absolute bottom-0 right-0 h-[44%] w-[44%] bg-violet-600" style={{ animation: "nanobotKanbanSplitBR 1.6s ease-in-out infinite" }} />
    </span>
  );
}

export interface KanbanViewProps {
  getToken: () => string;
  onOpenSession?: (sessionKey: string) => void;
}

export function KanbanView({ getToken }: KanbanViewProps) {
  const { t } = useTranslation();
  const [enabled, setEnabled] = useState(true);
  const [paused, setPaused] = useState(false);
  const [cards, setCards] = useState<KanbanCard[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [boardActing, setBoardActing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [optimisticDecomposing, setOptimisticDecomposing] = useState<Set<string>>(() => new Set());
  const [freshCardIds, setFreshCardIds] = useState<Set<string>>(() => new Set());
  const seenCardIdsRef = useRef<Set<string> | null>(null);
  const freshTimersRef = useRef<Map<string, number>>(new Map());

  // Modal pop-up state for Create / Subtask
  const [showCreate, setShowCreate] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [actingCardId, setActingCardId] = useState<string | null>(null);
  const [approvalNotes, setApprovalNotes] = useState<Record<string, string>>({});

  // Detail modal state & tabs
  const [selectedCardId, setSelectedCardId] = useState<string | null>(null);
  const [detailTab, setDetailTab] = useState<"overview" | "log">("overview");
  const [transcriptLoading, setTranscriptLoading] = useState(false);
  const [transcriptError, setTranscriptError] = useState<string | null>(null);
  const [transcriptMessages, setTranscriptMessages] = useState<KanbanTranscriptMessage[]>([]);

  // Drag and drop state
  const [draggingCardId, setDraggingCardId] = useState<string | null>(null);
  const [dragOverCol, setDragOverCol] = useState<KanbanColumnId | null>(null);

  // Create form fields
  const [parentCard, setParentCard] = useState<KanbanCard | null>(null);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [priority, setPriority] = useState("0");
  const [resourcesText, setResourcesText] = useState("");
  const [dependsOnText, setDependsOnText] = useState("");
  const [startMode, setStartMode] = useState<"todo" | "ready">("todo");

  // Detail modal edit & copy state
  const [editing, setEditing] = useState(false);
  const [savingEdit, setSavingEdit] = useState(false);
  const [copiedResult, setCopiedResult] = useState(false);
  const [editTitle, setEditTitle] = useState("");
  const [editDescription, setEditDescription] = useState("");
  const [editPriority, setEditPriority] = useState("0");
  const [editResources, setEditResources] = useState("");
  const [editDependsOn, setEditDependsOn] = useState("");

  const markCardsFresh = useCallback((ids: string[]) => {
    if (ids.length === 0) return;
    setFreshCardIds((prev) => {
      const next = new Set(prev);
      for (const id of ids) next.add(id);
      return next;
    });
    for (const id of ids) {
      const prevTimer = freshTimersRef.current.get(id);
      if (prevTimer !== undefined) {
        window.clearTimeout(prevTimer);
      }
      const timer = window.setTimeout(() => {
        freshTimersRef.current.delete(id);
        setFreshCardIds((prev) => {
          if (!prev.has(id)) return prev;
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      }, FRESH_HIGHLIGHT_MS);
      freshTimersRef.current.set(id, timer);
    }
  }, []);

  useEffect(() => {
    const timers = freshTimersRef.current;
    return () => {
      for (const timer of timers.values()) {
        window.clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  const loadBoard = useCallback(async (background = false) => {
    const token = getToken();
    if (!token) {
      setLoading(false);
      return;
    }
    if (background) setRefreshing(true);
    else setLoading(true);
    try {
      const payload = await fetchKanbanCards(token);
      if (seenCardIdsRef.current === null) {
        seenCardIdsRef.current = new Set(payload.cards.map((c) => c.id));
      } else {
        const newlyAdded = payload.cards
          .filter((c) => !seenCardIdsRef.current!.has(c.id))
          .map((c) => c.id);
        for (const id of newlyAdded) {
          seenCardIdsRef.current.add(id);
        }
        markCardsFresh(newlyAdded);
      }
      setEnabled(payload.enabled);
      setPaused(Boolean(payload.paused));
      setCards(payload.cards);
      setError(null);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : t("kanban.loadFailed", { defaultValue: "Could not load Kanban board." });
      setError(message);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [getToken, markCardsFresh, t]);

  useEffect(() => {
    void loadBoard(false);
  }, [loadBoard]);

  const cardsById = useMemo(() => {
    const map = new Map<string, KanbanCard>();
    for (const card of cards) {
      map.set(card.id, card);
    }
    return map;
  }, [cards]);

  const subtasksByParentId = useMemo(() => {
    const map = new Map<string, KanbanCard[]>();
    for (const card of cards) {
      if (card.parent_id) {
        const list = map.get(card.parent_id) ?? [];
        list.push(card);
        map.set(card.parent_id, list);
      }
    }
    return map;
  }, [cards]);

  const dependentsById = useMemo(() => {
    const map = new Map<string, KanbanCard[]>();
    for (const card of cards) {
      for (const dep of card.depends_on) {
        const list = map.get(dep) ?? [];
        list.push(card);
        map.set(dep, list);
      }
    }
    return map;
  }, [cards]);

  const activeDecomposeTargets = useMemo(() => {
    const active = new Set<string>();
    for (const card of cards) {
      if (card.status !== "ready" && card.status !== "in_progress") continue;
      for (const res of card.resources) {
        if (res.startsWith("decompose:")) {
          active.add(res.slice("decompose:".length));
        }
      }
    }
    return active;
  }, [cards]);

  const pollIntervalMs =
    activeDecomposeTargets.size > 0 || optimisticDecomposing.size > 0
      ? FAST_POLL_INTERVAL_MS
      : POLL_INTERVAL_MS;

  useEffect(() => {
    const timer = window.setInterval(() => {
      void loadBoard(true);
    }, pollIntervalMs);
    return () => window.clearInterval(timer);
  }, [loadBoard, pollIntervalMs]);

  const selectedCard = useMemo(
    () => (selectedCardId ? cardsById.get(selectedCardId) ?? null : null),
    [cardsById, selectedCardId],
  );

  const loadTranscript = useCallback(async (cardId: string) => {
    const token = getToken();
    if (!token) return;
    setTranscriptLoading(true);
    setTranscriptError(null);
    try {
      const payload = await fetchKanbanCardTranscript(token, cardId);
      setTranscriptMessages(payload.messages);
    } catch (err) {
      setTranscriptError(
        err instanceof Error ? err.message : t("kanban.loadFailed", { defaultValue: "Could not load worker log." }),
      );
      setTranscriptMessages([]);
    } finally {
      setTranscriptLoading(false);
    }
  }, [getToken, t]);

  useEffect(() => {
    setEditing(false);
    setCopiedResult(false);
    setTranscriptMessages([]);
    setTranscriptError(null);
  }, [selectedCardId]);

  useEffect(() => {
    if (selectedCardId && detailTab === "log") {
      void loadTranscript(selectedCardId);
    }
  }, [detailTab, loadTranscript, selectedCardId]);

  useEffect(() => {
    if (!selectedCardId && !showCreate) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (selectedCardId) setSelectedCardId(null);
        else if (showCreate) setShowCreate(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectedCardId, showCreate]);

  const openDetailModal = (cardId: string, tab: "overview" | "log" = "overview") => {
    setDetailTab(tab);
    setSelectedCardId(cardId);
  };

  const openNewCardModal = () => {
    setParentCard(null);
    setTitle("");
    setDescription("");
    setPriority("0");
    setResourcesText("");
    setDependsOnText("");
    setStartMode("todo");
    setShowCreate(true);
    setError(null);
  };

  const openSubtaskModal = (parent: KanbanCard) => {
    setSelectedCardId(null);
    setParentCard(parent);
    setTitle("");
    setDescription("");
    setPriority(String(parent.priority));
    setResourcesText("");
    // If parent is still in backlog, don't block the new subtask on it by default.
    setDependsOnText(parent.status === "todo" ? "" : parent.id);
    setStartMode("todo");
    setShowCreate(true);
    setError(null);
  };

  const resetCreateForm = () => {
    setParentCard(null);
    setTitle("");
    setDescription("");
    setPriority("0");
    setResourcesText("");
    setDependsOnText("");
    setStartMode("todo");
    setShowCreate(false);
  };

  const handleCreate = async (event: FormEvent) => {
    event.preventDefault();
    const cleanTitle = title.trim();
    if (!cleanTitle || submitting) return;
    const token = getToken();
    if (!token) return;
    setSubmitting(true);
    setError(null);
    try {
      const parsedPriority = Number.parseInt(priority.trim() || "0", 10);
      const deps = parseTagList(dependsOnText);
      const hasIncompleteDeps = deps.some((depId) => cardsById.get(depId)?.status !== "done");
      await createKanbanCard(token, {
        title: cleanTitle,
        description: description.trim() || undefined,
        priority: Number.isFinite(parsedPriority) ? parsedPriority : 0,
        parent_id: parentCard ? parentCard.id : undefined,
        resources: parseTagList(resourcesText),
        depends_on: deps,
        status: hasIncompleteDeps ? "todo" : startMode,
      });
      resetCreateForm();
      await loadBoard(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("kanban.createFailed", { defaultValue: "Could not create card." }));
    } finally {
      setSubmitting(false);
    }
  };

  const handleBoardAction = async (action: KanbanBoardAction) => {
    const token = getToken();
    if (!token || boardActing) return;
    setBoardActing(true);
    setError(null);
    try {
      const res = await actOnKanbanBoard(token, action);
      setPaused(res.paused);
      await loadBoard(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("kanban.actionFailed", { defaultValue: "Action failed." }));
    } finally {
      setBoardActing(false);
    }
  };

  const handleAction = async (
    cardId: string,
    action: KanbanCardAction,
    options: { resume?: boolean } = {},
  ) => {
    const token = getToken();
    if (!token || actingCardId) return;
    setActingCardId(cardId);
    setError(null);
    if (action === "decompose") {
      setOptimisticDecomposing((prev) => {
        const next = new Set(prev);
        next.add(cardId);
        return next;
      });
    }
    try {
      const note = approvalNotes[cardId]?.trim() || "";
      await actOnKanbanCard(token, cardId, action, {
        ...(note ? { note } : {}),
        ...(action === "approve" ? { resume: options.resume ?? true } : {}),
      });
      setApprovalNotes((prev) => {
        if (!(cardId in prev)) return prev;
        const next = { ...prev };
        delete next[cardId];
        return next;
      });
      await loadBoard(true);
    } catch (err) {
      if (action === "decompose") {
        setOptimisticDecomposing((prev) => {
          if (!prev.has(cardId)) return prev;
          const next = new Set(prev);
          next.delete(cardId);
          return next;
        });
      }
      setError(err instanceof Error ? err.message : t("kanban.actionFailed", { defaultValue: "Action failed." }));
    } finally {
      if (action === "decompose") {
        setOptimisticDecomposing((prev) => {
          if (!prev.has(cardId)) return prev;
          const next = new Set(prev);
          next.delete(cardId);
          return next;
        });
      }
      setActingCardId(null);
    }
  };

  const blockingDepsOf = useCallback(
    (card: KanbanCard): string[] =>
      card.depends_on.filter((depId) => cardsById.get(depId)?.status !== "done"),
    [cardsById],
  );

  const handleDropOnColumn = async (targetCol: KanbanColumnId, droppedId: string) => {
    setDraggingCardId(null);
    setDragOverCol(null);
    const card = cardsById.get(droppedId);
    if (!card || !canDropInColumn(card, targetCol)) return;

    const token = getToken();
    if (!token) return;
    setError(null);

    if (card.status === "todo" && targetCol === "ready") {
      const blockers = blockingDepsOf(card);
      if (blockers.length > 0) {
        setError(
          t("kanban.dragBlockedError", {
            id: card.id,
            deps: blockers.join(", "),
            defaultValue: "Cannot start {{id}}: waiting for {{deps}} to finish first.",
          }),
        );
        return;
      }
      await handleAction(card.id, "start");
      return;
    }

    if (card.status === "ready" && targetCol === "todo") {
      await handleAction(card.id, "pause");
      return;
    }

    if (TERMINAL_OR_DONE_STATUSES.has(card.status)) {
      if (targetCol === "ready") {
        await handleAction(card.id, "retry");
        return;
      }
      if (targetCol === "todo") {
        setActingCardId(card.id);
        try {
          await updateKanbanCard(token, card.id, { status: "todo" });
          await loadBoard(true);
        } catch (err) {
          setError(err instanceof Error ? err.message : t("kanban.actionFailed", { defaultValue: "Action failed." }));
        } finally {
          setActingCardId(null);
        }
      }
    }
  };

  const beginEdit = (card: KanbanCard) => {
    setEditTitle(card.title);
    setEditDescription(card.description);
    setEditPriority(String(card.priority));
    setEditResources(card.resources.join(", "));
    setEditDependsOn(card.depends_on.join(", "));
    setEditing(true);
  };

  const handleSaveEdit = async (event: FormEvent) => {
    event.preventDefault();
    if (!selectedCard || savingEdit || !editTitle.trim()) return;
    const token = getToken();
    if (!token) return;
    setSavingEdit(true);
    setError(null);
    try {
      const parsedPriority = Number.parseInt(editPriority.trim() || "0", 10);
      await updateKanbanCard(token, selectedCard.id, {
        title: editTitle.trim(),
        description: editDescription.trim(),
        priority: Number.isFinite(parsedPriority) ? parsedPriority : 0,
        resources: parseTagList(editResources),
        depends_on: parseTagList(editDependsOn),
      });
      setEditing(false);
      await loadBoard(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("kanban.actionFailed", { defaultValue: "Action failed." }));
    } finally {
      setSavingEdit(false);
    }
  };

  const handleCopyResult = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedResult(true);
      window.setTimeout(() => setCopiedResult(false), 1800);
    } catch {
      // Clipboard may be unavailable in insecure contexts.
    }
  };

  const cardsByColumn = useMemo(() => {
    const grouped = new Map<KanbanColumnId, KanbanCard[]>();
    for (const col of COLUMNS) {
      grouped.set(col.id, []);
    }
    for (const card of cards) {
      const target = COLUMNS.find((col) => col.statuses.includes(card.status));
      if (target) {
        grouped.get(target.id)?.push(card);
      }
    }
    return grouped;
  }, [cards]);

  const draggingCard = draggingCardId ? cardsById.get(draggingCardId) : undefined;

  return (
    <div className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-background">
      <style>{`
        @keyframes nanobotKanbanFreshCard {
          0% {
            box-shadow: 0 0 0 3px rgba(16, 185, 129, 0.45);
            background-color: rgba(16, 185, 129, 0.16);
          }
          70% {
            box-shadow: 0 0 0 2px rgba(16, 185, 129, 0.25);
            background-color: rgba(16, 185, 129, 0.08);
          }
          100% {
            box-shadow: 0 0 0 0 rgba(16, 185, 129, 0);
          }
        }
        @media (prefers-reduced-motion: reduce) {
          .nanobot-fresh-card { animation: none !important; }
        }
      `}</style>
      <div className="mx-auto flex h-full min-h-0 w-full max-w-[1600px] flex-col px-4 py-6 sm:px-6">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Columns2 className="h-5 w-5 text-foreground/80" aria-hidden />
            <div>
              <h1 className="text-lg font-semibold tracking-tight text-foreground">
                {t("kanban.title", { defaultValue: "Kanban Board" })}
              </h1>
              <p className="text-xs text-muted-foreground">
                {t("kanban.subtitle", { defaultValue: "Track backlog, ready queue, running workers, and approvals." })}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {enabled ? (
              <Button
                type="button"
                variant={paused ? "default" : "outline"}
                size="sm"
                onClick={() => void handleBoardAction(paused ? "resume" : "pause")}
                disabled={boardActing}
                className={cn(
                  paused
                    ? "bg-emerald-600 text-white hover:bg-emerald-700"
                    : "border-amber-500/50 text-amber-600 hover:bg-amber-500/10 dark:text-amber-400",
                )}
              >
                {paused ? (
                  <>
                    <PlayCircle className="mr-1.5 h-3.5 w-3.5" />
                    {t("kanban.board.resume", { defaultValue: "Resume dispatcher" })}
                  </>
                ) : (
                  <>
                    <PauseCircle className="mr-1.5 h-3.5 w-3.5" />
                    {t("kanban.board.pause", { defaultValue: "Pause dispatcher" })}
                  </>
                )}
              </Button>
            ) : null}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void loadBoard(true)}
              disabled={refreshing}
            >
              <RefreshCw className={cn("mr-1.5 h-3.5 w-3.5", refreshing && "animate-spin")} />
              {t("kanban.refresh", { defaultValue: "Refresh" })}
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={openNewCardModal}
              disabled={!enabled}
            >
              <Plus className="mr-1.5 h-3.5 w-3.5" />
              {t("kanban.newCard", { defaultValue: "New card" })}
            </Button>
          </div>
        </div>

        {!enabled ? (
          <div
            role="status"
            className="mb-4 rounded-xl border border-border bg-muted/40 px-4 py-3 text-sm text-muted-foreground"
          >
            {t("kanban.disabledNotice", {
              defaultValue: "Kanban board is disabled in configuration (agents.defaults.kanban.enabled).",
            })}
          </div>
        ) : null}

        {enabled && paused ? (
          <div
            role="status"
            className="mb-4 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-sm text-amber-700 dark:text-amber-300"
          >
            {t("kanban.board.pausedNotice", {
              defaultValue: "Dispatcher is paused: cards in Ready will wait until you resume.",
            })}
          </div>
        ) : null}

        {error ? (
          <div
            role="alert"
            className="mb-4 flex items-center justify-between gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-2.5 text-sm text-destructive"
          >
            <span>{error}</span>
            <button type="button" onClick={() => setError(null)} className="opacity-70 hover:opacity-100">
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : null}

        {loading && cards.length === 0 ? (
          <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
            {t("kanban.loading", { defaultValue: "Loading Kanban board..." })}
          </div>
        ) : (
          <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-y-auto pb-4 md:grid-cols-2 xl:grid-cols-5">
            {COLUMNS.map((col) => {
              const colCards = cardsByColumn.get(col.id) ?? [];
              const droppable = canDropInColumn(draggingCard, col.id);
              const isDragTarget = dragOverCol === col.id && droppable;

              return (
                <section
                  key={col.id}
                  data-kanban-column={col.id}
                  onDragOver={(e: DragEvent<HTMLElement>) => {
                    if (!droppable) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    if (dragOverCol !== col.id) {
                      setDragOverCol(col.id);
                    }
                  }}
                  onDragLeave={(e: DragEvent<HTMLElement>) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                      if (dragOverCol === col.id) setDragOverCol(null);
                    }
                  }}
                  onDrop={(e: DragEvent<HTMLElement>) => {
                    e.preventDefault();
                    const droppedId = e.dataTransfer.getData("text/plain") || draggingCardId;
                    if (droppedId) {
                      void handleDropOnColumn(col.id, droppedId);
                    }
                  }}
                  className={cn(
                    "flex min-h-[16rem] flex-col rounded-2xl border border-border bg-muted/25 p-3 transition-all",
                    col.borderClass,
                    isDragTarget && col.dropRingClass,
                    draggingCard && droppable && !isDragTarget && "border-dashed border-foreground/30",
                  )}
                >
                  <header className="mb-3 flex items-center justify-between px-1">
                    <div className="flex items-center gap-2">
                      <span
                        className={cn(
                          "h-2 w-2 rounded-full",
                          col.dotClass,
                          col.id === "in_progress" && colCards.length > 0 && "animate-pulse",
                        )}
                      />
                      <h2 className="text-xs font-semibold uppercase tracking-wide text-foreground/80">
                        {t(col.titleKey, { defaultValue: col.defaultTitle })}
                      </h2>
                    </div>
                    <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                      {colCards.length}
                    </span>
                  </header>
                  <div className="flex flex-1 flex-col gap-2.5 overflow-y-auto pr-0.5">
                    {colCards.length === 0 ? (
                      <p className="rounded-xl border border-dashed border-border/70 px-3 py-6 text-center text-xs text-muted-foreground">
                        {t("kanban.emptyColumn", { defaultValue: "No cards" })}
                      </p>
                    ) : (
                      colCards.map((card) => {
                        const busy = actingCardId === card.id;
                        const blockers = blockingDepsOf(card);
                        const blocked = blockers.length > 0;
                        const children = subtasksByParentId.get(card.id) ?? [];
                        const doneChildren = children.filter((c) => c.status === "done").length;
                        const unlocks = dependentsById.get(card.id) ?? [];
                        const parent = card.parent_id ? cardsById.get(card.parent_id) : undefined;
                        const isDraggable = DRAGGABLE_STATUSES.has(card.status);
                        const decomposing = activeDecomposeTargets.has(card.id) || optimisticDecomposing.has(card.id);
                        const isFresh = freshCardIds.has(card.id);
                        const canCancel =
                          card.status === "todo"
                          || card.status === "ready"
                          || card.status === "in_progress"
                          || card.status === "waiting_approval";

                        return (
                          <article
                            key={card.id}
                            data-kanban-card={card.id}
                            data-kanban-fresh={isFresh ? "true" : undefined}
                            draggable={isDraggable}
                            onDragStart={(e: DragEvent<HTMLElement>) => {
                              if (!isDraggable) return;
                              e.dataTransfer.setData("text/plain", card.id);
                              e.dataTransfer.effectAllowed = "move";
                              setDraggingCardId(card.id);
                            }}
                            onDragEnd={() => {
                              setDraggingCardId(null);
                              setDragOverCol(null);
                            }}
                            style={isFresh ? { animation: "nanobotKanbanFreshCard 4s ease-out 1" } : undefined}
                            className={cn(
                              "flex flex-col gap-2 rounded-xl border border-border bg-card p-3 shadow-sm transition-all hover:border-foreground/25",
                              isDraggable && "cursor-grab active:cursor-grabbing",
                              decomposing && "border-violet-500/60 ring-1 ring-violet-500/30",
                              isFresh && "nanobot-fresh-card border-emerald-500/70 bg-emerald-500/10 ring-2 ring-emerald-500/35 shadow-md",
                              draggingCardId === card.id && "opacity-50",
                            )}
                          >
                            <div
                              role="button"
                              tabIndex={0}
                              onClick={() => openDetailModal(card.id, "overview")}
                              onKeyDown={(e) => {
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault();
                                  openDetailModal(card.id, "overview");
                                }
                              }}
                              className="flex cursor-pointer flex-col gap-1.5 text-left outline-none"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <div className="flex items-center gap-1.5">
                                  <span className="font-mono text-xs font-medium text-muted-foreground">
                                    {card.id}
                                  </span>
                                  {isFresh ? (
                                    <span className="rounded-full bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                                      {t("kanban.newBadge", { defaultValue: "New" })}
                                    </span>
                                  ) : null}
                                </div>
                                <span className={cn("rounded-full px-2 py-0.5 text-[11px] font-medium", STATUS_BADGE_CLASS[card.status])}>
                                  {t(`kanban.status.${card.status}`, { defaultValue: card.status })}
                                </span>
                              </div>

                              {parent ? (
                                <span className="truncate text-[11px] text-muted-foreground">
                                  ↑ {parent.id}: {parent.title}
                                </span>
                              ) : null}

                              <h3 className="text-sm font-medium leading-snug text-foreground">
                                {card.title}
                              </h3>

                              {card.description ? (
                                <p className="line-clamp-3 whitespace-pre-wrap text-xs text-muted-foreground">
                                  {card.description}
                                </p>
                              ) : null}

                              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                                {card.priority !== 0 ? (
                                  <span className="rounded bg-muted px-1.5 py-0.5 text-muted-foreground">
                                    P{card.priority}
                                  </span>
                                ) : null}
                                {card.resources.map((res) => (
                                  <span key={res} className="rounded bg-primary/10 px-1.5 py-0.5 text-primary">
                                    {res}
                                  </span>
                                ))}
                                {card.depends_on.map((dep) => (
                                  <span
                                    key={dep}
                                    title={t("kanban.dependsOnTooltip", { id: dep, defaultValue: "Waits for {{id}}" })}
                                    className="rounded bg-amber-500/10 px-1.5 py-0.5 font-mono text-amber-700 dark:text-amber-300"
                                  >
                                    ← {dep}
                                  </span>
                                ))}
                                {children.length > 0 ? (
                                  <span
                                    title={t("kanban.subtasksTooltip", { count: children.length, defaultValue: "Subtasks: {{count}}" })}
                                    className="rounded bg-violet-500/10 px-1.5 py-0.5 font-mono text-violet-700 dark:text-violet-300"
                                  >
                                    {doneChildren}/{children.length}
                                  </span>
                                ) : unlocks.length > 0 ? (
                                  <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-muted-foreground">
                                    → {unlocks.length}
                                  </span>
                                ) : null}
                                <span
                                  title={t("kanban.attemptsTooltip", {
                                    count: card.attempts,
                                    max: card.max_attempts,
                                    defaultValue: "Worker attempts used / max attempts",
                                  })}
                                  className="ml-auto text-muted-foreground"
                                >
                                  {t("kanban.attempts", {
                                    count: card.attempts,
                                    max: card.max_attempts,
                                    defaultValue: "Attempts: {{count}}/{{max}}",
                                  })}
                                </span>
                              </div>

                              {card.result_summary ? (
                                <div className="rounded-lg bg-muted/40 p-2 text-xs text-foreground/90">
                                  <p className="line-clamp-3 whitespace-pre-wrap">{card.result_summary}</p>
                                  <span className="mt-1 inline-block text-[11px] font-medium text-primary">
                                    {t("kanban.openDetails", { defaultValue: "Open details" })}
                                  </span>
                                </div>
                              ) : card.status === "done" ? (
                                <span className="text-[11px] font-medium text-primary">
                                  {t("kanban.openDetails", { defaultValue: "Open details" })}
                                </span>
                              ) : null}

                              {decomposing ? (
                                <div
                                  data-testid="kanban-decompose-anim"
                                  className="flex items-center gap-2.5 rounded-lg border border-violet-500/30 bg-violet-500/10 px-2.5 py-2 text-xs font-medium text-violet-700 dark:text-violet-300"
                                >
                                  <DecomposeSplitAnimation />
                                  <span>
                                    {t("kanban.decomposing", {
                                      defaultValue: "Splitting into subtasks...",
                                    })}
                                  </span>
                                </div>
                              ) : null}

                              {card.error ? (
                                <p className="line-clamp-3 rounded-lg bg-destructive/10 p-2 text-xs text-destructive whitespace-pre-wrap">
                                  {card.error}
                                </p>
                              ) : null}
                            </div>

                            {card.status === "waiting_approval" ? (
                              <div className="mt-1 flex flex-col gap-2 border-t border-border/60 pt-2">
                                <Input
                                  value={approvalNotes[card.id] ?? ""}
                                  onChange={(e) =>
                                    setApprovalNotes((prev) => ({
                                      ...prev,
                                      [card.id]: e.target.value,
                                    }))
                                  }
                                  placeholder={t("kanban.approvalNotePlaceholder", {
                                    defaultValue: "Optional approval or rejection note",
                                  })}
                                  className="h-8 text-xs"
                                />
                                <div className="flex flex-wrap gap-1.5">
                                  <Button
                                    type="button"
                                    size="sm"
                                    disabled={busy}
                                    onClick={() => void handleAction(card.id, "approve", { resume: true })}
                                    className="h-7 bg-emerald-600 px-2.5 text-xs text-white hover:bg-emerald-700"
                                  >
                                    <Check className="mr-1 h-3 w-3" />
                                    {t("kanban.actions.approve", { defaultValue: "Approve & resume" })}
                                  </Button>
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    disabled={busy}
                                    onClick={() => void handleAction(card.id, "approve", { resume: false })}
                                    className="h-7 border-emerald-500/40 px-2.5 text-xs text-emerald-700 hover:bg-emerald-500/10 dark:text-emerald-300"
                                  >
                                    <Check className="mr-1 h-3 w-3" />
                                    {t("kanban.actions.approveFinish", { defaultValue: "Approve & finish" })}
                                  </Button>
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    disabled={busy}
                                    onClick={() => void handleAction(card.id, "reject")}
                                    className="h-7 border-destructive/40 px-2.5 text-xs text-destructive hover:bg-destructive/10"
                                  >
                                    <X className="mr-1 h-3 w-3" />
                                    {t("kanban.actions.reject", { defaultValue: "Reject" })}
                                  </Button>
                                </div>
                              </div>
                            ) : (
                              <div className="mt-1 flex flex-wrap items-center gap-1 border-t border-border/60 pt-2">
                                {card.status === "todo" ? (
                                  <>
                                    {blocked ? (
                                      <span
                                        title={t("kanban.blockedByDependencies", {
                                          defaultValue: "Waiting for upstream dependencies to finish",
                                        })}
                                        className="rounded-md bg-amber-500/15 px-2 py-1 text-[11px] font-medium text-amber-700 dark:text-amber-300"
                                      >
                                        {t("kanban.waitingFor", {
                                          deps: blockers.join(", "),
                                          defaultValue: "Waiting: {{deps}}",
                                        })}
                                      </span>
                                    ) : (
                                      <Button
                                        type="button"
                                        size="sm"
                                        disabled={busy}
                                        onClick={() => void handleAction(card.id, "start")}
                                        className="h-7 bg-emerald-600 px-2 text-xs text-white hover:bg-emerald-700"
                                      >
                                        <PlayCircle className="mr-1 h-3 w-3" />
                                        {t("kanban.actions.start", { defaultValue: "Start" })}
                                      </Button>
                                    )}
                                    <Button
                                      type="button"
                                      variant="outline"
                                      size="sm"
                                      disabled={busy || decomposing}
                                      onClick={() => void handleAction(card.id, "decompose")}
                                      className="h-7 border-violet-500/40 px-2 text-xs text-violet-700 hover:bg-violet-500/10 dark:text-violet-300"
                                    >
                                      {decomposing ? (
                                        <>
                                          <DecomposeSplitAnimation compact />
                                          <span className="ml-1.5">
                                            {t("kanban.decomposingShort", { defaultValue: "Splitting..." })}
                                          </span>
                                        </>
                                      ) : (
                                        <>
                                          <Sparkles className="mr-1 h-3 w-3" />
                                          {t("kanban.actions.decompose", { defaultValue: "Decompose" })}
                                        </>
                                      )}
                                    </Button>
                                  </>
                                ) : null}

                                {card.status === "ready" ? (
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    disabled={busy}
                                    onClick={() => void handleAction(card.id, "pause")}
                                    className="h-7 border-slate-400/50 px-2 text-xs text-muted-foreground hover:text-foreground"
                                  >
                                    <PauseCircle className="mr-1 h-3 w-3" />
                                    {t("kanban.actions.moveToBacklog", { defaultValue: "Backlog" })}
                                  </Button>
                                ) : null}

                                {TERMINAL_OR_DONE_STATUSES.has(card.status) ? (
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    disabled={busy}
                                    onClick={() => void handleAction(card.id, "retry")}
                                    className="h-7 border-sky-500/40 px-2 text-xs text-sky-700 hover:bg-sky-500/10 dark:text-sky-300"
                                  >
                                    <RotateCcw className="mr-1 h-3 w-3" />
                                    {t("kanban.actions.retry", { defaultValue: "Retry" })}
                                  </Button>
                                ) : null}

                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  disabled={busy}
                                  onClick={() => openSubtaskModal(card)}
                                  className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                                >
                                  <Plus className="mr-1 h-3 w-3" />
                                  {t("kanban.actions.addSubtask", { defaultValue: "Subtask" })}
                                </Button>

                                {card.status === "in_progress" || TERMINAL_OR_DONE_STATUSES.has(card.status) ? (
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => openDetailModal(card.id, "log")}
                                    className="h-7 px-2 text-xs text-sky-700 hover:bg-sky-500/10 dark:text-sky-300"
                                  >
                                    <MessageSquare className="mr-1 h-3 w-3" />
                                    {t("kanban.actions.openLog", { defaultValue: "Log" })}
                                  </Button>
                                ) : null}

                                {canCancel ? (
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    disabled={busy}
                                    onClick={() => void handleAction(card.id, "cancel")}
                                    className="ml-auto h-7 border-destructive/30 px-2 text-xs text-destructive hover:bg-destructive/10"
                                  >
                                    {t("kanban.actions.cancel", { defaultValue: "Cancel" })}
                                  </Button>
                                ) : null}
                              </div>
                            )}
                          </article>
                        );
                      })
                    )}
                  </div>
                </section>
              );
            })}
          </div>
        )}
      </div>

      {showCreate ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={
            parentCard
              ? t("kanban.form.subtaskTitle", { defaultValue: "New subtask" })
              : t("kanban.form.createTitle", { defaultValue: "New Kanban card" })
          }
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={resetCreateForm}
        >
          <form
            onSubmit={handleCreate}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-xl space-y-3 rounded-2xl border border-border bg-card p-5 shadow-xl"
          >
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-base font-semibold text-foreground">
                {parentCard
                  ? t("kanban.form.subtaskTitle", { defaultValue: "New subtask" })
                  : t("kanban.form.createTitle", { defaultValue: "New Kanban card" })}
              </h2>
              <Button type="button" variant="ghost" size="sm" onClick={resetCreateForm}>
                <X className="h-4 w-4" />
              </Button>
            </div>

            {parentCard ? (
              <div className="flex items-center justify-between rounded-lg bg-violet-500/10 px-3 py-1.5 text-xs text-violet-700 dark:text-violet-300">
                <span>
                  {t("kanban.form.subtaskOf", {
                    id: parentCard.id,
                    title: parentCard.title,
                    defaultValue: "Subtask of {{id}}: {{title}}",
                  })}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setParentCard(null);
                    setDependsOnText("");
                  }}
                  className="opacity-70 hover:opacity-100"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            ) : null}

            <div className="grid gap-3 sm:grid-cols-6">
              <div className="sm:col-span-4">
                <label className="mb-1 block text-xs font-medium text-foreground/80" htmlFor="kanban-title">
                  {t("kanban.form.title", { defaultValue: "Title" })}
                </label>
                <Input
                  id="kanban-title"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder={t("kanban.form.titlePlaceholder", { defaultValue: "What needs to be done?" })}
                  required
                  autoFocus
                />
              </div>
              <div className="sm:col-span-2">
                <label className="mb-1 block text-xs font-medium text-foreground/80" htmlFor="kanban-priority">
                  {t("kanban.form.priority", { defaultValue: "Priority" })}
                </label>
                <Input
                  id="kanban-priority"
                  type="number"
                  value={priority}
                  onChange={(e) => setPriority(e.target.value)}
                />
              </div>
            </div>
            <div>
              <span className="mb-1 block text-xs font-medium text-foreground/80">
                {t("kanban.form.startMode", { defaultValue: "Initial queue" })}
              </span>
              <div role="radiogroup" aria-label={t("kanban.form.startMode", { defaultValue: "Initial queue" })} className="grid grid-cols-2 gap-1.5 rounded-lg border border-border bg-muted/30 p-1">
                <button
                  type="button"
                  role="radio"
                  aria-checked={startMode === "todo"}
                  onClick={() => setStartMode("todo")}
                  className={cn(
                    "rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
                    startMode === "todo"
                      ? "bg-background text-foreground shadow-sm ring-1 ring-border"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {t("kanban.form.startModeTodo", { defaultValue: "Save to Backlog" })}
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={startMode === "ready"}
                  onClick={() => setStartMode("ready")}
                  className={cn(
                    "rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
                    startMode === "ready"
                      ? "bg-emerald-600 text-white shadow-sm"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {t("kanban.form.startModeReady", { defaultValue: "Queue in Ready now" })}
                </button>
              </div>
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-foreground/80" htmlFor="kanban-description">
                {t("kanban.form.description", { defaultValue: "Description" })}
              </label>
              <Textarea
                id="kanban-description"
                rows={3}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={t("kanban.form.descriptionPlaceholder", { defaultValue: "Details, acceptance criteria, or context" })}
              />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-medium text-foreground/80" htmlFor="kanban-resources">
                  {t("kanban.form.resources", { defaultValue: "Exclusive resources (comma-separated)" })}
                </label>
                <Input
                  id="kanban-resources"
                  value={resourcesText}
                  onChange={(e) => setResourcesText(e.target.value)}
                  placeholder="browser, n8n"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-foreground/80" htmlFor="kanban-depends">
                  {t("kanban.form.dependsOn", { defaultValue: "Depends on card IDs (comma-separated)" })}
                </label>
                <Input
                  id="kanban-depends"
                  value={dependsOnText}
                  onChange={(e) => setDependsOnText(e.target.value)}
                  placeholder="K-0001"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="ghost" size="sm" onClick={resetCreateForm}>
                {t("kanban.actions.cancel", { defaultValue: "Cancel" })}
              </Button>
              <Button type="submit" size="sm" disabled={submitting || !title.trim()}>
                {t("kanban.form.create", { defaultValue: "Create card" })}
              </Button>
            </div>
          </form>
        </div>
      ) : null}

      {selectedCard ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={selectedCard.title}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={() => setSelectedCardId(null)}
        >
          <div
            className="flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-border bg-card shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <header className="flex items-start justify-between gap-3 border-b border-border px-5 py-4">
              <div className="min-w-0 flex-1">
                {selectedCard.parent_id ? (
                  <button
                    type="button"
                    onClick={() => setSelectedCardId(selectedCard.parent_id)}
                    className="mb-1 inline-flex items-center gap-1 rounded bg-violet-500/10 px-2 py-0.5 text-[11px] font-medium text-violet-700 hover:bg-violet-500/20 dark:text-violet-300"
                  >
                    ↑ {t("kanban.detail.parentBreadcrumb", {
                      id: selectedCard.parent_id,
                      title: cardsById.get(selectedCard.parent_id)?.title ?? "",
                      defaultValue: "Parent: {{id}}",
                    })}
                  </button>
                ) : null}
                <div className="mb-1 flex flex-wrap items-center gap-2">
                  <span className="font-mono text-xs font-semibold text-muted-foreground">
                    {selectedCard.id}
                  </span>
                  <span className={cn("rounded-full px-2 py-0.5 text-[11px] font-medium", STATUS_BADGE_CLASS[selectedCard.status])}>
                    {t(`kanban.status.${selectedCard.status}`, { defaultValue: selectedCard.status })}
                  </span>
                  <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                    P{selectedCard.priority}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {t("kanban.attempts", {
                      count: selectedCard.attempts,
                      max: selectedCard.max_attempts,
                      defaultValue: "Attempts: {{count}}/{{max}}",
                    })}
                  </span>
                </div>
                <h2 className="text-base font-semibold text-foreground">{selectedCard.title}</h2>
              </div>
              <div className="flex items-center gap-1">
                {selectedCard.status !== "in_progress" && !editing && detailTab === "overview" ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => beginEdit(selectedCard)}
                    aria-label={t("kanban.detail.edit", { defaultValue: "Edit card" })}
                  >
                    <EditIcon className="h-4 w-4" />
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setSelectedCardId(null)}
                  aria-label={t("kanban.detail.close", { defaultValue: "Close" })}
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>
            </header>

            <div className="flex gap-1 border-b border-border px-5 pt-2">
              <button
                type="button"
                onClick={() => setDetailTab("overview")}
                className={cn(
                  "border-b-2 px-3 py-1.5 text-xs font-medium transition-colors",
                  detailTab === "overview"
                    ? "border-primary text-foreground"
                    : "border-transparent text-muted-foreground hover:text-foreground",
                )}
              >
                {t("kanban.detail.tabs.overview", { defaultValue: "Overview" })}
              </button>
              <button
                type="button"
                onClick={() => setDetailTab("log")}
                className={cn(
                  "border-b-2 px-3 py-1.5 text-xs font-medium transition-colors",
                  detailTab === "log"
                    ? "border-primary text-foreground"
                    : "border-transparent text-muted-foreground hover:text-foreground",
                )}
              >
                {t("kanban.detail.tabs.log", { defaultValue: "Worker log" })}
              </button>
            </div>

            {detailTab === "log" ? (
              <div className="flex-1 space-y-3 overflow-y-auto px-5 py-4">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-xs text-muted-foreground">{selectedCard.session_key}</span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={transcriptLoading}
                    onClick={() => void loadTranscript(selectedCard.id)}
                    className="h-7 px-2 text-xs"
                  >
                    <RefreshCw className={cn("mr-1 h-3 w-3", transcriptLoading && "animate-spin")} />
                    {t("kanban.refresh", { defaultValue: "Refresh" })}
                  </Button>
                </div>

                {transcriptError ? (
                  <p className="rounded-xl bg-destructive/10 p-3 text-xs text-destructive">
                    {transcriptError}
                  </p>
                ) : null}

                {transcriptLoading && transcriptMessages.length === 0 ? (
                  <p className="py-6 text-center text-xs text-muted-foreground">
                    {t("kanban.detail.logLoading", { defaultValue: "Loading worker transcript..." })}
                  </p>
                ) : transcriptMessages.length === 0 ? (
                  <p className="rounded-xl border border-dashed border-border/70 px-3 py-6 text-center text-xs text-muted-foreground">
                    {t("kanban.detail.logEmpty", {
                      defaultValue: "No messages recorded yet for this worker session.",
                    })}
                  </p>
                ) : (
                  <div className="space-y-2.5">
                    {transcriptMessages.map((msg, idx) => (
                      <div
                        key={idx}
                        className={cn(
                          "rounded-xl border border-border p-3 text-xs",
                          msg.role === "assistant" ? "bg-muted/30" : msg.role === "tool" ? "bg-muted/15 font-mono" : "bg-card",
                        )}
                      >
                        <div className="mb-1 flex items-center justify-between gap-2">
                          <span className="font-semibold uppercase tracking-wide text-muted-foreground">
                            {msg.role}{msg.name ? ` (${msg.name})` : ""}
                          </span>
                          {msg.timestamp ? (
                            <span className="text-[11px] text-muted-foreground">
                              {formatTimestamp(msg.timestamp)}
                            </span>
                          ) : null}
                        </div>
                        {msg.content ? (
                          <pre className="whitespace-pre-wrap font-sans text-foreground/90">{msg.content}</pre>
                        ) : null}
                        {msg.tool_calls && msg.tool_calls.length > 0 ? (
                          <div className="mt-2 space-y-1">
                            {msg.tool_calls.map((tc, tcIdx) => (
                              <div key={tcIdx} className="rounded bg-sky-500/10 px-2 py-1 font-mono text-[11px] text-sky-700 dark:text-sky-300">
                                {tc.name}({tc.arguments})
                              </div>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
                {activeDecomposeTargets.has(selectedCard.id) || optimisticDecomposing.has(selectedCard.id) ? (
                  <div className="flex items-center gap-2.5 rounded-xl border border-violet-500/30 bg-violet-500/10 px-3 py-2 text-xs font-medium text-violet-700 dark:text-violet-300">
                    <DecomposeSplitAnimation />
                    <span>
                      {t("kanban.decomposing", { defaultValue: "Splitting into subtasks..." })}
                    </span>
                  </div>
                ) : null}
                {editing ? (
                  <form onSubmit={handleSaveEdit} className="space-y-3 rounded-xl border border-border bg-muted/20 p-3">
                    <div className="grid gap-3 sm:grid-cols-4">
                      <div className="sm:col-span-3">
                        <label className="mb-1 block text-xs font-medium text-foreground/80" htmlFor="kanban-edit-title">
                          {t("kanban.form.title", { defaultValue: "Title" })}
                        </label>
                        <Input
                          id="kanban-edit-title"
                          value={editTitle}
                          onChange={(e) => setEditTitle(e.target.value)}
                          required
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-xs font-medium text-foreground/80" htmlFor="kanban-edit-priority">
                          {t("kanban.form.priority", { defaultValue: "Priority" })}
                        </label>
                        <Input
                          id="kanban-edit-priority"
                          type="number"
                          value={editPriority}
                          onChange={(e) => setEditPriority(e.target.value)}
                        />
                      </div>
                    </div>
                    <div>
                      <label className="mb-1 block text-xs font-medium text-foreground/80" htmlFor="kanban-edit-desc">
                        {t("kanban.form.description", { defaultValue: "Description" })}
                      </label>
                      <Textarea
                        id="kanban-edit-desc"
                        rows={3}
                        value={editDescription}
                        onChange={(e) => setEditDescription(e.target.value)}
                      />
                    </div>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div>
                        <label className="mb-1 block text-xs font-medium text-foreground/80" htmlFor="kanban-edit-res">
                          {t("kanban.form.resources", { defaultValue: "Exclusive resources (comma-separated)" })}
                        </label>
                        <Input
                          id="kanban-edit-res"
                          value={editResources}
                          onChange={(e) => setEditResources(e.target.value)}
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-xs font-medium text-foreground/80" htmlFor="kanban-edit-deps">
                          {t("kanban.form.dependsOn", { defaultValue: "Depends on card IDs (comma-separated)" })}
                        </label>
                        <Input
                          id="kanban-edit-deps"
                          value={editDependsOn}
                          onChange={(e) => setEditDependsOn(e.target.value)}
                        />
                      </div>
                    </div>
                    <div className="flex justify-end gap-2">
                      <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(false)}>
                        {t("kanban.actions.cancel", { defaultValue: "Cancel" })}
                      </Button>
                      <Button type="submit" size="sm" disabled={savingEdit || !editTitle.trim()}>
                        {t("kanban.detail.save", { defaultValue: "Save changes" })}
                      </Button>
                    </div>
                  </form>
                ) : (
                  <div>
                    <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      {t("kanban.detail.description", { defaultValue: "Description" })}
                    </h3>
                    <p className="whitespace-pre-wrap text-sm text-foreground/90">
                      {selectedCard.description || t("kanban.detail.noDescription", { defaultValue: "No description." })}
                    </p>
                  </div>
                )}

                <div>
                  <div className="mb-1 flex items-center justify-between">
                    <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      {t("kanban.detail.result", { defaultValue: "Result" })}
                    </h3>
                    {selectedCard.result_summary ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => void handleCopyResult(selectedCard.result_summary)}
                        className="h-6 px-2 text-xs text-muted-foreground"
                      >
                        <Copy className="mr-1 h-3 w-3" />
                        {copiedResult
                          ? t("kanban.detail.copied", { defaultValue: "Copied" })
                          : t("kanban.detail.copy", { defaultValue: "Copy" })}
                      </Button>
                    ) : null}
                  </div>
                  {selectedCard.result_summary ? (
                    <pre className="max-h-64 overflow-y-auto whitespace-pre-wrap rounded-xl bg-muted/40 p-3 font-sans text-sm text-foreground">
                      {selectedCard.result_summary}
                    </pre>
                  ) : (
                    <p className="rounded-xl border border-dashed border-border/70 px-3 py-2.5 text-xs text-muted-foreground">
                      {selectedCard.status === "done"
                        ? t("kanban.detail.noResultHint", {
                          defaultValue: "No text summary stored on this card. Open the Worker log tab to view the full transcript.",
                        })
                        : t("kanban.detail.pendingResult", { defaultValue: "No result yet." })}
                    </p>
                  )}
                </div>

                {selectedCard.artifacts.length > 0 ? (
                  <div>
                    <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      {t("kanban.detail.artifacts", { defaultValue: "Artifacts" })}
                    </h3>
                    <ul className="space-y-1">
                      {selectedCard.artifacts.map((art) => (
                        <li key={art} className="rounded bg-muted/40 px-2.5 py-1 font-mono text-xs text-foreground">
                          {art}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}

                {selectedCard.approval_note ? (
                  <div>
                    <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      {t("kanban.detail.approvalNote", { defaultValue: "Approval note" })}
                    </h3>
                    <p className="rounded-xl bg-muted/40 px-3 py-2 text-xs text-foreground">
                      {selectedCard.approval_note}
                    </p>
                  </div>
                ) : null}

                {selectedCard.error ? (
                  <div>
                    <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-destructive">
                      {t("kanban.detail.error", { defaultValue: "Error" })}
                    </h3>
                    <p className="whitespace-pre-wrap rounded-xl bg-destructive/10 p-3 text-xs text-destructive">
                      {selectedCard.error}
                    </p>
                  </div>
                ) : null}

                <div>
                  <div className="mb-1.5 flex items-center justify-between">
                    <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      {t("kanban.detail.subtasksTitle", { defaultValue: "Subtasks" })}
                    </h3>
                    {(subtasksByParentId.get(selectedCard.id) ?? []).length > 0 ? (
                      <span className="text-xs text-muted-foreground">
                        {t("kanban.detail.subtasksProgress", {
                          done: (subtasksByParentId.get(selectedCard.id) ?? []).filter((c) => c.status === "done").length,
                          total: (subtasksByParentId.get(selectedCard.id) ?? []).length,
                          defaultValue: "{{done}}/{{total}} done",
                        })}
                      </span>
                    ) : null}
                  </div>
                  {(subtasksByParentId.get(selectedCard.id) ?? []).length === 0 ? (
                    <p className="text-xs text-muted-foreground">-</p>
                  ) : (
                    <div className="space-y-1.5">
                      {(subtasksByParentId.get(selectedCard.id) ?? []).map((sub) => {
                        const subBlockers = blockingDepsOf(sub);
                        return (
                          <div
                            key={sub.id}
                            className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/25 px-2.5 py-1.5 text-xs"
                          >
                            <button
                              type="button"
                              onClick={() => setSelectedCardId(sub.id)}
                              className="flex min-w-0 flex-1 items-center gap-2 text-left hover:underline"
                            >
                              <span className="font-mono text-muted-foreground">{sub.id}</span>
                              <span className={cn("rounded-full px-1.5 py-0.5 text-[10px] font-medium", STATUS_BADGE_CLASS[sub.status])}>
                                {t(`kanban.status.${sub.status}`, { defaultValue: sub.status })}
                              </span>
                              <span className="truncate text-foreground">{sub.title}</span>
                            </button>
                            {sub.status === "todo" ? (
                              subBlockers.length > 0 ? (
                                <span className="shrink-0 text-[11px] text-amber-700 dark:text-amber-300">
                                  {t("kanban.waitingFor", { deps: subBlockers.join(", "), defaultValue: "Waiting: {{deps}}" })}
                                </span>
                              ) : (
                                <Button
                                  type="button"
                                  size="sm"
                                  disabled={actingCardId === sub.id}
                                  onClick={() => void handleAction(sub.id, "start")}
                                  className="h-6 shrink-0 bg-emerald-600 px-2 text-[11px] text-white hover:bg-emerald-700"
                                >
                                  {t("kanban.actions.start", { defaultValue: "Start" })}
                                </Button>
                              )
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      {t("kanban.detail.waitsFor", { defaultValue: "Waits for (before start)" })}
                    </h3>
                    {selectedCard.depends_on.length === 0 ? (
                      <p className="text-xs text-muted-foreground">-</p>
                    ) : (
                      <div className="flex flex-wrap gap-1.5">
                        {selectedCard.depends_on.map((depId) => {
                          const dep = cardsById.get(depId);
                          return (
                            <button
                              key={depId}
                              type="button"
                              onClick={() => setSelectedCardId(depId)}
                              className="rounded-md border border-border bg-muted/40 px-2 py-1 text-xs hover:bg-muted"
                            >
                              <span className="font-mono">{depId}</span>
                              {dep ? `: ${dep.title}` : ""}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                  <div>
                    <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      {t("kanban.detail.unlocksAfter", { defaultValue: "Starts automatically after this" })}
                    </h3>
                    {(dependentsById.get(selectedCard.id) ?? []).length === 0 ? (
                      <p className="text-xs text-muted-foreground">-</p>
                    ) : (
                      <div className="flex flex-wrap gap-1.5">
                        {(dependentsById.get(selectedCard.id) ?? []).map((child) => (
                          <button
                            key={child.id}
                            type="button"
                            onClick={() => setSelectedCardId(child.id)}
                            className="rounded-md border border-border bg-muted/40 px-2 py-1 text-xs hover:bg-muted"
                          >
                            <span className="font-mono">{child.id}</span>: {child.title}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>

                <div className="flex flex-wrap gap-4 border-t border-border/60 pt-3 text-[11px] text-muted-foreground">
                  <span>
                    {t("kanban.detail.sessionKey", { defaultValue: "Session" })}:{" "}
                    <code className="font-mono">{selectedCard.session_key}</code>
                  </span>
                  <span>
                    {t("kanban.detail.updatedAt", { defaultValue: "Updated" })}:{" "}
                    {formatTimestamp(selectedCard.updated_at)}
                  </span>
                </div>
              </div>
            )}

            <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-5 py-3">
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => setDetailTab(detailTab === "log" ? "overview" : "log")}
                >
                  <MessageSquare className="mr-1.5 h-3.5 w-3.5" />
                  {detailTab === "log"
                    ? t("kanban.detail.tabs.overview", { defaultValue: "Overview" })
                    : t("kanban.actions.openLog", { defaultValue: "Worker log" })}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => openSubtaskModal(selectedCard)}
                >
                  <Plus className="mr-1.5 h-3.5 w-3.5" />
                  {t("kanban.actions.addSubtask", { defaultValue: "Subtask" })}
                </Button>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {selectedCard.status === "todo" ? (
                  <>
                    <Button
                      type="button"
                      size="sm"
                      disabled={actingCardId === selectedCard.id || blockingDepsOf(selectedCard).length > 0}
                      onClick={() => void handleAction(selectedCard.id, "start")}
                      className="bg-emerald-600 text-white hover:bg-emerald-700"
                    >
                      <PlayCircle className="mr-1.5 h-3.5 w-3.5" />
                      {t("kanban.actions.start", { defaultValue: "Start" })}
                    </Button>
                  <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={actingCardId === selectedCard.id || activeDecomposeTargets.has(selectedCard.id) || optimisticDecomposing.has(selectedCard.id)}
                      onClick={() => void handleAction(selectedCard.id, "decompose")}
                      className="border-violet-500/40 text-violet-700 hover:bg-violet-500/10 dark:text-violet-300"
                    >
                      {activeDecomposeTargets.has(selectedCard.id) || optimisticDecomposing.has(selectedCard.id) ? (
                        <>
                          <DecomposeSplitAnimation compact />
                          <span className="ml-1.5">
                            {t("kanban.decomposingShort", { defaultValue: "Splitting..." })}
                          </span>
                        </>
                      ) : (
                        <>
                          <Sparkles className="mr-1.5 h-3.5 w-3.5" />
                          {t("kanban.actions.decompose", { defaultValue: "Decompose" })}
                        </>
                      )}
                    </Button>
                  </>
                ) : null}
                {selectedCard.status === "ready" ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={actingCardId === selectedCard.id}
                    onClick={() => void handleAction(selectedCard.id, "pause")}
                  >
                    <PauseCircle className="mr-1.5 h-3.5 w-3.5" />
                    {t("kanban.actions.moveToBacklog", { defaultValue: "Backlog" })}
                  </Button>
                ) : null}
                {TERMINAL_OR_DONE_STATUSES.has(selectedCard.status) ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={actingCardId === selectedCard.id}
                    onClick={() => void handleAction(selectedCard.id, "retry")}
                    className="border-sky-500/40 text-sky-700 hover:bg-sky-500/10 dark:text-sky-300"
                  >
                    <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
                    {t("kanban.actions.retry", { defaultValue: "Retry" })}
                  </Button>
                ) : null}
              </div>
            </footer>
          </div>
        </div>
      ) : null}
    </div>
  );
}
