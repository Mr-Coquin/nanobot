import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { FilePreviewPanel } from "@/components/FilePreviewPanel";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { IconSearchField } from "@/components/ui/search";
import { Textarea } from "@/components/ui/textarea";
import { ToggleButton } from "@/components/ui/toggle-button";
import { useToast } from "@/components/ui/toast";
import { HoverHint } from "@/components/ui/tooltip";
import { ArrowUp, Download, Eye, File as FileIcon, FolderOpen, MoreHorizontal, UpdateIcon } from "@/icons";
import { ApiError } from "@/lib/api";
import {
  MAX_DOWNLOAD_BYTES,
  MAX_EDIT_BYTES,
  NO_WORKSPACE_FILE_ACTIONS,
  createWorkspaceFolder,
  deleteWorkspaceEntry,
  fetchWorkspaceFileText,
  fetchWorkspaceFiles,
  formatFileSize,
  joinWorkspacePath,
  moveWorkspaceEntry,
  saveWorkspaceFileText,
  searchWorkspaceFiles,
  uploadWorkspaceFile,
  workspaceFileDownloadUrl,
  type WorkspaceFileEntry,
  type WorkspaceFilesPayload,
  type WorkspaceFilesSearchPayload,
} from "@/lib/workspace-files";

export interface FilesPanelProps {
  sessionKey: string;
  token: string;
}

type Translate = (key: string, options?: { name?: string; limit?: string }) => string;

/** One row of the list: a folder to open, or a file to download and preview. */
interface FilesRow {
  key: string;
  path: string;
  label: string;
  kind: "file" | "directory";
  size: number;
  modified: string;
}

/** One upload that met an existing name and waits for the user's decision. */
interface PendingReplace {
  file: File;
  path: string;
}

const SEARCH_DELAY_MS = 250;
// A row keeps its size and date on one meta line, so the date drops its seconds.
const MODIFIED_FORMAT: Intl.DateTimeFormatOptions = {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
};

function entryLabel(entry: WorkspaceFileEntry): string {
  return entry.kind === "directory" ? `${entry.name}/` : entry.name;
}

/** Keep the ends of a deep path readable; the whole path stays in the tooltip. */
function breadcrumbText(path: string, root: string): string {
  if (!path) return root;
  const segments = path.split("/");
  if (segments.length <= 3) return path;
  return `${segments[0]}/…/${segments.slice(-2).join("/")}`;
}

/** The folder a search result lives in, relative to the folder that is open. */
function relativeFolder(entryPath: string, name: string, openPath: string): string {
  const folder = entryPath.slice(0, entryPath.length - name.length).replace(/\/$/, "");
  if (folder === openPath) return "";
  return folder.startsWith(`${openPath}/`) ? folder.slice(openPath.length + 1) : folder;
}

function uploadErrorMessage(error: unknown, name: string, t: Translate): string {
  if (error instanceof ApiError) {
    if (error.status === 409) return t("files.exists", { name });
    if (error.status === 413) return t("files.tooLarge", { name });
  }
  return t("files.uploadFailed");
}

function actionErrorMessage(error: unknown, t: Translate, conflict: "exists" | "changed"): string {
  if (error instanceof ApiError) {
    if (error.status === 403) return t("files.actionDisabled");
    if (error.status === 409) return conflict === "changed" ? t("files.changed") : t("files.actionExists");
    if (error.status === 413 || error.status === 415) {
      return t("files.notEditable", { limit: formatFileSize(MAX_EDIT_BYTES) });
    }
  }
  return t("files.actionFailed");
}

export function FilesPanel({ sessionKey, token }: FilesPanelProps) {
  const { t } = useTranslation();
  const showToast = useToast();
  const inputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const requestRef = useRef(0);
  const searchAbortRef = useRef<AbortController | null>(null);
  const searchRequestRef = useRef(0);
  const [open, setOpen] = useState(false);
  const [path, setPath] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  const [payload, setPayload] = useState<WorkspaceFilesPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [filter, setFilter] = useState("");
  const [deep, setDeep] = useState(false);
  const [search, setSearch] = useState<WorkspaceFilesSearchPayload | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchFailed, setSearchFailed] = useState(false);
  // The file shown in the viewer layered over this panel, if any.
  const [viewerPath, setViewerPath] = useState<string | null>(null);
  // The optional actions, one dialog each: nothing is sent until it is confirmed.
  const [busy, setBusy] = useState(false);
  const [folderOpen, setFolderOpen] = useState(false);
  const [folderName, setFolderName] = useState("");
  const [moveRow, setMoveRow] = useState<FilesRow | null>(null);
  const [moveTarget, setMoveTarget] = useState("");
  const [deleteRow, setDeleteRow] = useState<FilesRow | null>(null);
  // Every upload that met an existing name, asked about one after another.
  const [replaceQueue, setReplaceQueue] = useState<PendingReplace[]>([]);
  // Bumped after an action, so a running search asks the gateway again.
  const [searchNonce, setSearchNonce] = useState(0);
  const [editor, setEditor] = useState<{ path: string; content: string; version: string } | null>(null);
  const [editorDraft, setEditorDraft] = useState("");
  // The folder on screen right now, for callbacks that outlive one render.
  const viewRef = useRef({ path, showHidden });
  viewRef.current = { path, showHidden };

  const report = useCallback((message: string, tone: "error" | "success") => {
    showToast?.({ message, tone, dedupeKey: `files:${tone}:${message}` });
  }, [showToast]);

  const refreshSearch = useCallback(() => setSearchNonce((value) => value + 1), []);

  const load = useCallback(async (nextPath: string, hidden: boolean) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    requestRef.current += 1;
    const requestId = requestRef.current;
    setLoading(true);
    setFailed(false);
    try {
      const listing = await fetchWorkspaceFiles(token, sessionKey, nextPath, hidden, controller.signal);
      // Only the newest request may answer; an older one that resolves late is dropped.
      if (requestRef.current === requestId) setPayload(listing);
    } catch {
      // An aborted request was superseded, or cancelled by closing the panel or
      // switching chats: neither is a failure the user should see.
      if (controller.signal.aborted || requestRef.current !== requestId) return;
      setPayload(null);
      setFailed(true);
      report(t("files.loadFailed"), "error");
    } finally {
      if (requestRef.current === requestId) setLoading(false);
    }
  }, [report, sessionKey, t, token]);

  useEffect(() => {
    if (!open) return;
    void load(path, showHidden);
    return () => abortRef.current?.abort();
  }, [open, path, showHidden, load]);

  const term = filter.trim();
  // The folder filter is instant and local; subfolders are asked of the gateway.
  const deepSearch = deep && term.length > 0;

  useEffect(() => {
    searchAbortRef.current?.abort();
    searchRequestRef.current += 1;
    if (!open || !deepSearch) {
      setSearch(null);
      setSearching(false);
      setSearchFailed(false);
      return;
    }
    const controller = new AbortController();
    searchAbortRef.current = controller;
    const requestId = searchRequestRef.current;
    setSearching(true);
    setSearchFailed(false);
    const timer = window.setTimeout(() => {
      searchWorkspaceFiles(token, sessionKey, path, term, showHidden, controller.signal)
        .then((found) => {
          if (searchRequestRef.current === requestId) setSearch(found);
        })
        .catch(() => {
          if (controller.signal.aborted || searchRequestRef.current !== requestId) return;
          setSearch(null);
          setSearchFailed(true);
          report(t("files.searchFailed"), "error");
        })
        .finally(() => {
          if (searchRequestRef.current === requestId) setSearching(false);
        });
    }, SEARCH_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [open, deepSearch, token, sessionKey, path, term, showHidden, searchNonce, report, t]);

  // The gateway reports which optional actions it enforces; a button for a
  // disabled one is never shown.
  const actions = payload?.actions ?? NO_WORKSPACE_FILE_ACTIONS;

  const upload = useCallback(async (files: FileList | null) => {
    if (!files?.length) return;
    setUploading(true);
    const conflicts: PendingReplace[] = [];
    try {
      for (const file of Array.from(files)) {
        try {
          const stored = await uploadWorkspaceFile(token, sessionKey, path, file);
          report(t("files.uploaded", { name: stored.name }), "success");
        } catch (error: unknown) {
          if (error instanceof ApiError && error.status === 409 && actions.overwriteUploads) {
            // Replacing is allowed, but only after the user confirms it; the
            // files after this one are still uploaded.
            conflicts.push({ file, path });
            continue;
          }
          report(uploadErrorMessage(error, file.name, t), "error");
        }
      }
    } finally {
      setUploading(false);
      if (inputRef.current) inputRef.current.value = "";
      if (conflicts.length) setReplaceQueue((queue) => [...queue, ...conflicts]);
      // Reload only when the panel still shows the folder the upload went into;
      // otherwise the folder the user opened would be replaced.
      const view = viewRef.current;
      if (view.path === path && view.showHidden === showHidden) void load(path, showHidden);
      refreshSearch();
    }
  }, [actions.overwriteUploads, load, path, refreshSearch, report, sessionKey, showHidden, t, token]);

  /** Run one confirmed action, then show the folder that is open again. */
  const run = useCallback(async (
    task: () => Promise<string>,
    conflict: "exists" | "changed" = "exists",
  ): Promise<boolean> => {
    setBusy(true);
    try {
      report(await task(), "success");
      // The action changed the folder, so a running search may be stale too.
      refreshSearch();
      return true;
    } catch (error: unknown) {
      report(actionErrorMessage(error, t, conflict), "error");
      return false;
    } finally {
      setBusy(false);
      const view = viewRef.current;
      void load(view.path, view.showHidden);
    }
  }, [load, refreshSearch, report, t]);

  const createFolder = useCallback(async () => {
    const name = folderName.trim();
    if (!name) return;
    const done = await run(async () => {
      const created = await createWorkspaceFolder(token, sessionKey, path, name);
      return t("files.created", { name: created.name });
    });
    if (done) {
      setFolderOpen(false);
      setFolderName("");
    }
  }, [folderName, path, run, sessionKey, t, token]);

  const moveEntry = useCallback(async () => {
    const target = moveTarget.trim();
    if (!moveRow || !target) return;
    const done = await run(async () => {
      const moved = await moveWorkspaceEntry(token, sessionKey, moveRow.path, target);
      return t("files.moved", { name: moved.path });
    });
    if (done) setMoveRow(null);
  }, [moveRow, moveTarget, run, sessionKey, t, token]);

  const deleteEntry = useCallback(async () => {
    if (!deleteRow) return;
    const done = await run(async () => {
      const removed = await deleteWorkspaceEntry(token, sessionKey, deleteRow.path);
      return t("files.deleted", { name: removed.path });
    });
    if (done) setDeleteRow(null);
  }, [deleteRow, run, sessionKey, t, token]);

  const openEditor = useCallback(async (target: string) => {
    try {
      const opened = await fetchWorkspaceFileText(token, sessionKey, target);
      setEditor({ path: opened.path, content: opened.content, version: opened.version });
      setEditorDraft(opened.content);
    } catch (error: unknown) {
      report(actionErrorMessage(error, t, "changed"), "error");
    }
  }, [report, sessionKey, t, token]);

  const saveEditor = useCallback(async () => {
    if (!editor) return;
    const done = await run(async () => {
      const saved = await saveWorkspaceFileText(token, sessionKey, editor.path, editorDraft, editor.version);
      return t("files.saved", { name: saved.path });
    }, "changed");
    if (done) setEditor(null);
  }, [editor, editorDraft, run, sessionKey, t, token]);

  const replace = replaceQueue[0] ?? null;

  const confirmReplace = useCallback(async () => {
    const [current, ...rest] = replaceQueue;
    if (!current) return;
    const { file, path: directory } = current;
    const done = await run(async () => {
      const stored = await uploadWorkspaceFile(token, sessionKey, directory, file, true);
      return t("files.replaced", { name: stored.name });
    });
    // The next conflicting file is asked about on its own.
    if (done) setReplaceQueue(rest);
  }, [replaceQueue, run, sessionKey, t, token]);

  // The first listing tells whether this workspace accepts uploads.
  const canUpload = payload?.can_upload === true;
  const entries = payload?.entries ?? [];
  const atRoot = !path;
  const listReady = !loading && !failed;

  const rows = useMemo<FilesRow[]>(() => {
    if (deepSearch) {
      return (search?.entries ?? []).map((entry) => ({
        key: entry.path,
        path: entry.path,
        // A result can come from any subfolder, so it shows where it lives.
        label: entry.kind === "directory" ? `${entry.path}/` : entry.path,
        kind: entry.kind,
        size: entry.size,
        modified: entry.modified,
      }));
    }
    const needle = term.toLowerCase();
    return entries
      .filter((entry) => !needle || entry.name.toLowerCase().includes(needle))
      .map((entry) => ({
        key: entry.name,
        path: joinWorkspacePath(path, entry.name),
        label: entryLabel(entry),
        kind: entry.kind,
        size: entry.size,
        modified: entry.modified,
      }));
  }, [deepSearch, search, entries, term, path]);

  const emptyRow = (message: string) => (
    <li className="px-2 py-6 text-center text-xs text-muted-foreground">{message}</li>
  );

  const rowMenu = (row: FilesRow) => {
    const canEdit = actions.editText && row.kind === "file";
    if (!actions.renameMove && !canEdit && !actions.delete) return null;
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 shrink-0 gap-1 px-2 text-xs"
            aria-label={`${t("files.actions")} — ${row.label}`}
            aria-haspopup="menu"
            title={`${t("files.actions")} — ${row.label}`}
          >
            {/* A narrow panel shows the icon alone; the label stays for wide ones. */}
            <MoreHorizontal className="h-3.5 w-3.5 sm:hidden" aria-hidden />
            <span className="hidden sm:inline">{t("files.actions")}</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {actions.renameMove ? (
            <DropdownMenuItem onSelect={() => { setMoveRow(row); setMoveTarget(row.path); }}>
              {t("files.renameMove")}
            </DropdownMenuItem>
          ) : null}
          {canEdit ? (
            <DropdownMenuItem onSelect={() => { void openEditor(row.path); }}>
              {t("files.edit")}
            </DropdownMenuItem>
          ) : null}
          {actions.delete ? (
            <DropdownMenuItem tone="destructive" onSelect={() => setDeleteRow(row)}>
              {t("files.delete")}
            </DropdownMenuItem>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    );
  };

  const renderRow = (row: FilesRow) => {
    const isDirectory = row.kind === "directory";
    const tooLarge = row.size > MAX_DOWNLOAD_BYTES;
    const name = row.label.split("/").pop() || row.label;
    // A search result shows its own name; the folder it lives in goes to the meta line.
    const shown = deepSearch ? name : row.label;
    const Icon = isDirectory ? FolderOpen : FileIcon;
    const meta = [
      deepSearch ? relativeFolder(row.path, name, path) : "",
      isDirectory ? "" : formatFileSize(row.size),
      new Date(row.modified).toLocaleString(undefined, MODIFIED_FORMAT),
    ].filter(Boolean).join(" · ");
    const label = (
      <span className="line-clamp-2 break-words [overflow-wrap:anywhere]">{shown}</span>
    );
    const item = (
      <li className="rounded-control px-2 py-1.5 text-[13px]" data-testid="files-row">
        {/* One line: the text column shrinks, the button group beside it never does. */}
        <div className="flex items-center gap-2">
          <div className="flex min-w-0 flex-1 items-start gap-2" data-testid="files-row-text">
            <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <div className="min-w-0 flex-1">
              {isDirectory ? (
                <button
                  type="button"
                  onClick={() => setPath(row.path)}
                  className="block w-full min-w-0 rounded-control text-left hover:text-foreground"
                >
                  {label}
                </button>
              ) : label}
              <span
                className="block truncate text-xs text-muted-foreground"
                data-testid="files-row-meta"
              >
                {meta}
              </span>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1" data-testid="files-row-actions">
            {!isDirectory && (tooLarge ? (
              <span
                className="inline-flex h-7 shrink-0 items-center gap-1 rounded-control px-1.5 text-xs text-muted-foreground/60"
                aria-disabled="true"
                title={t("files.downloadTooLarge", { limit: formatFileSize(MAX_DOWNLOAD_BYTES) })}
              >
                <Download className="h-3.5 w-3.5" aria-hidden />
                <span className="hidden sm:inline">{t("files.download")}</span>
              </span>
            ) : (
              <a
                className="inline-flex h-7 shrink-0 items-center gap-1 rounded-control px-1.5 text-xs underline"
                href={workspaceFileDownloadUrl(token, sessionKey, row.path)}
                download={name}
                aria-label={t("files.download")}
                title={t("files.download")}
              >
                <Download className="h-3.5 w-3.5" aria-hidden />
                <span className="hidden sm:inline">{t("files.download")}</span>
              </a>
            ))}
            {!isDirectory && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 shrink-0 gap-1 px-2 text-xs"
                aria-label={t("files.preview")}
                title={t("files.preview")}
                onClick={() => setViewerPath(row.path)}
              >
                <Eye className="h-3.5 w-3.5 sm:hidden" aria-hidden />
                <span className="hidden sm:inline">{t("files.preview")}</span>
              </Button>
            )}
            {rowMenu(row)}
          </div>
        </div>
      </li>
    );
    // The whole row shows the full name, on hover and whenever it holds focus.
    return <HoverHint key={row.key} content={row.label}>{item}</HoverHint>;
  };

  const showRows = deepSearch ? !searching && !searchFailed : listReady;

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setViewerPath(null);
        }}
      >
        <HoverHint content={t("files.description")} side="bottom">
          <DialogTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={t("files.open")}
              className="host-no-drag h-8 w-8 shrink-0 rounded-control text-muted-foreground hover:text-foreground"
            >
              <FolderOpen className="h-4 w-4" aria-hidden />
            </Button>
          </DialogTrigger>
        </HoverHint>
        <DialogContent className="flex max-h-[80vh] w-[min(40rem,calc(100vw-2rem))] max-w-none flex-col gap-3 sm:w-[min(60rem,calc(100vw-4rem))]">
          <DialogTitle>{t("files.title")}</DialogTitle>
          <DialogDescription className="sr-only">{t("files.description")}</DialogDescription>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={atRoot || loading}
              aria-label={t("files.up")}
              onClick={() => setPath(payload?.parent ?? "")}
            >
              <ArrowUp className="mr-1 h-3.5 w-3.5" aria-hidden />
              {t("files.up")}
            </Button>
            <span
              className="min-w-0 flex-1 truncate text-xs text-muted-foreground"
              data-testid="files-path"
              title={path || t("files.root")}
            >
              {breadcrumbText(path, t("files.root"))}
            </span>
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <ToggleButton checked={showHidden} onChange={setShowHidden} label={t("files.hidden")} />
              <span>{t("files.hidden")}</span>
            </label>
            {actions.createFolders ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={!canUpload || busy}
                onClick={() => setFolderOpen(true)}
              >
                {t("files.newFolder")}
              </Button>
            ) : null}
            <Button
              type="button"
              size="sm"
              disabled={!canUpload || uploading}
              onClick={() => inputRef.current?.click()}
            >
              <UpdateIcon className="mr-1 h-3.5 w-3.5" aria-hidden />
              {uploading ? t("files.uploading") : t("files.upload")}
            </Button>
            {/* The browser draws its own "no file chosen" text, so the picker stays
                out of sight and out of the accessibility tree; the button opens it. */}
            <input
              ref={inputRef}
              type="file"
              multiple
              hidden
              tabIndex={-1}
              aria-hidden="true"
              aria-label={t("files.upload")}
              onChange={event => void upload(event.target.files)}
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <IconSearchField
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              onClear={() => setFilter("")}
              placeholder={t("files.filter")}
              containerClassName="min-w-[12rem]"
            />
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <ToggleButton checked={deep} onChange={setDeep} label={t("files.searchSubfolders")} />
              <span>{t("files.searchSubfolders")}</span>
            </label>
          </div>
          {payload && !payload.can_upload && (
            <p className="text-xs text-muted-foreground" data-testid="files-no-upload">
              {t("files.noUploadHere")}
            </p>
          )}
          <ul
            aria-label={t("files.title")}
            aria-busy={loading || searching}
            className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto"
          >
            {loading && (
              <li className="px-2 py-6 text-center text-xs text-muted-foreground">{t("chat.loading")}</li>
            )}
            {!loading && failed && (
              <li className="flex flex-col items-center gap-2 px-2 py-6 text-center text-xs text-muted-foreground">
                <span>{t("files.loadFailed")}</span>
                <Button type="button" variant="ghost" size="sm" onClick={() => void load(path, showHidden)}>
                  {t("common.retry")}
                </Button>
              </li>
            )}
            {deepSearch && searching && emptyRow(t("files.searching"))}
            {deepSearch && !searching && searchFailed && emptyRow(t("files.searchFailed"))}
            {showRows && rows.map(renderRow)}
            {showRows && rows.length === 0 && emptyRow(deepSearch || term ? t("common.noMatches") : t("files.empty"))}
            {!deepSearch && listReady && payload?.truncated && (
              <li className="px-2 py-2 text-xs text-muted-foreground">{t("files.truncated")}</li>
            )}
            {deepSearch && search?.truncated && (
              <li className="px-2 py-2 text-xs text-muted-foreground">{t("files.searchTruncated")}</li>
            )}
          </ul>
        </DialogContent>
      </Dialog>
      {/* The viewer sits on top of the panel, so closing it returns to the same
          folder, scroll position and filter. */}
      <Dialog open={open && viewerPath !== null} onOpenChange={(next) => { if (!next) setViewerPath(null); }}>
        <DialogContent className="flex h-[min(85vh,48rem)] w-[min(40rem,calc(100vw-2rem))] max-w-none flex-col gap-3 sm:w-[min(64rem,calc(100vw-4rem))]">
          <DialogTitle className="min-w-0 break-words pr-8">{viewerPath ?? ""}</DialogTitle>
          <DialogDescription className="sr-only">{t("files.viewerDescription")}</DialogDescription>
          <div className="flex min-h-0 flex-1 flex-col">
            {viewerPath ? (
              <FilePreviewPanel
                sessionKey={sessionKey}
                path={viewerPath}
                token={token}
                onOpenFilePreview={setViewerPath}
              />
            ) : null}
          </div>
        </DialogContent>
      </Dialog>
      <Dialog open={folderOpen} onOpenChange={(next) => { setFolderOpen(next); if (!next) setFolderName(""); }}>
        <DialogContent className="max-w-sm">
          <DialogTitle>{t("files.newFolder")}</DialogTitle>
          <DialogDescription className="sr-only">{t("files.folderName")}</DialogDescription>
          <Input
            value={folderName}
            aria-label={t("files.folderName")}
            autoFocus
            onChange={(event) => setFolderName(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Enter") void createFolder(); }}
          />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setFolderOpen(false)}>{t("common.cancel")}</Button>
            <Button type="button" disabled={busy || !folderName.trim()} onClick={() => void createFolder()}>
              {t("files.create")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={moveRow !== null} onOpenChange={(next) => { if (!next) setMoveRow(null); }}>
        <DialogContent className="max-w-md">
          <DialogTitle>{t("files.renameMove")}</DialogTitle>
          <DialogDescription>{t("files.moveHelp")}</DialogDescription>
          <Input
            value={moveTarget}
            aria-label={t("files.targetPath")}
            autoFocus
            onChange={(event) => setMoveTarget(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Enter") void moveEntry(); }}
          />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setMoveRow(null)}>{t("common.cancel")}</Button>
            <Button type="button" disabled={busy || !moveTarget.trim()} onClick={() => void moveEntry()}>
              {t("files.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={deleteRow !== null} onOpenChange={(next) => { if (!next) setDeleteRow(null); }}>
        <DialogContent className="max-w-md">
          <DialogTitle>{t("files.deleteTitle", { name: deleteRow?.label ?? "" })}</DialogTitle>
          <DialogDescription>{t("files.deleteDescription")}</DialogDescription>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setDeleteRow(null)}>{t("common.cancel")}</Button>
            <Button type="button" variant="destructive" disabled={busy} onClick={() => void deleteEntry()}>
              {t("files.delete")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={replace !== null} onOpenChange={(next) => { if (!next) setReplaceQueue([]); }}>
        <DialogContent className="max-w-md">
          <DialogTitle>{t("files.replaceTitle", { name: replace?.file.name ?? "" })}</DialogTitle>
          <DialogDescription>{t("files.replaceDescription")}</DialogDescription>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setReplaceQueue([])}>{t("common.cancel")}</Button>
            <Button type="button" variant="destructive" disabled={busy} onClick={() => void confirmReplace()}>
              {t("files.replace")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={editor !== null} onOpenChange={(next) => { if (!next) setEditor(null); }}>
        <DialogContent className="flex max-h-[85vh] w-[min(40rem,calc(100vw-2rem))] max-w-none flex-col gap-3 sm:w-[min(56rem,calc(100vw-4rem))]">
          <DialogTitle className="min-w-0 break-words pr-8">{editor?.path ?? ""}</DialogTitle>
          <DialogDescription className="sr-only">{t("files.editorDescription")}</DialogDescription>
          <Textarea
            value={editorDraft}
            aria-label={t("files.edit")}
            spellCheck={false}
            disabled={busy}
            onChange={(event) => setEditorDraft(event.target.value)}
            className="min-h-[16rem] flex-1 resize-none font-mono text-[13px] leading-6"
          />
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={() => setEditor(null)}>
              {t("files.discard")}
            </Button>
            <Button type="button" disabled={busy} onClick={() => void saveEditor()}>
              {busy ? t("files.saving") : t("files.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
