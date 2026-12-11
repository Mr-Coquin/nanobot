import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MessageSpeakButton } from "@/components/MessageBubble";
import { SpeechPlaybackProvider } from "@/components/thread/SpeechPlayback";
import { ThreadComposer } from "@/components/thread/ThreadComposer";
import { ToastProvider } from "@/components/ui/toast";
import { DEFAULT_LOCAL_PREFS, readLocalPreferences, writeLocalPreferences } from "@/lib/local-preferences";
import { speechChunks, speechNeedsMp3, speechRequestText } from "@/lib/speech-playback";
import type { SpeechSettingsPayload, UIMessage } from "@/lib/types";

const SPEECH: SpeechSettingsPayload = {
  enabled: true,
  mode: "voice-in",
  provider: "openai",
  model: null,
  voice: "alloy",
  max_chars: 1500,
  send_text: true,
  fallback: "audio",
  provider_configured: true,
  providers: [],
  speed: 1,
  format: "opus",
};

class MockAudio {
  static instances: MockAudio[] = [];
  static blocked = false;
  src: string;
  onended: (() => void) | null = null;
  pause = vi.fn();
  play = vi.fn(async () => {
    if (MockAudio.blocked) throw new DOMException("autoplay refused", "NotAllowedError");
  });

  constructor(src: string) {
    this.src = src;
    MockAudio.instances.push(this);
  }
}

function audioResponse() {
  return new Response(new Blob(["audio"], { type: "audio/ogg" }), {
    status: 200,
    headers: { "Content-Type": "audio/ogg" },
  });
}

const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
  async () => audioResponse(),
);

function mockVoiceRecorder() {
  const blob = new Blob(["voice"], { type: "audio/webm" });
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })) },
  });
  class FakeMediaRecorder {
    static isTypeSupported = vi.fn((type: string) => type === "audio/webm");
    state: RecordingState = "inactive";
    mimeType = blob.type;
    ondataavailable: ((event: BlobEvent) => void) | null = null;
    onstop: (() => void) | null = null;
    start() { this.state = "recording"; }
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({ data: blob } as BlobEvent);
      this.onstop?.();
    }
  }
  vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
  vi.stubGlobal("isSecureContext", true);
}

function message(id: string, role: UIMessage["role"], content: string, isStreaming = false): UIMessage {
  return { id, role, content, createdAt: 1, isStreaming };
}

function Harness({
  speech = SPEECH,
  messages,
  sessionKey = "websocket:chat-1",
  composer = false,
}: {
  speech?: SpeechSettingsPayload | null;
  messages: UIMessage[];
  sessionKey?: string | null;
  composer?: boolean;
}) {
  return (
    <ToastProvider>
      <SpeechPlaybackProvider speech={speech} token="token" sessionKey={sessionKey} messages={messages}>
        {messages.map((item) => <MessageSpeakButton key={item.id} message={item} />)}
        {composer ? (
          <ThreadComposer onSend={vi.fn()} onTranscribeAudio={vi.fn(async () => "dictated prompt")} />
        ) : null}
      </SpeechPlaybackProvider>
    </ToastProvider>
  );
}

async function dictate() {
  fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
  await screen.findByLabelText("Recording 0:00");
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 700));
  });
  fireEvent.click(await screen.findByRole("button", { name: "Stop recording" }));
  await waitFor(() => expect(screen.getByLabelText("Message input")).toHaveValue("dictated prompt"));
}

async function settle() {
  await act(async () => { await Promise.resolve(); });
}

beforeEach(() => {
  MockAudio.instances = [];
  MockAudio.blocked = false;
  fetchMock.mockClear();
  fetchMock.mockImplementation(async () => audioResponse());
  vi.stubGlobal("Audio", MockAudio);
  vi.stubGlobal("fetch", fetchMock);
  Object.defineProperty(URL, "createObjectURL", { configurable: true, value: vi.fn(() => "blob:speech") });
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: vi.fn() });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("speech playback", () => {
  it("requests mp3 only for WebKit browsers and caps the requested text", () => {
    expect(speechNeedsMp3("Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15")).toBe(true);
    expect(speechNeedsMp3("Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 CriOS/120 Mobile/15E148 Safari/604.1")).toBe(true);
    expect(speechNeedsMp3("Mozilla/5.0 (Windows NT 10.0) Chrome/120.0 Safari/537.36")).toBe(false);
    expect(speechNeedsMp3("Mozilla/5.0 (Linux; Android 14) Chrome/120.0 Mobile Safari/537.36")).toBe(false);

    expect(speechRequestText("short reply", 1500)).toBe("short reply");
    expect(speechRequestText("a".repeat(2000), 100)).toHaveLength(100);
    // Nine bytes per character once percent-encoded: the request line stays under 8 KiB.
    const capped = speechRequestText("漢".repeat(2000), 4000);
    expect(capped.length).toBeLessThan(700);
    expect(encodeURIComponent(capped).length).toBeLessThanOrEqual(6000);
  });

  it("shows loading, playing, pause and stop states and plays one message at a time", async () => {
    const first = message("a1", "assistant", "First reply.");
    const second = message("a2", "assistant", "Second reply.");
    render(<Harness messages={[first, second]} />);

    let release: (response: Response) => void = () => {};
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { release = resolve; }));
    fireEvent.click(screen.getAllByRole("button", { name: "Read aloud" })[0]);
    expect(await screen.findByRole("button", { name: "Preparing audio" })).toBeDisabled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain("/api/settings/speech/say?text=First+reply.");
    await act(async () => { release(audioResponse()); });

    const pause = await screen.findByRole("button", { name: "Pause" });
    expect(MockAudio.instances).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument();

    fireEvent.click(pause);
    expect(MockAudio.instances[0].pause).toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Resume" }));
    await screen.findByRole("button", { name: "Pause" });

    fireEvent.click(screen.getByRole("button", { name: "Read aloud" }));
    await waitFor(() => expect(MockAudio.instances).toHaveLength(2));
    expect(screen.getAllByRole("button", { name: "Pause" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Read aloud" })).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Read aloud" })).toHaveLength(2));
    expect(screen.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:speech");
  });

  it("reads the reply after a dictated prompt and stays quiet for typed prompts", async () => {
    mockVoiceRecorder();
    const prompt = message("u1", "user", "dictated prompt");
    const view = render(<Harness messages={[]} composer />);
    await dictate();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    view.rerender(<Harness messages={[prompt]} composer />);
    view.rerender(<Harness messages={[prompt, message("a1", "assistant", "Spoken reply.", true)]} composer />);
    view.rerender(<Harness messages={[prompt, message("a1", "assistant", "Spoken reply.")]} composer />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(String(fetchMock.mock.calls[0][0])).toContain("text=Spoken+reply.");
    await screen.findByRole("button", { name: "Pause" });

    const typed = message("u2", "user", "typed prompt");
    const answered = [prompt, message("a1", "assistant", "Spoken reply."), typed];
    view.rerender(<Harness messages={answered} composer />);
    view.rerender(<Harness messages={[...answered, message("a2", "assistant", "Quiet reply.", true)]} composer />);
    view.rerender(<Harness messages={[...answered, message("a2", "assistant", "Quiet reply.")]} composer />);
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("never replays history on open and honours always and off modes", async () => {
    const history = [message("u1", "user", "old prompt"), message("a1", "assistant", "Old reply.")];
    const always = { ...SPEECH, mode: "always" } as SpeechSettingsPayload;
    const view = render(<Harness messages={history} />);
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();

    const typed = message("u2", "user", "typed prompt");
    view.rerender(<Harness speech={always} messages={[...history, typed]} />);
    view.rerender(<Harness speech={always} messages={[...history, typed, message("a2", "assistant", "New reply.", true)]} />);
    view.rerender(<Harness speech={always} messages={[...history, typed, message("a2", "assistant", "New reply.")]} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    cleanup();
    fetchMock.mockClear();
    const off = { ...SPEECH, mode: "off" } as SpeechSettingsPayload;
    const prompt = message("u3", "user", "another prompt");
    const manual = render(<Harness speech={off} messages={[prompt]} />);
    manual.rerender(<Harness speech={off} messages={[prompt, message("a3", "assistant", "Manual only.", true)]} />);
    manual.rerender(<Harness speech={off} messages={[prompt, message("a3", "assistant", "Manual only.")]} />);
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Read aloud" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  });

  it("persists the read-aloud toggle per browser and overrides the configured mode", async () => {
    mockVoiceRecorder();
    writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS });
    const prompt = message("u1", "user", "dictated prompt");
    const view = render(<Harness messages={[]} composer />);
    expect(screen.getByRole("button", { name: "Voice replies on: click to mute" })).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(screen.getByRole("button", { name: "Voice replies on: click to mute" }));
    expect(readLocalPreferences().speechReadAloud).toBe(false);
    expect(screen.getByRole("button", { name: "Voice replies off: click to turn on" })).toHaveAttribute("aria-pressed", "false");

    await dictate();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    view.rerender(<Harness messages={[prompt, message("a1", "assistant", "Silent reply.", true)]} composer />);
    view.rerender(<Harness messages={[prompt, message("a1", "assistant", "Silent reply.")]} composer />);
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();

    // An explicit opt-in reads typed replies too, even in voice-in mode.
    fireEvent.click(screen.getByRole("button", { name: "Voice replies off: click to turn on" }));
    expect(readLocalPreferences().speechReadAloud).toBe(true);
    const typed = message("u2", "user", "typed prompt");
    const answered = [prompt, message("a1", "assistant", "Silent reply."), typed];
    view.rerender(<Harness messages={answered} composer />);
    view.rerender(<Harness messages={[...answered, message("a2", "assistant", "Loud reply.", true)]} composer />);
    view.rerender(<Harness messages={[...answered, message("a2", "assistant", "Loud reply.")]} composer />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(String(fetchMock.mock.calls[0][0])).toContain("text=Loud+reply.");
  });

  it("stops the playing reply when the composer toggle is muted", async () => {
    writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS });
    const reply = message("a1", "assistant", "Playing reply.");
    render(<Harness messages={[reply]} composer />);

    fireEvent.click(screen.getByRole("button", { name: "Read aloud" }));
    await screen.findByRole("button", { name: "Pause" });
    expect(MockAudio.instances).toHaveLength(1);

    const toggle = screen.getByRole("button", { name: "Voice replies on: click to mute" });
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(toggle);

    expect(readLocalPreferences().speechReadAloud).toBe(false);
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("button", { name: "Voice replies off: click to turn on" })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Pause" })).not.toBeInTheDocument());
    expect(MockAudio.instances[0].pause).toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Read aloud" })).toBeInTheDocument();
  });

  it("offers Tap to listen when autoplay is refused and plays on tap", async () => {
    mockVoiceRecorder();
    MockAudio.blocked = true;
    const prompt = message("u1", "user", "dictated prompt");
    const view = render(<Harness messages={[]} composer />);
    await dictate();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    view.rerender(<Harness messages={[prompt, message("a1", "assistant", "Blocked reply.", true)]} composer />);
    view.rerender(<Harness messages={[prompt, message("a1", "assistant", "Blocked reply.")]} composer />);

    const listen = await screen.findByRole("button", { name: "Tap to listen" });
    MockAudio.blocked = false;
    fireEvent.click(listen);
    await screen.findByRole("button", { name: "Pause" });
    expect(screen.queryByRole("button", { name: "Tap to listen" })).not.toBeInTheDocument();
  });

  it("hides voice output when speech is disabled or unconfigured", () => {
    const messages = [message("a1", "assistant", "A reply.")];
    const view = render(<Harness speech={{ ...SPEECH, enabled: false }} messages={messages} composer />);
    expect(screen.queryByRole("button", { name: "Read aloud" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Voice replies on: click to mute" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Voice replies off: click to turn on" })).not.toBeInTheDocument();

    view.rerender(<Harness speech={{ ...SPEECH, provider_configured: false }} messages={messages} composer />);
    expect(screen.queryByRole("button", { name: "Read aloud" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Voice replies on: click to mute" })).not.toBeInTheDocument();

    view.rerender(<Harness speech={null} messages={messages} composer />);
    expect(screen.queryByRole("button", { name: "Read aloud" })).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stops playback when the chat changes or the thread unmounts", async () => {
    const reply = message("a1", "assistant", "A reply.");
    const view = render(<Harness messages={[reply]} />);
    fireEvent.click(screen.getByRole("button", { name: "Read aloud" }));
    await screen.findByRole("button", { name: "Pause" });

    view.rerender(<Harness messages={[reply]} sessionKey="websocket:chat-2" />);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Pause" })).not.toBeInTheDocument());
    expect(MockAudio.instances[0].pause).toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Read aloud" }));
    await screen.findByRole("button", { name: "Pause" });
    view.unmount();
    expect(MockAudio.instances.at(-1)!.pause).toHaveBeenCalled();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:speech");
  });

  it("reports a failed synthesis as a toast and returns to the idle action", async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ error: "provider down" }), {
      status: 502, headers: { "Content-Type": "application/json" },
    }));
    render(<Harness messages={[message("a1", "assistant", "A reply.")]} />);
    fireEvent.click(screen.getByRole("button", { name: "Read aloud" }));
    const alert = await screen.findByRole("alert");
    expect(alert.closest("[data-toast-tone=error]")).not.toBeNull();
    expect(alert).toHaveTextContent("Could not play this reply.");
    expect(alert).toHaveTextContent("provider down");
    await waitFor(() => expect(screen.getByRole("button", { name: "Read aloud" })).toBeEnabled());
  });

  it("starts with a short first piece and keeps the whole reply", () => {
    const sentence = "Это одно предложение для проверки озвучки.";
    const reply = Array.from({ length: 30 }, () => sentence).join(" ");
    const chunks = speechChunks(reply, 1500);
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks[0].length).toBeLessThanOrEqual(160);
    expect(chunks.join(" ")).toBe(reply);
    expect(speechChunks("Short.", 1500)).toEqual(["Short."]);
    expect(speechChunks("   ", 1500)).toEqual([]);
  });

  it("keeps the toggle choice when the browser refuses to store it", async () => {
    const { readLocalPreferences, writeLocalPreferences } = await import("@/lib/local-preferences");
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    try {
      writeLocalPreferences({ ...readLocalPreferences(), speechReadAloud: false });
      expect(readLocalPreferences().speechReadAloud).toBe(false);
    } finally {
      setItem.mockRestore();
      writeLocalPreferences({ ...readLocalPreferences(), speechReadAloud: null });
    }
    expect(readLocalPreferences().speechReadAloud).toBeNull();
  });

  it("keeps preference keys written by another build", async () => {
    const { readLocalPreferences, writeLocalPreferences } = await import("@/lib/local-preferences");
    const key = "nanobot-webui.settings-preferences";
    window.localStorage.setItem(key, JSON.stringify({ schemaVersion: 1, futureSetting: "kept" }));
    writeLocalPreferences({ ...readLocalPreferences(), speechReadAloud: false });
    const stored = JSON.parse(window.localStorage.getItem(key) ?? "{}") as Record<string, unknown>;
    expect(stored.futureSetting).toBe("kept");
    expect(stored.speechReadAloud).toBe(false);
    window.localStorage.removeItem(key);
  });
});
