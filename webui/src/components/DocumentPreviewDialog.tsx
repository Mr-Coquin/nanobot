import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertCircle, Download, ExternalLink, X } from "@/icons";

import { FileReferenceIcon, fileKindForPath, splitFilePath } from "@/components/FileReferenceChip";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useFilePreviewLoad } from "@/hooks/useFilePreviewLoad";
import { useObjectUrl } from "@/hooks/useObjectUrl";
import { fetchDocumentPreview } from "@/lib/api";
import { documentPreviewKind } from "@/lib/media";
import type { FilePreviewPayload } from "@/lib/types";

interface DocumentPreviewDialogProps {
  sessionKey: string;
  path: string;
  token: string;
  loadPreview?: (path: string) => Promise<FilePreviewPayload>;
  initialPreview?: FilePreviewPayload;
  onClose: () => void;
}

/** Large modal viewer for PDF and converted Office documents. Text, Markdown, code,
 * and images keep the side panel; only documents open here. Radix supplies the focus
 * trap and Escape handling; focus restore is explicit because there is no DialogTrigger
 * for Radix to return focus to. */
export function DocumentPreviewDialog({
  sessionKey,
  path,
  token,
  loadPreview,
  initialPreview,
  onClose,
}: DocumentPreviewDialogProps) {
  const { t } = useTranslation();
  // Capture the opener during the first render, before Radix's mount autofocus moves
  // focus into the dialog; restore it on close because the modal default focuses a
  // DialogTrigger that this programmatically opened dialog does not have.
  const [opener] = useState<HTMLElement | null>(() =>
    document.activeElement instanceof HTMLElement ? document.activeElement : null);
  const state = useFilePreviewLoad({
    sessionKey, path, token, loadPreview, initialPreview, fetchPreview: fetchDocumentPreview,
  });
  const payload = state.status === "ready" && state.payload.kind === "pdf" ? state.payload : null;
  const blob = useMemo(() => payload ? pdfBlobFromDataUrl(payload.data_url) : null, [payload]);
  const blobUrl = useObjectUrl(blob);
  // Fit the page to the dialog width in the built-in viewer; keep its zoom/page controls.
  const fitWidthUrl = blobUrl ? `${blobUrl}#view=FitH` : null;
  const displayPath = state.status === "ready" ? state.payload.display_path : path;
  const fileName = splitFilePath(displayPath).name || displayPath;
  const loadingLabel = documentPreviewKind(path) === "office"
    ? t("filePreview.document.converting", { defaultValue: "Converting document for preview" })
    : t("filePreview.loading", { defaultValue: "Loading preview" });
  const errorMessage = state.status === "error"
    ? (state.routeMissing
      ? t("filePreview.routeMissing", {
          defaultValue: "File preview needs the latest gateway. Restart nanobot gateway and try again.",
        })
      : documentErrorMessage(state.code, t)
        ?? state.message ?? t("filePreview.failed", { defaultValue: "Could not preview this file." }))
    : null;
  const downloadUrl = payload?.download_url ?? (state.status === "error" ? state.downloadUrl : null);
  const actionClassName = "touch-target inline-flex h-8 items-center gap-1.5 rounded-control px-2.5 text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent
        showCloseButton={false}
        aria-describedby={undefined}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (opener?.isConnected) opener.focus({ preventScroll: true });
        }}
        className="flex h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-none flex-col gap-0 overflow-hidden p-0 sm:h-[92dvh] sm:w-[min(96vw,1200px)] sm:max-w-[calc(100vw-2rem)]"
      >
        <div className="flex shrink-0 items-center gap-2 border-b border-foreground/[0.07] px-4 py-2.5 dark:border-white/[0.08]">
          <FileReferenceIcon kind={fileKindForPath(displayPath)} className="size-4 shrink-0 text-muted-foreground" />
          <DialogTitle className="min-w-0 flex-1 truncate text-sm font-semibold leading-5">{fileName}</DialogTitle>
          <div className="flex shrink-0 items-center gap-1">
            {fitWidthUrl ? (
              <a href={fitWidthUrl} target="_blank" rel="noopener noreferrer" className={actionClassName}
                aria-label={t("filePreview.document.openInNewTab", { defaultValue: "Open in new tab" })}>
                <ExternalLink aria-hidden className="size-4" />
                <span className="hidden sm:inline">{t("filePreview.document.openInNewTab", { defaultValue: "Open in new tab" })}</span>
              </a>
            ) : null}
            {downloadUrl ? (
              <a href={downloadUrl} download={fileName} className={actionClassName}
                aria-label={t("message.downloadAttachment", { name: fileName })}>
                <Download aria-hidden className="size-4" />
                <span className="hidden sm:inline">{t("filePreview.document.download", { defaultValue: "Download document" })}</span>
              </a>
            ) : null}
            <DialogClose
              aria-label={t("common.close")}
              className="touch-target inline-flex size-8 items-center justify-center rounded-control text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              <X aria-hidden className="size-4" />
            </DialogClose>
          </div>
        </div>
        <div className="min-h-0 flex-1">
          {state.status === "loading" ? (
            <div role="status" aria-label={loadingLabel} aria-busy="true" className="h-full">
              <span className="sr-only">{loadingLabel}</span>
              <div aria-hidden className="h-full animate-pulse bg-muted/30 motion-reduce:animate-none" />
            </div>
          ) : state.status === "error" ? (
            <div className="flex h-full items-center justify-center px-8 text-center text-sm text-muted-foreground">
              <div className="max-w-sm">
                <AlertCircle className="mx-auto mb-3 h-5 w-5 text-muted-foreground/70" aria-hidden />
                <p>{errorMessage}</p>
                {state.downloadUrl ? (
                  <a href={state.downloadUrl} download={fileName}
                    className="mt-4 inline-flex items-center gap-1.5 rounded-control px-3 py-1.5 text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                    <Download aria-hidden className="size-4" />
                    {t("filePreview.document.download", { defaultValue: "Download document" })}
                  </a>
                ) : null}
              </div>
            </div>
          ) : fitWidthUrl ? (
            <iframe src={fitWidthUrl} title={t("filePreview.document.viewerAria", { defaultValue: "Document preview" })}
              className="h-full w-full border-0 bg-white" />
          ) : blob ? (
            <div aria-hidden className="h-full animate-pulse bg-muted/30 motion-reduce:animate-none" />
          ) : (
            <div className="flex h-full items-center justify-center px-8 text-center text-sm text-muted-foreground">
              {t("filePreview.failed", { defaultValue: "Could not preview this file." })}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function documentErrorMessage(
  code: string | undefined, t: ReturnType<typeof useTranslation>["t"],
): string | null {
  switch (code) {
    case "office_converter_missing":
      return t("filePreview.document.converterMissing", {
        defaultValue: "Previewing this document needs LibreOffice on the server. Install it on the host, or build the Docker image with NANOBOT_SYSTEM_TOOLS=office.",
      });
    case "office_conversion_failed":
      return t("filePreview.document.conversionFailed", {
        defaultValue: "This document could not be converted for preview. Download it to open on your device.",
      });
    case "office_conversion_timeout":
      return t("filePreview.document.conversionTimeout", {
        defaultValue: "Document conversion timed out. Download it to open on your device.",
      });
    default:
      return null;
  }
}

function pdfBlobFromDataUrl(dataUrl: string): Blob | null {
  if (!dataUrl.startsWith("data:")) return null;
  const comma = dataUrl.indexOf(",");
  if (comma < 0) return null;
  const mime = /^data:([^;,]+)/.exec(dataUrl)?.[1] ?? "application/pdf";
  try {
    const binary = atob(dataUrl.slice(comma + 1));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return new Blob([bytes], { type: mime });
  } catch {
    return null;
  }
}
