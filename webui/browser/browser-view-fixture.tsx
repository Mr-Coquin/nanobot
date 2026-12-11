import { useCallback, useRef, useState } from "react";

import { BrowserPanelView, type BrowserPanelViewState } from "@/components/BrowserPanelView";
import { Button } from "@/components/ui/button";
import { useFilePreviewResize } from "@/hooks/useFilePreviewResize";

type ViewMode = "connecting" | "connected" | "disconnected" | "error";

// Stands in for the noVNC canvas the real RFB client mounts into the host.
function paintDisplay(node: HTMLDivElement) {
  const canvas = document.createElement("canvas");
  canvas.width = 1366;
  canvas.height = 900;
  canvas.style.width = "100%";
  canvas.style.height = "100%";
  canvas.style.objectFit = "contain";
  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.fillStyle = "#1e293b";
    ctx.fillRect(0, 0, 1366, 900);
    ctx.fillStyle = "#38bdf8";
    ctx.font = "48px sans-serif";
    ctx.fillText("nanobot browser", 80, 120);
    ctx.fillStyle = "#e2e8f0";
    ctx.font = "28px sans-serif";
    ctx.fillText("example.com/login", 80, 220);
  }
  node.appendChild(canvas);
}

export function BrowserViewFixture() {
  const [mode, setMode] = useState<ViewMode>("connected");
  const [storedWidth, setStoredWidth] = useState(544);
  const shellRef = useRef<HTMLElement | null>(null);
  const setShell = useCallback((node: HTMLDivElement | null) => {
    shellRef.current = node;
  }, []);
  const { width, panelRef, startResize } = useFilePreviewResize(shellRef, true, storedWidth, setStoredWidth);
  const state: BrowserPanelViewState = mode === "error" ? { status: "error" } : { status: mode };
  const hostRef = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    node.replaceChildren();
    if (mode === "connected") paintDisplay(node);
  }, [mode]);
  return <main className="flex h-dvh flex-col gap-3 p-4">
    <div className="flex flex-wrap gap-2">
      <Button variant="outline" size="sm" onClick={() => setMode("connecting")}>Connecting</Button>
      <Button variant="outline" size="sm" onClick={() => setMode("connected")}>Connected</Button>
      <Button variant="outline" size="sm" onClick={() => setMode("disconnected")}>Disconnected</Button>
      <Button variant="outline" size="sm" onClick={() => setMode("error")}>Error</Button>
    </div>
    <div ref={setShell} className="thread-preview-layout relative flex min-h-0 flex-1 overflow-hidden rounded-control border">
      <BrowserPanelView
        state={state}
        width={width}
        panelRef={panelRef}
        hostRef={hostRef}
        onResizeStart={startResize}
        onClose={() => setMode("disconnected")}
        onReconnect={() => setMode("connecting")}
      />
    </div>
  </main>;
}
