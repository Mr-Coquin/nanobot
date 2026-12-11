import { useContext } from "react";
import { useTranslation } from "react-i18next";
import { Browser } from "@/icons";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { BrowserPanelContext } from "./browser-panel-context";

/** Native card for browser_request_human: the reason plus an Open browser action. */
export function BrowserHandoffRow({ reason, anchorIndex, error = false }: {
  reason: string;
  anchorIndex?: number;
  error?: boolean;
}) {
  const { t } = useTranslation();
  const openBrowser = useContext(BrowserPanelContext);
  return (
    <div data-trajectory-anchor={anchorIndex} data-testid="browser-handoff-row" className="min-w-0 px-1.5 py-1">
      <div
        className={cn(
          "flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-compact border px-2.5 py-1.5",
          error ? "border-destructive/40 bg-destructive/5" : "border-border/60 bg-muted/30",
        )}
      >
        <Browser className={cn("h-3.5 w-3.5 shrink-0", error ? "text-destructive/85" : "text-muted-foreground")} aria-hidden />
        <span className={cn("shrink-0 text-[12px] font-medium leading-5", error && "text-destructive/85")}>
          {t("browserView.handoffTitle")}
        </span>
        {reason ? (
          <span className="min-w-0 flex-1 truncate text-[12px] leading-5 text-muted-foreground" title={reason}>
            {reason}
          </span>
        ) : null}
        {openBrowser ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={openBrowser}
            className="h-6 shrink-0 rounded-full px-2.5 text-[11.5px] font-medium text-content-link hover:text-content-link-hover"
          >
            {t("browserView.handoffOpen")}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
