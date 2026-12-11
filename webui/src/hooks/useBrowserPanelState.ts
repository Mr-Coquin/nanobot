import { useCallback, useState, useSyncExternalStore } from "react";

export interface BrowserPanelState {
  open: boolean;
  width: number;
}

const CLOSED_BROWSER: BrowserPanelState = { open: false, width: 640 };

/** App-lifetime view state only. Browser-only prefs stay frontend; nothing is persisted. */
export class BrowserPanelStore {
  private states = new Map<string, BrowserPanelState>();
  private listeners = new Set<() => void>();

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  get(key: string | null): BrowserPanelState {
    return key ? this.states.get(key) ?? CLOSED_BROWSER : CLOSED_BROWSER;
  }

  update(key: string, patch: Partial<BrowserPanelState>) {
    const previous = this.get(key);
    const next = { ...previous, ...patch };
    if (previous.open === next.open && previous.width === next.width) return;
    this.states.set(key, next);
    this.listeners.forEach((listener) => listener());
  }

  open(key: string) {
    this.update(key, { open: true });
  }

  close(key: string) {
    this.update(key, { open: false });
  }
}

export function useBrowserPanelState(key: string | null) {
  const [store] = useState(() => new BrowserPanelStore());
  const snapshot = useCallback(() => store.get(key), [key, store]);
  const state = useSyncExternalStore(store.subscribe, snapshot, snapshot);
  const open = useCallback(() => {
    if (key) store.open(key);
  }, [key, store]);
  const close = useCallback(() => {
    if (key) store.close(key);
  }, [key, store]);
  const setWidth = useCallback((width: number) => {
    if (key) store.update(key, { width });
  }, [key, store]);
  return { state, open, close, setWidth };
}
