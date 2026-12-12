import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { FilePreviewPanel } from "@/components/FilePreviewPanel";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { IconSearchField } from "@/components/ui/search";
import { ToggleButton } from "@/components/ui/toggle-button";
import { useToast } from "@/components/ui/toast";
import { HoverHint } from "@/components/ui/tooltip";
import { ArrowUp, Download, FolderOpen, UpdateIcon } from "@/icons";
import { ApiError } from "@/lib/api";
import {
  MAX_DOWNLOAD_BYTES,
  fetchWorkspaceFiles,
  formatFileSize,
  joinWorkspacePath,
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

const SEARCH_DELAY_MS = 250;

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

function uploadErrorMessage(error: unknown, name: string, t: Translate): string {
  if (error instanceof ApiError) {
    if (error.status === 409) return t("files.exists", { name });
    if (error.status === 413) return t("files.tooLarge", { name });
  }
  return t("files.uploadFailed");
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
  // The folder on screen right now, for callbacks that outlive one render.
  const viewRef = useRef({ path, showHidden });
  viewRef.current = { path, showHidden };

  const report = useCallback((message: string, tone: "error" | "success") => {
    showToast?.({ message, tone, dedupeKey: `files:${tone}:${message}` });
  }, [showToast]);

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
  }, [open, deepSearch, token, sessionKey, path, term, showHidden, report, t]);

  const upload = useCallback(async (files: FileList | null) => {
    if (!files?.length) return;
    setUploading(true);
    try {
      for (const file of Array.from(files)) {
        try {
          const stored = await uploadWorkspaceFile(token, sessionKey, path, file);
          report(t("files.uploaded", { name: stored.name }), "success");
        } catch (error: unknown) {
          report(uploadErrorMessage(error, file.name, t), "error");
        }
      }
    } finally {
      setUploading(false);
      if (inputRef.current) inputRef.current.value = "";
      // Reload only when the panel still shows the folder the upload went into;
      // otherwise the folder the user opened would be replaced.
      const view = viewRef.current;
      if (view.path === path && view.showHidden === showHidden) void load(path, showHidden);
    }
  }, [load, path, report, sessionKey, showHidden, t, token]);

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

  const renderRow = (row: FilesRow) => {
    const tooLarge = row.size > MAX_DOWNLOAD_BYTES;
    const name = row.label.split("/").pop() || row.label;
    const item = row.kind === "directory" ? (
      <li>
        <button
          type="button"
          onClick={() => setPath(row.path)}
          className="flex w-full items-start gap-2 rounded-control px-2 py-1.5 text-left text-[13px] hover:bg-foreground/[0.055]"
        >
          <FolderOpen className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="line-clamp-2 min-w-0 flex-1 break-words [overflow-wrap:anywhere]">{row.label}</span>
        </button>
      </li>
    ) : (
      <li className="flex items-start gap-2 rounded-control px-2 py-1.5 text-[13px]">
        <span className="line-clamp-2 min-w-0 flex-1 break-words [overflow-wrap:anywhere]">{row.label}</span>
        <span className="shrink-0 text-xs text-muted-foreground">{formatFileSize(row.size)}</span>
        <span className="shrink-0 text-xs text-muted-foreground">
          {new Date(row.modified).toLocaleString()}
        </span>
        {tooLarge ? (
          <span
            className="shrink-0 rounded-control px-1.5 py-1 text-xs text-muted-foreground/60"
            aria-disabled="true"
            title={t("files.downloadTooLarge", { limit: formatFileSize(MAX_DOWNLOAD_BYTES) })}
          >
            <Download className="mr-1 inline h-3.5 w-3.5" aria-hidden />
            {t("files.download")}
          </span>
        ) : (
          <a
            className="shrink-0 rounded-control px-1.5 py-1 text-xs underline"
            href={workspaceFileDownloadUrl(token, sessionKey, row.path)}
            download={name}
          >
            <Download className="mr-1 inline h-3.5 w-3.5" aria-hidden />
            {t("files.download")}
          </a>
        )}
        <Button type="button" variant="ghost" size="sm" onClick={() => setViewerPath(row.path)}>
          {t("files.preview")}
        </Button>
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
    </>
  );
}
