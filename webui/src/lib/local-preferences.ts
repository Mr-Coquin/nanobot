export type LocalActivityMode = "auto" | "expanded";
export type ReadingTextSize = "small" | "standard" | "large" | "custom";
export const MIN_READING_SIZE = 14;
export const MAX_READING_SIZE = 28;
export type FileEditDisplayMode = "summary" | "diff" | "collapsed_diff";
export type StreamingTextMode = "letter" | "word" | "phrase";

export interface LocalPreferences {
  activityMode: LocalActivityMode;
  readingTextSize: ReadingTextSize;
  customReadingTextSize: number;
  codeWrap: boolean;
  streamingTextMode: StreamingTextMode;
  brandLogos: boolean;
  browserNotifications: boolean;
  notificationReplyPreview: boolean;
  notificationSound: boolean;
  fileEditDisplayMode: FileEditDisplayMode;
  /** null follows the configured speech mode; true/false overrides it here. */
  speechReadAloud: boolean | null;
}

export const LOCAL_PREFS_STORAGE_KEY = "nanobot-webui.settings-preferences";
export const LOCAL_PREFS_CHANGED_EVENT = "nanobot-webui.local-preferences-changed";
const LOCAL_PREFS_SCHEMA_VERSION = 1;

type PersistedLocalPreferences = Partial<LocalPreferences> & {
  schemaVersion?: number;
};

export const DEFAULT_LOCAL_PREFS: LocalPreferences = {
  activityMode: "auto",
  readingTextSize: "standard",
  customReadingTextSize: 18,
  codeWrap: true,
  streamingTextMode: "letter",
  brandLogos: true,
  browserNotifications: false,
  notificationReplyPreview: false,
  notificationSound: false,
  fileEditDisplayMode: "summary",
  speechReadAloud: null,
};

function normalizeFileEditDisplayMode(value: unknown): FileEditDisplayMode {
  return value === "diff" || value === "collapsed_diff" ? value : "summary";
}

function normalizeStreamingTextMode(value: unknown): StreamingTextMode {
  return value === "word" || value === "phrase" ? value : "letter";
}

// Browsers can refuse localStorage writes (private windows, in-app browsers,
// blocked site data). Keep the latest choice in memory so a later re-read on
// focus or storage events does not silently revert it.
let unsavedPreferences: LocalPreferences | null = null;

export function readLocalPreferences(): LocalPreferences {
  if (unsavedPreferences) return unsavedPreferences;
  try {
    const raw = window.localStorage.getItem(LOCAL_PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_LOCAL_PREFS;
    const parsed = JSON.parse(raw) as PersistedLocalPreferences;
    return {
      activityMode: parsed.activityMode === "expanded" ? "expanded" : "auto",
      readingTextSize: parsed.readingTextSize === "small" || parsed.readingTextSize === "large" || parsed.readingTextSize === "custom"
        ? parsed.readingTextSize : "standard",
      customReadingTextSize: typeof parsed.customReadingTextSize === "number" && Number.isFinite(parsed.customReadingTextSize)
        ? Math.min(MAX_READING_SIZE, Math.max(MIN_READING_SIZE, Math.round(parsed.customReadingTextSize)))
        : DEFAULT_LOCAL_PREFS.customReadingTextSize,
      codeWrap: parsed.codeWrap !== false,
      streamingTextMode: normalizeStreamingTextMode(parsed.streamingTextMode),
      brandLogos: parsed.schemaVersion === LOCAL_PREFS_SCHEMA_VERSION
        ? parsed.brandLogos !== false
        : true,
      browserNotifications: parsed.browserNotifications === true,
      notificationReplyPreview: parsed.notificationReplyPreview === true,
      notificationSound: parsed.notificationSound === true,
      fileEditDisplayMode: normalizeFileEditDisplayMode(parsed.fileEditDisplayMode),
      speechReadAloud: typeof parsed.speechReadAloud === "boolean" ? parsed.speechReadAloud : null,
    };
  } catch {
    return DEFAULT_LOCAL_PREFS;
  }
}

export function writeLocalPreferences(preferences: LocalPreferences): void {
  try {
    // Keep keys this build does not know: a tab running a newer build may have
    // stored them, and dropping them would silently reset that tab's choices.
    let stored: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(window.localStorage.getItem(LOCAL_PREFS_STORAGE_KEY) ?? "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) stored = parsed as Record<string, unknown>;
    } catch {
      stored = {};
    }
    window.localStorage.setItem(LOCAL_PREFS_STORAGE_KEY, JSON.stringify({
      ...stored,
      schemaVersion: LOCAL_PREFS_SCHEMA_VERSION,
      ...preferences,
    }));
    unsavedPreferences = null;
  } catch {
    // Browser-only preferences should never block settings.
    unsavedPreferences = preferences;
  }
  window.dispatchEvent(new CustomEvent<LocalPreferences>(
    LOCAL_PREFS_CHANGED_EVENT,
    { detail: preferences },
  ));
}
