import type { ExternalAppConfig } from "@/lib/types";

export const EXTERNAL_APP_NAME_MAX_LENGTH = 80;
export const EXTERNAL_APP_MAX_COUNT = 20;

/** Only absolute http(s) URLs with a host and no whitespace may be embedded or linked. */
export function isEmbeddableAppUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed || /\s/.test(trimmed) || !/^https?:\/\/[^/?#\s\\]/i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export function externalAppNameError(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return "required";
  if (Array.from(trimmed).length > EXTERNAL_APP_NAME_MAX_LENGTH) return "tooLong";
  return null;
}

export function externalAppUrlError(url: string): string | null {
  const trimmed = url.trim();
  if (!trimmed) return "required";
  if (!isEmbeddableAppUrl(trimmed)) return "invalid";
  return null;
}

function slugifyAppName(name: string): string {
  const slug = name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return slug.slice(0, 48) || "app";
}

/** Derive a unique id from the app name, appending a counter when needed. */
export function nextExternalAppId(name: string, existing: readonly string[]): string {
  const taken = new Set(existing);
  const base = slugifyAppName(name);
  if (!taken.has(base)) return base;
  let counter = 2;
  while (taken.has(`${base}-${counter}`)) counter += 1;
  return `${base}-${counter}`;
}

/** UI snapshot of the configured apps, tolerant of missing payload fields. */
export function externalAppsFromSettings(apps: readonly ExternalAppConfig[] | undefined): ExternalAppConfig[] {
  return (apps ?? []).filter((app) => app && typeof app.id === "string" && typeof app.url === "string");
}
