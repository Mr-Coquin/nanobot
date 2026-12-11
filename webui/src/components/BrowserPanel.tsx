import { useCallback, useEffect, useRef, useState, type PointerEvent, type Ref } from "react";
import { useTranslation } from "react-i18next";
import type RFB from "@novnc/novnc";
import { BrowserPanelView, type BrowserPanelViewState } from "@/components/BrowserPanelView";
import { useToast } from "@/components/ui/toast";
import { deriveWsUrl } from "@/lib/bootstrap";
import type { NanobotClient } from "@/lib/nanobot-client";
import type { BrowserViewTicket } from "@/lib/types";

interface BrowserPanelProps {
  client: NanobotClient;
  width: number;
  isClosing?: boolean;
  panelRef?: Ref<HTMLElement>;
  onResizeStart: (event: PointerEvent<HTMLButtonElement>) => void;
  onClose: () => void;
  /** Re-probe display availability after a disconnect or failure. */
  onUnavailable: () => void;
}

/** Owns the one-time ticket and the noVNC session; the view only presents state. */
export function BrowserPanel({ client, width, isClosing, panelRef, onResizeStart, onClose, onUnavailable }: BrowserPanelProps) {
  const { t } = useTranslation();
  const showToast = useToast();
  const [state, setState] = useState<BrowserPanelViewState>({ status: "connecting" });
  const [attempt, setAttempt] = useState(0);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const onUnavailableRef = useRef(onUnavailable);
  onUnavailableRef.current = onUnavailable;
  const showToastRef = useRef(showToast);
  showToastRef.current = showToast;
  const tRef = useRef(t);
  tRef.current = t;
  const hadFailureRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    let rfb: RFB | null = null;
    setState({ status: "connecting" });
    void (async () => {
      const ticket = await client.requestMutation<BrowserViewTicket>("browser_view.ticket", {});
      if (cancelled) return;
      const { default: RFBClient } = await import("@novnc/novnc");
      const host = hostRef.current;
      if (cancelled || !host) return;
      host.replaceChildren();
      const url = deriveWsUrl(ticket.ws_path, ticket.token, ticket.ws_url);
      const session = new RFBClient(host, url, { wsProtocols: ["binary"] });
      rfb = session;
      session.scaleViewport = true;
      session.resizeSession = false;
      session.addEventListener("connect", () => {
        if (cancelled) return;
        setState({ status: "connected" });
        if (hadFailureRef.current) {
          hadFailureRef.current = false;
          showToastRef.current?.({
            tone: "success",
            message: tRef.current("browserView.reconnected"),
            dedupeKey: "browser-view-reconnected",
          });
        }
      });
      session.addEventListener("disconnect", () => {
        if (cancelled) return;
        hadFailureRef.current = true;
        setState({ status: "disconnected" });
        onUnavailableRef.current();
      });
      session.addEventListener("securityfailure", (event) => {
        if (cancelled) return;
        hadFailureRef.current = true;
        setState({ status: "error", message: event.detail.reason });
        onUnavailableRef.current();
      });
    })().catch((error: unknown) => {
      if (cancelled) return;
      hadFailureRef.current = true;
      setState({
        status: "error",
        message: error instanceof Error && error.message ? error.message : undefined,
      });
      onUnavailableRef.current();
    });
    return () => {
      cancelled = true;
      rfb?.disconnect();
    };
  }, [attempt, client]);

  const reconnect = useCallback(() => setAttempt((value) => value + 1), []);
  return (
    <BrowserPanelView
      state={state}
      width={width}
      isClosing={isClosing}
      panelRef={panelRef}
      hostRef={hostRef}
      onResizeStart={onResizeStart}
      onClose={onClose}
      onReconnect={reconnect}
    />
  );
}
