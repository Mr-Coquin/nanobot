import { createContext, useContext } from "react";

export type SpeechPlaybackStatus = "idle" | "loading" | "playing" | "paused" | "blocked";

export interface SpeechPlaybackContextValue {
  /** Speech is enabled and its provider is configured. */
  available: boolean;
  /** Auto playback is on for this browser. */
  readAloud: boolean;
  toggleReadAloud: () => void;
  activeId: string | null;
  status: SpeechPlaybackStatus;
  speak: (message: { id: string; content: string }) => void;
  pause: () => void;
  resume: () => void;
  stop: () => void;
  /** The composer received dictated text for the prompt being written. */
  noteDictation: () => void;
}

export const SpeechPlaybackContext = createContext<SpeechPlaybackContextValue | null>(null);

export function useSpeechPlayback() {
  return useContext(SpeechPlaybackContext);
}
