import { request } from "@/lib/api";

export interface WorkspaceFileEntry {
  name: string;
  kind: "file" | "directory";
  size: number;
  modified: string;
}

export interface WorkspaceFilesPayload {
  path: string;
  parent: string | null;
  entries: WorkspaceFileEntry[];
  truncated: boolean;
  can_upload: boolean;
}

export interface WorkspaceFileUpload {
  name: string;
  path: string;
  size: number;
}

const FILE_NAME_HEADER = "X-File-Name";
// Mirrors MAX_DOWNLOAD_BYTES in nanobot/webui/workspace_files.py: a larger file
// is refused by the gateway, so the panel offers no download link for it.
export const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;
// A file close to the upload limit can take longer than an ordinary API call.
const UPLOAD_TIMEOUT_MS = 120_000;

function sessionPath(key: string): string {
  return `/api/sessions/${encodeURIComponent(key)}`;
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
): Promise<WorkspaceFileUpload> {
  const query = new URLSearchParams({ path });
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
