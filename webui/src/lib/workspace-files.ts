import { request } from "@/lib/api";

export interface WorkspaceFileEntry {
  name: string;
  kind: "file" | "directory";
  size: number;
  modified: string;
}

/** Optional actions the gateway configuration enables; every one is off by default. */
export interface WorkspaceFilesActions {
  createFolders: boolean;
  renameMove: boolean;
  editText: boolean;
  overwriteUploads: boolean;
  delete: boolean;
}

export const NO_WORKSPACE_FILE_ACTIONS: WorkspaceFilesActions = {
  createFolders: false,
  renameMove: false,
  editText: false,
  overwriteUploads: false,
  delete: false,
};

export interface WorkspaceFilesPayload {
  path: string;
  parent: string | null;
  entries: WorkspaceFileEntry[];
  truncated: boolean;
  can_upload: boolean;
  actions?: WorkspaceFilesActions;
}

export interface WorkspaceFileUpload {
  name: string;
  path: string;
  size: number;
}

export interface WorkspaceFileText {
  path: string;
  content: string;
  version: string;
  size: number;
}

const FILE_NAME_HEADER = "X-File-Name";
// Mirrors MAX_DOWNLOAD_BYTES in nanobot/webui/workspace_files.py: a larger file
// is refused by the gateway, so the panel offers no download link for it.
export const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;
// Mirrors MAX_EDIT_BYTES in nanobot/webui/workspace_files.py.
export const MAX_EDIT_BYTES = 1024 * 1024;
// A file close to the upload limit can take longer than an ordinary API call.
const UPLOAD_TIMEOUT_MS = 120_000;

function sessionPath(key: string): string {
  return `/api/sessions/${encodeURIComponent(key)}`;
}

function postJson<T>(url: string, token: string, body: unknown): Promise<T> {
  return request<T>(url, token, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

export function workspaceFileDownloadUrl(token: string, key: string, path: string): string {
  const query = new URLSearchParams({ path, token });
  return `${sessionPath(key)}/files/download?${query}`;
}

export function fetchWorkspaceFiles(
  token: string,
  key: string,
  path: string,
  showHidden: boolean,
  signal?: AbortSignal,
): Promise<WorkspaceFilesPayload> {
  const query = new URLSearchParams({ path, hidden: showHidden ? "1" : "0" });
  return request<WorkspaceFilesPayload>(
    `${sessionPath(key)}/files?${query}`,
    token,
    { cache: "no-store", signal },
  );
}

export interface WorkspaceFileMatch {
  path: string;
  name: string;
  kind: "file" | "directory";
  size: number;
  modified: string;
}

export interface WorkspaceFilesSearchPayload {
  path: string;
  query: string;
  entries: WorkspaceFileMatch[];
  truncated: boolean;
  scanned: number;
}

export function searchWorkspaceFiles(
  token: string,
  key: string,
  path: string,
  query: string,
  showHidden: boolean,
  signal?: AbortSignal,
): Promise<WorkspaceFilesSearchPayload> {
  const params = new URLSearchParams({ path, q: query, hidden: showHidden ? "1" : "0" });
  return request<WorkspaceFilesSearchPayload>(
    `${sessionPath(key)}/files/search?${params}`,
    token,
    { cache: "no-store", signal },
  );
}

export function uploadWorkspaceFile(
  token: string,
  key: string,
  path: string,
  file: File,
  overwrite = false,
): Promise<WorkspaceFileUpload> {
  const query = new URLSearchParams({ path });
  if (overwrite) query.set("overwrite", "1");
  return request<WorkspaceFileUpload>(
    `${sessionPath(key)}/files/upload?${query}`,
    token,
    {
      method: "POST",
      headers: {
        "Content-Type": file.type || "application/octet-stream",
        [FILE_NAME_HEADER]: encodeURIComponent(file.name),
      },
      body: file,
    },
    UPLOAD_TIMEOUT_MS,
  );
}

export function createWorkspaceFolder(
  token: string,
  key: string,
  path: string,
  name: string,
): Promise<{ name: string; path: string }> {
  return postJson(`${sessionPath(key)}/files/mkdir`, token, { path, name });
}

export function moveWorkspaceEntry(
  token: string,
  key: string,
  path: string,
  target: string,
): Promise<{ path: string }> {
  return postJson(`${sessionPath(key)}/files/move`, token, { path, target });
}

export function deleteWorkspaceEntry(
  token: string,
  key: string,
  path: string,
): Promise<{ path: string; trash: string }> {
  return postJson(`${sessionPath(key)}/files/delete`, token, { path });
}

export function fetchWorkspaceFileText(
  token: string,
  key: string,
  path: string,
): Promise<WorkspaceFileText> {
  const query = new URLSearchParams({ path });
  return request<WorkspaceFileText>(
    `${sessionPath(key)}/files/content?${query}`,
    token,
    { cache: "no-store" },
  );
}

export function saveWorkspaceFileText(
  token: string,
  key: string,
  path: string,
  content: string,
  version: string,
): Promise<WorkspaceFileText> {
  return postJson(`${sessionPath(key)}/files/content`, token, { path, content, version });
}

export function joinWorkspacePath(directory: string, name: string): string {
  return directory ? `${directory}/${name}` : name;
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
}
