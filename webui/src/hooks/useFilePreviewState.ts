import { useCallback, useState, useSyncExternalStore } from "react";

export interface PreviewTab {
  id: string;
  value: string;
  canonicalPath?: string;
}

export interface FilePreviewState {
  tabs: PreviewTab[];
  activeId: string | null;
  width: number;
  /** The tab a hidden pane brings back; null while the pane is on screen. */
  hiddenId: string | null;
}

const EMPTY_PREVIEW: FilePreviewState = { tabs: [], activeId: null, width: 544, hiddenId: null };

/** App-lifetime view state only. Never stores file contents or writes to browser storage. */
export class FilePreviewStore {
  private states = new Map<string, FilePreviewState>();
  private listeners = new Set<() => void>();

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  get(key: string | null): FilePreviewState {
    return key ? this.states.get(key) ?? EMPTY_PREVIEW : EMPTY_PREVIEW;
  }

  update(key: string, patch: Partial<FilePreviewState>) {
    const previous = this.get(key);
    const next = { ...previous, ...patch };
    if (previous.tabs === next.tabs && previous.width === next.width
      && previous.activeId === next.activeId && previous.hiddenId === next.hiddenId) return;
    this.states.set(key, next);
    this.listeners.forEach((listener) => listener());
  }

  open(key: string, value: string) {
    const previous = this.get(key);
    const id = `file:${value}`;
    const tabs = previous.tabs.some((tab) => tab.id === id)
      ? previous.tabs : [...previous.tabs, { id, value }];
    this.update(key, { tabs, activeId: id, hiddenId: null });
  }

  /** Reconcile aliases only after the gateway has resolved and authorized the file. */
  resolveFile(key: string, path: string, canonicalPath: string) {
    const previous = this.get(key);
    const id = `file:${path}`;
    const current = previous.tabs.find(tab => tab.id === id);
    if (!current || current.canonicalPath === canonicalPath) return;
    const existing = previous.tabs.find(tab => tab.id !== id && tab.canonicalPath === canonicalPath);
    const tabs = existing
      ? previous.tabs.filter(tab => tab.id !== id)
      : previous.tabs.map(tab => tab.id === id ? { ...tab, canonicalPath } : tab);
    this.update(key, { tabs,
      activeId: existing && previous.activeId === id ? existing.id : previous.activeId });
  }

  select(key: string, id: string) {
    if (this.get(key).tabs.some((tab) => tab.id === id)) this.update(key, { activeId: id, hiddenId: null });
  }

  closeTab(key: string, id: string) {
    const previous = this.get(key);
    const index = previous.tabs.findIndex((tab) => tab.id === id);
    if (index < 0) return;
    const tabs = previous.tabs.filter((tab) => tab.id !== id);
    const activeId = previous.activeId === id
      ? (tabs[Math.min(index, tabs.length - 1)]?.id ?? null) : previous.activeId;
    this.update(key, { tabs, activeId, hiddenId: previous.hiddenId === id ? null : previous.hiddenId });
  }

  /** Hide the pane but keep its files, so the user can bring them back. */
  close(key: string) {
    const previous = this.get(key);
    this.update(key, { activeId: null, hiddenId: previous.activeId ?? previous.hiddenId });
  }

  /** Show the hidden pane again on the tab that was on screen when it was closed. */
  reopen(key: string) {
    const previous = this.get(key);
    const id = previous.hiddenId && previous.tabs.some((tab) => tab.id === previous.hiddenId)
      ? previous.hiddenId
      : previous.tabs[previous.tabs.length - 1]?.id ?? null;
    if (!id) return;
    this.update(key, { activeId: id, hiddenId: null });
  }

  delete(key: string) {
    if (this.states.delete(key)) this.listeners.forEach((listener) => listener());
  }

  clear() {
    this.states.clear();
    this.listeners.forEach((listener) => listener());
  }
}

export function useFilePreviewState(key: string | null, sharedStore?: FilePreviewStore) {
  const [localStore] = useState(() => new FilePreviewStore());
  const store = sharedStore ?? localStore;
  const snapshot = useCallback(() => store.get(key), [key, store]);
  const state = useSyncExternalStore(store.subscribe, snapshot, snapshot);
  const openFile = useCallback((path: string) => {
    if (key) store.open(key, path);
  }, [key, store]);
  const resolveFile = useCallback((path: string, canonicalPath: string) => {
    if (key) store.resolveFile(key, path, canonicalPath);
  }, [key, store]);
  const setWidth = useCallback((width: number) => {
    if (key) store.update(key, { width });
  }, [key, store]);
  const selectTab = useCallback((id: string) => {
    if (key) store.select(key, id);
  }, [key, store]);
  const closeTab = useCallback((id: string) => {
    if (key) store.closeTab(key, id);
  }, [key, store]);
  const close = useCallback(() => {
    if (key) store.close(key);
  }, [key, store]);
  const reopen = useCallback(() => {
    if (key) store.reopen(key);
  }, [key, store]);
  return { state, openFile, resolveFile, selectTab, closeTab, close, reopen, setWidth };
}
