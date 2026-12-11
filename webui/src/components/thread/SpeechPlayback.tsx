import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

import {
  SpeechPlaybackContext,
  type SpeechPlaybackContextValue,
  type SpeechPlaybackStatus,
} from "@/components/thread/speech-playback-context";
import { useLocalPreferences } from "@/hooks/useLocalPreferences";
import { useThreadVisibility } from "@/hooks/useThreadVisibility";
import { useToastAttempt } from "@/hooks/useToastAttempt";
import { fetchSpeechSay } from "@/lib/api";
import { writeLocalPreferences } from "@/lib/local-preferences";
import { speechAutoMode, speechAutoPlays, speechChunks, speechNeedsMp3 } from "@/lib/speech-playback";
import type { SpeechSettingsPayload, UIMessage } from "@/lib/types";

const DEFAULT_MAX_CHARS = 1500;

function isAutoplayBlocked(error: unknown): boolean {
  return !!error && typeof error === "object" && (error as { name?: string }).name === "NotAllowedError";
}

function lastPrompt(messages: UIMessage[]): UIMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === "user") return messages[index];
  }
  return undefined;
}

interface SpeechPlaybackProviderProps {
  speech: SpeechSettingsPayload | null | undefined;
  token: string;
  sessionKey: string | null;
  messages: UIMessage[];
  children: ReactNode;
}

/** Owns the single audio element shared by every message in this thread. */
export function SpeechPlaybackProvider({ speech, token, sessionKey, messages, children }: SpeechPlaybackProviderProps) {
  const { t } = useTranslation();
  const preferences = useLocalPreferences();
  const paneVisible = useThreadVisibility();
  const available = !!speech?.enabled && !!speech.provider_configured;
  const mode = speechAutoMode(speech?.mode ?? "off", preferences.speechReadAloud);
  const readAloud = available && mode !== "off";
  const maxChars = speech?.max_chars ?? DEFAULT_MAX_CHARS;

  const [activeId, setActiveId] = useState<string | null>(null);
  const [status, setStatus] = useState<SpeechPlaybackStatus>("idle");
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const urlRef = useRef<string | null>(null);
  const requestRef = useRef(0);
  const dictatedDraftRef = useRef(false);
  const dictatedPromptRef = useRef(false);
  const promptIdRef = useRef<string | null>(null);
  const streamedIdsRef = useRef(new Set<string>());
  const spokenIdsRef = useRef(new Set<string>());
  const beginError = useToastAttempt(sessionKey);

  const releaseAudio = useCallback(() => {
    audioRef.current?.pause();
    audioRef.current = null;
    if (urlRef.current) {
      URL.revokeObjectURL(urlRef.current);
      urlRef.current = null;
    }
  }, []);

  const stop = useCallback(() => {
    requestRef.current += 1;
    releaseAudio();
    setActiveId(null);
    setStatus("idle");
  }, [releaseAudio]);

  const begin = useCallback(async (message: { id: string; content: string }, auto: boolean) => {
    const chunks = speechChunks(message.content, maxChars);
    if (!available || !token || chunks.length === 0) return;
    const request = ++requestRef.current;
    releaseAudio();
    setActiveId(message.id);
    setStatus("loading");
    const attempt = beginError();
    const mp3 = speechNeedsMp3(navigator.userAgent);
    const load = (index: number) => fetchSpeechSay(token, { text: chunks[index], mp3 });
    const current = () => requestRef.current === request;
    const finish = () => {
      if (!current()) return;
      releaseAudio();
      setActiveId(null);
      setStatus("idle");
    };
    const fail = (error: unknown) => {
      if (!current()) return;
      stop();
      attempt.show?.({
        tone: "error",
        message: t("message.readAloudFailed"),
        detail: error instanceof Error ? error.message : undefined,
      });
    };
    // Play piece i while piece i + 1 is synthesized, so long replies have no gaps.
    const playFrom = async (index: number, pending: Promise<Blob>): Promise<void> => {
      const blob = await pending;
      if (!current()) return;
      const next = index + 1 < chunks.length ? load(index + 1) : null;
      next?.catch(() => undefined);
      if (urlRef.current) URL.revokeObjectURL(urlRef.current);
      const url = URL.createObjectURL(blob);
      urlRef.current = url;
      const audio = new Audio(url);
      audioRef.current = audio;
      audio.onended = () => {
        if (!current()) return;
        if (next) void playFrom(index + 1, next).catch(fail);
        else finish();
      };
      await audio.play();
      if (current()) setStatus("playing");
    };
    try {
      await playFrom(0, load(0));
    } catch (error) {
      if (!current()) return;
      // Autoplay policy: keep the fetched audio so a tap can start it.
      if (auto && isAutoplayBlocked(error)) {
        setStatus("blocked");
        return;
      }
      fail(error);
    }
  }, [available, beginError, maxChars, releaseAudio, stop, t, token]);

  const pause = useCallback(() => {
    if (!audioRef.current) return;
    audioRef.current.pause();
    setStatus("paused");
  }, []);

  const resume = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    void audio.play().then(
      () => setStatus("playing"),
      () => setStatus("blocked"),
    );
  }, []);

  const speak = useCallback((message: { id: string; content: string }) => {
    void begin(message, false);
  }, [begin]);

  const noteDictation = useCallback(() => {
    dictatedDraftRef.current = true;
  }, []);

  const toggleReadAloud = useCallback(() => {
    // Muting also silences the reply that is already playing.
    if (readAloud) stop();
    writeLocalPreferences({ ...preferences, speechReadAloud: !readAloud });
  }, [preferences, readAloud, stop]);

  useLayoutEffect(() => {
    stop();
    streamedIdsRef.current.clear();
    spokenIdsRef.current.clear();
    promptIdRef.current = null;
    dictatedPromptRef.current = false;
    // The dictated draft survives navigation: a first prompt creates its chat.
    return stop;
  }, [sessionKey, stop]);

  useEffect(() => {
    if (!paneVisible || !available) stop();
  }, [available, paneVisible, stop]);

  useEffect(() => {
    const prompt = lastPrompt(messages);
    if (prompt && prompt.id !== promptIdRef.current) {
      promptIdRef.current = prompt.id;
      dictatedPromptRef.current = dictatedDraftRef.current;
      dictatedDraftRef.current = false;
    }
    const last = messages.at(-1);
    if (!last || last.role !== "assistant" || last.kind || last.activityKind) return;
    if (last.isStreaming) {
      streamedIdsRef.current.add(last.id);
      return;
    }
    // Replayed history was never streamed here, so it is never spoken on open.
    if (!streamedIdsRef.current.has(last.id) || spokenIdsRef.current.has(last.id)) return;
    // A reply is decided once, so enabling the toggle never reads an old answer.
    spokenIdsRef.current.add(last.id);
    if (!readAloud || !last.content.trim() || !speechAutoPlays(mode, dictatedPromptRef.current)) return;
    void begin(last, true);
  }, [begin, messages, mode, readAloud]);

  const value = useMemo<SpeechPlaybackContextValue>(() => ({
    available, readAloud, toggleReadAloud, activeId, status, speak, pause, resume, stop, noteDictation,
  }), [activeId, available, noteDictation, pause, readAloud, resume, speak, status, stop, toggleReadAloud]);

  return <SpeechPlaybackContext.Provider value={value}>{children}</SpeechPlaybackContext.Provider>;
}
