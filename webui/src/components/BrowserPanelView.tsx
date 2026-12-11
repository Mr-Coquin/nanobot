import type { PointerEvent, Ref } from "react";
import { useTranslation } from "react-i18next";
import { Browser, X } from "@/icons";
import { SidebarPanel } from "@/components/ui/sidebar-panel";
import { LocalToastViewport, PersistentToast } from "@/components/ui/toast";
import { sidePanelSurfaceClassName } from "@/components/ui/floating-surface";

export type BrowserPanelViewState =
  | { status: "connecting" }
  | { status: "connected" }
  | { status: "disconnected" }
  | { status: "error"; message?: string };

/** Presentation only: the RFB client and its credentials live in BrowserPanel. */
export function BrowserPanelView({ state, width, isClosing = false, panelRef, hostRef, onResizeStart, onClose, onReconnect }: {
  state: BrowserPanelViewState;
  width: number;
  isClosing?: boolean;
  panelRef?: Ref<HTMLElement>;
  hostRef: Ref<HTMLDivElement>;
  onResizeStart: (event: PointerEvent<HTMLButtonElement>) => void;
  onClose: () => void;
  onReconnect: () => void;
}) {
  const { t } = useTranslation();
  const failed = state.status === "disconnected" || state.status === "error";
  const failureMessage = state.status === "error" && state.message
    ? state.message
    : t("browserView.disconnected");
  return (
    <SidebarPanel
      ref={panelRef}
      aria-label={t("browserView.title")}
      data-testid="browser-pane"
      data-browser-view-panel
      width={width}
      isClosing={isClosing}
      contentClassName={sidePanelSurfaceClassName}
      header={<>
        <div className="flex min-w-0 flex-1 items-center gap-1.5 px-1.5 text-[12.5px] font-medium leading-5">
          <Browser className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="truncate">{t("browserView.title")}</span>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t("browserView.close")}
          title={t("browserView.close")}
          className="touch-target inline-flex size-8 shrink-0 items-center justify-center rounded-control text-muted-foreground transition-[color,transform] duration-150 hover:text-foreground motion-safe:active:scale-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X className="size-3.5" aria-hidden />
        </button>
      </>}
    >
      <button
        type="button"
        aria-label={t("browserView.resize")}
        onPointerDown={onResizeStart}
        className="file-preview-resize group absolute inset-y-0 left-0 z-20 hidden w-2 cursor-col-resize touch-none justify-start focus-visible:outline-none"
      >
        <span aria-hidden className="h-full w-px bg-foreground/25 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" />
      </button>
      <section
        aria-label={t("browserView.aria")}
        data-testid="browser-panel"
        className="relative flex min-h-0 flex-1 flex-col"
      >
        <LocalToastViewport surface="preview">
          {failed ? (
            <PersistentToast
              tone="error"
              message={failureMessage}
              action={{ label: t("browserView.reconnect"), run: onReconnect }}
              secondaryAction={{ label: t("common.close"), run: onClose }}
            />
          ) : null}
        </LocalToastViewport>
        <div ref={hostRef} data-browser-view-host className="min-h-0 flex-1 overflow-hidden" />
        {state.status === "connecting" ? (
          <div
            role="status"
            aria-busy="true"
            aria-label={t("browserView.connecting")}
            className="absolute inset-0"
          >
            <span className="sr-only">{t("browserView.connecting")}</span>
            <div aria-hidden className="h-full w-full animate-pulse bg-muted/40 [animation-duration:900ms] motion-reduce:animate-none" />
          </div>
        ) : null}
      </section>
    </SidebarPanel>
  );
}
