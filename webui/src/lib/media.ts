import type { UIMediaAttachment, UIMediaKind } from "@/lib/types";

const IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".ico",
  ".svg",
  ".tif",
  ".tiff",
]);

const VIDEO_EXTENSIONS = new Set([
  ".mp4",
  ".webm",
  ".mov",
  ".m4v",
  ".avi",
  ".mkv",
  ".3gp",
]);

function cleanPath(value: string): string {
  return value.split(/[?#]/, 1)[0]?.toLowerCase() ?? "";
}

function extensionOf(value?: string): string {
  if (!value) return "";
  const path = cleanPath(value);
  const dot = path.lastIndexOf(".");
  if (dot < 0) return "";
  return path.slice(dot);
}

function explicitMediaKind(media: { url?: string; name?: string }): UIMediaKind | null {
  const url = media.url ?? "";
  if (url.startsWith("data:image/")) return "image";
  if (url.startsWith("data:video/")) return "video";

  const ext = extensionOf(media.name) || extensionOf(url);
  if (!ext) return null;
  if (IMAGE_EXTENSIONS.has(ext)) return "image";
  if (VIDEO_EXTENSIONS.has(ext)) return "video";
  return "file";
}

export function inferMediaKind(media: { url?: string; name?: string }): UIMediaKind {
  return explicitMediaKind(media) ?? "file";
}

const DOCUMENT_PREVIEW_EXTENSIONS = new Set([
  ".pdf", ".doc", ".docx", ".odt", ".rtf",
  ".xls", ".xlsx", ".ods", ".ppt", ".pptx", ".odp",
]);

/** Decode the filename from a signed /api/media reference without verifying it.
 * The payload is signed, not encrypted; the gateway rechecks it before serving. */
export function mediaReferenceName(url: string): string | null {
  const match = /^\/api\/media\/[A-Za-z0-9_-]+\/([A-Za-z0-9_-]+)/.exec(url.split(/[?#]/, 1)[0]);
  if (!match) return null;
  try {
    const binary = atob(match[1].replace(/-/g, "+").replace(/_/g, "/"));
    const decoded = decodeURIComponent(
      Array.from(binary, (char) => `%${char.charCodeAt(0).toString(16).padStart(2, "0")}`).join(""),
    );
    const reference: unknown = decoded.startsWith("\0") ? JSON.parse(decoded.slice(1))[1] : decoded;
    if (typeof reference !== "string") return null;
    return reference.split(/[\\/]/).pop() || reference;
  } catch {
    return null;
  }
}

/** PDF and Office documents render through the guarded document preview endpoint. */
export function isDocumentPreviewPath(value: string): boolean {
  return DOCUMENT_PREVIEW_EXTENSIONS.has(extensionOf(mediaReferenceName(value) ?? value));
}

/** Distinguish native PDF passthrough from Office documents that need conversion. */
export function documentPreviewKind(value: string): "pdf" | "office" | null {
  const ext = extensionOf(mediaReferenceName(value) ?? value);
  if (!DOCUMENT_PREVIEW_EXTENSIONS.has(ext)) return null;
  return ext === ".pdf" ? "pdf" : "office";
}

export function toMediaAttachment(media: {
  url?: string;
  name?: string;
  kind?: UIMediaKind;
}): UIMediaAttachment {
  return {
    kind: explicitMediaKind(media) ?? media.kind ?? "file",
    url: media.url,
    name: media.name,
  };
}
