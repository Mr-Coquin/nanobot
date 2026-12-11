import type { SpeechMode } from "./types";

/** Safari and iOS WebKit browsers cannot decode OGG/Opus, so they need MP3. */
export function speechNeedsMp3(userAgent: string): boolean {
  const ua = userAgent.toLowerCase();
  return ua.includes("safari") && !/chrome|chromium|edg|opr|android/.test(ua);
}

// The gateway reads the request line with an 8 KiB limit, and non-Latin text
// percent-encodes to nine bytes per character.
const SPEECH_QUERY_BUDGET = 6000;

/** Cap message text at speech.maxChars and at what fits in the request line. */
export function speechRequestText(text: string, maxChars: number): string {
  const chars = Array.from(text).slice(0, Math.max(0, maxChars));
  let end = chars.length;
  let encoded = encodeURIComponent(chars.join(""));
  if (encoded.length > SPEECH_QUERY_BUDGET) {
    end = Math.floor((end * SPEECH_QUERY_BUDGET) / encoded.length);
    while (end > 0) {
      encoded = encodeURIComponent(chars.slice(0, end).join(""));
      if (encoded.length <= SPEECH_QUERY_BUDGET) break;
      end -= 1;
    }
  }
  return chars.slice(0, end).join("");
}

/**
 * Resolve the reply mode for this browser: an explicit toggle overrides the
 * configured mode, an untouched toggle follows it.
 */
export function speechAutoMode(mode: SpeechMode, preference: boolean | null): SpeechMode {
  if (preference === true) return "always";
  if (preference === false) return "off";
  return mode;
}

export function speechAutoPlays(mode: SpeechMode, dictated: boolean): boolean {
  return mode === "always" || (mode === "voice-in" && dictated);
}
