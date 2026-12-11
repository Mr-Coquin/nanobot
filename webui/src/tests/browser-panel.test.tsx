import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BrowserPanel } from "@/components/BrowserPanel";
import { ToastProvider } from "@/components/ui/toast";
import { setAppLanguage } from "@/i18n";
import type { NanobotClient } from "@/lib/nanobot-client";
import type { BrowserViewTicket } from "@/lib/types";

const { FakeRFB, sessions } = vi.hoisted(() => {
  type Listener = (event: { type: string; detail?: unknown }) => void;
  class FakeRFB {
    static sessions: FakeRFB[] = [];
    target: HTMLElement;
    url: string;
    options: { wsProtocols?: string[] };
    listeners = new Map<string, Set<Listener>>();
    scaleViewport = false;
    resizeSession = false;
    viewOnly = false;
    disconnected = false;
    constructor(target: HTMLElement, url: string, options: { wsProtocols?: string[] }) {
      this.target = target;
      this.url = url;
      this.options = options;
      FakeRFB.sessions.push(this);
    }
    addEventListener(type: string, listener: Listener) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type)!.add(listener);
    }
    removeEventListener() {}
    disconnect() {
      this.disconnected = true;
    }
    emit(type: "connect" | "disconnect" | "securityfailure", detail?: { reason?: string }) {
      for (const listener of this.listeners.get(type) ?? []) listener({ type, detail });
    }
  }
  return { FakeRFB, sessions: FakeRFB.sessions };
});

vi.mock("@novnc/novnc", () => ({ default: FakeRFB }));

const ticket: BrowserViewTicket = {
  token: "nbwt_view",
  expires_in: 300,
  ws_path: "/webui/browser-view",
  ws_url: "ws://127.0.0.1:8765/webui/browser-view",
};

function makeClient() {
  return {
    requestMutation: vi.fn().mockResolvedValue({ ...ticket }),
  } as unknown as NanobotClient;
}

function view(client: NanobotClient, onUnavailable: () => void = vi.fn()) {
  return (
    <ToastProvider>
      <BrowserPanel
        client={client}
        width={640}
        onResizeStart={() => {}}
        onClose={() => {}}
        onUnavailable={onUnavailable}
      />
    </ToastProvider>
  );
}

describe("BrowserPanel", () => {
  beforeEach(async () => {
    cleanup();
    sessions.length = 0;
    await setAppLanguage("en");
  });
  afterEach(cleanup);

  it("starts a noVNC session with a one-time ticket and disconnects it on unmount", async () => {
    const client = makeClient();
    const { unmount } = render(view(client));
    await screen.findByRole("status");
    await waitFor(() => expect(sessions.length).toBe(1));
    const session = sessions[0]!;
    expect(client.requestMutation).toHaveBeenCalledWith("browser_view.ticket", {});
    expect(session.url).toBe("ws://127.0.0.1:8765/webui/browser-view?token=nbwt_view");
    expect(session.options.wsProtocols).toEqual(["binary"]);
    expect(session.scaleViewport).toBe(true);
    expect(session.resizeSession).toBe(false);
    expect(session.target.querySelector("canvas")).toBeNull();

    act(() => session.emit("connect"));
    await waitFor(() => expect(screen.queryByRole("status")).not.toBeInTheDocument());

    unmount();
    expect(session.disconnected).toBe(true);
  });

  it("shows a reconnect toast when the view drops, then reconnects with a fresh ticket", async () => {
    const client = makeClient();
    const onUnavailable = vi.fn();
    render(view(client, onUnavailable));
    await waitFor(() => expect(sessions.length).toBe(1));
    const first = sessions[0]!;
    act(() => first.emit("connect"));
    await waitFor(() => expect(screen.queryByRole("status")).not.toBeInTheDocument());

    act(() => first.emit("disconnect"));
    await screen.findByRole("alert");
    expect(screen.getByText("Browser view disconnected.")).toBeInTheDocument();
    expect(onUnavailable).toHaveBeenCalled();
    expect(first.disconnected).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    await waitFor(() => expect(sessions.length).toBe(2));
    expect(client.requestMutation).toHaveBeenCalledTimes(2);
    act(() => sessions[1]!.emit("connect"));
    // The recovery notice mentions the restored session once.
    await screen.findByText("Browser view reconnected.");
    await waitFor(() => expect(screen.queryByText("Browser view disconnected.")).not.toBeInTheDocument());
  });

  it("surfaces ticket and handshake failures through the panel toast", async () => {
    const failing = {
      requestMutation: vi.fn().mockRejectedValue(new Error("browser view unavailable")),
    } as unknown as NanobotClient;
    const onUnavailable = vi.fn();
    render(view(failing, onUnavailable));
    await screen.findByRole("alert");
    expect(screen.getByText("browser view unavailable")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeInTheDocument();
    expect(onUnavailable).toHaveBeenCalled();

    cleanup();
    sessions.length = 0;

    const security = makeClient();
    render(view(security));
    await waitFor(() => expect(sessions.length).toBe(1));
    act(() => sessions[0]!.emit("securityfailure", { reason: "VNC server closed connection" }));
    await screen.findByRole("alert");
    expect(screen.getByText("VNC server closed connection")).toBeInTheDocument();
  });
});
