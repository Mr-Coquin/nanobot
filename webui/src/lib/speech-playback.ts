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

const FIRST_CHUNK_CHARS = 160;
const NEXT_CHUNK_CHARS = 450;

/**
 * Split a reply into speakable pieces: a short first one so audio starts after
 * about a second, then larger ones that are synthesized while earlier ones play.
 * The whole reply is capped at maxChars; each piece fits one request line.
 */
export function speechChunks(text: string, maxChars: number): string[] {
  const capped = Array.from(text).slice(0, Math.max(0, maxChars)).join("");
  const sentences = capped
    .split(/(?<=[.!?…;:])\s+|\n+/u)
    .map((part) => part.trim())
    .filter(Boolean);
  const chunks: string[] = [];
  let current = "";
  for (const sentence of sentences) {
    const limit = chunks.length === 0 ? FIRST_CHUNK_CHARS : NEXT_CHUNK_CHARS;
    const joined = current ? `${current} ${sentence}` : sentence;
    if (current && joined.length > limit) {
      chunks.push(current);
      current = sentence;
    } else {
      current = joined;
    }
  }
  if (current) chunks.push(current);
  // A single sentence can still outgrow the request line; trim each piece.
  return chunks.map((chunk) => speechRequestText(chunk, NEXT_CHUNK_CHARS * 2)).filter((chunk) => chunk.trim());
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
