import { useEffect, useId, useRef, useState, type PointerEvent, type Ref } from "react";
import { useTranslation } from "react-i18next";
import { SidebarPanel } from "@/components/ui/sidebar-panel";
import { sidePanelSurfaceClassName } from "@/components/ui/floating-surface";
import { ExternalLink, PanelRightClose, RefreshCw } from "@/icons";
import { isEmbeddableAppUrl } from "@/lib/external-apps";
import { cn } from "@/lib/utils";
import type { ExternalAppConfig } from "@/lib/types";

interface ExternalAppsPanelProps {
  apps: readonly ExternalAppConfig[];
  open: boolean;
  width: number;
  activeId: string | null;
  onSelect: (id: string) => void;
  onClose: () => void;
  panelRef?: Ref<HTMLElement>;
  onResizeStart: (event: PointerEvent<HTMLButtonElement>) => void;
}

const TOOLBAR_BUTTON =
  "touch-target inline-flex size-8 shrink-0 items-center justify-center rounded-control text-muted-foreground transition-[color,transform] duration-150 hover:text-foreground motion-safe:active:scale-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** Right-hand slot that embeds the configured external web apps. */
export function ExternalAppsPanel({
  apps,
  open,
  width,
  activeId,
  onSelect,
  onClose,
  panelRef,
  onResizeStart,
}: ExternalAppsPanelProps) {
  const { t } = useTranslation();
  const id = useId();
  const tabButtons = useRef(new Map<string, HTMLButtonElement>());
  const [reloadCount, setReloadCount] = useState(0);
  const activeIndex = apps.findIndex((app) => app.id === activeId);
  const resolvedIndex = activeIndex >= 0 ? activeIndex : 0;
  const activeApp = apps[resolvedIndex] ?? null;
  const safeUrl = activeApp && isEmbeddableAppUrl(activeApp.url) ? activeApp.url.trim() : null;

  // The reload action must remount a fresh frame, not navigate the old one.
  useEffect(() => { setReloadCount(0); }, [activeApp?.id]);

  return (
    <SidebarPanel
      ref={panelRef}
      aria-label={t("externalAppsPanel.title")}
      data-testid="external-apps-panel"
      width={width}
      open={open}
      contentClassName={sidePanelSurfaceClassName}
      header={<>
        {apps.length > 1 ? (
          <div
            role="tablist"
            aria-label={t("externalAppsPanel.title")}
            className="min-w-0 flex-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            <div className="flex w-max min-w-full items-center gap-1">
              {apps.map((app, index) => {
                const selected = app.id === activeApp?.id;
                return (
                  <button
                    key={app.id}
                    ref={(node) => {
                      if (node) tabButtons.current.set(app.id, node);
                      else tabButtons.current.delete(app.id);
                    }}
                    type="button"
                    role="tab"
                    id={`${id}-tab-${index}`}
                    aria-selected={selected}
                    aria-controls={`${id}-panel`}
                    tabIndex={selected ? 0 : -1}
                    title={app.url}
                    onClick={() => onSelect(app.id)}
                    onKeyDown={(event) => {
                      let next: number;
                      if (event.key === "ArrowRight") next = (index + 1) % apps.length;
                      else if (event.key === "ArrowLeft") next = (index - 1 + apps.length) % apps.length;
                      else if (event.key === "Home") next = 0;
                      else if (event.key === "End") next = apps.length - 1;
                      else return;
                      event.preventDefault();
                      onSelect(apps[next].id);
                      tabButtons.current.get(apps[next].id)?.focus();
                    }}
                    className={cn(
                      "touch-target flex h-8 shrink-0 items-center rounded-t-2xl px-3 text-[12.5px] font-medium leading-5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      selected ? "text-foreground" : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                    )}
                  >
                    <span className="truncate">{app.name}</span>
                  </button>
                );
              })}
            </div>
          </div>
        ) : (
          <p className="min-w-0 flex-1 truncate px-1.5 text-[12.5px] font-medium leading-5 text-foreground">
            {activeApp?.name}
          </p>
        )}
        <button
          type="button"
          className={TOOLBAR_BUTTON}
          onClick={() => setReloadCount((count) => count + 1)}
          aria-label={t("externalAppsPanel.reload")}
          title={t("externalAppsPanel.reload")}
        >
          <RefreshCw className="size-4" aria-hidden />
        </button>
        {safeUrl ? (
          <a
            className={TOOLBAR_BUTTON}
            href={safeUrl}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={t("externalAppsPanel.openInNewTab")}
            title={t("externalAppsPanel.openInNewTab")}
          >
            <ExternalLink className="size-4" aria-hidden />
          </a>
        ) : null}
        <button
          type="button"
          className={TOOLBAR_BUTTON}
          onClick={onClose}
          aria-label={t("externalAppsPanel.close")}
          title={t("externalAppsPanel.close")}
        >
          <PanelRightClose className="size-4" aria-hidden />
        </button>
      </>}
    >
      <button
        type="button"
        aria-label={t("filePreview.resize")}
        onPointerDown={onResizeStart}
        className="file-preview-resize group absolute inset-y-0 left-0 z-20 hidden w-2 cursor-col-resize touch-none justify-start focus-visible:outline-none"
      >
        <span
          aria-hidden
          className="h-full w-px bg-foreground/25 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
        />
      </button>
      <div
        role="tabpanel"
        id={`${id}-panel`}
        aria-labelledby={apps.length > 1 && activeApp ? `${id}-tab-${resolvedIndex}` : undefined}
        className="relative flex min-h-0 flex-1 flex-col outline-none"
      >
        {activeApp && safeUrl ? (
          <iframe
            key={`${activeApp.id}:${reloadCount}`}
            src={safeUrl}
            title={activeApp.name}
            referrerPolicy="no-referrer"
            className="h-full w-full flex-1 border-0 bg-background"
          />
        ) : (
          <div className="flex flex-1 items-center justify-center p-4">
            <p className="max-w-[240px] text-center text-[12.5px] leading-5 text-muted-foreground">
              {activeApp
                ? t("externalAppsPanel.invalidUrl")
                : t("settings.externalApps.empty")}
            </p>
          </div>
        )}
        <p className="shrink-0 px-3 pb-2 pt-1 text-[11px] leading-4 text-muted-foreground">
          {t("externalAppsPanel.embedHint")}
        </p>
      </div>
    </SidebarPanel>
  );
}
