import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { BlurMorph } from "@/components/ui/motion-primitives";
import { SidebarPanelActionsContext } from "@/components/ui/sidebar-panel";
import { useTranslation } from "react-i18next";
import { AlertCircle } from "@/icons";

import { CodeBlock } from "@/components/CodeBlock";
import { MarkdownText } from "@/components/MarkdownText";
import { ImageLightbox } from "@/components/ImageLightbox";
import { fileKindForPath, splitFilePath } from "@/components/FileReferenceChip";
import type { FilePreviewPayload } from "@/lib/types";

// A rendered document stays inert: no scripts, no same-origin access, no forms
// or popups, no navigation, and no request that could reach the gateway with
// credentials.
const HTML_PREVIEW_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; form-action 'none'; navigate-to 'none'; base-uri 'none'; frame-ancestors 'none'";
const HTML_PREVIEW_META = `<meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP}">`;

// The frame may still navigate itself, so every element that can do it is
// made inert. A start tag is matched with its quoted values whole, and a tag
// that the file ends inside is matched too: a browser reads it as a tag anyway.
const NAVIGATING_TAG_RE = /<(meta|base|a|area)\b((?:"[^"]*"|'[^']*'|[^>"'])*)(>|$)/gi;
const ATTRIBUTE_RE = /([^\s=/]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s>]*))?/g;
const INERT_ATTRIBUTES = new Set(["href", "xlink:href", "target", "ping"]);

/** Rewrite one start tag so that it cannot navigate the frame. */
function inertTag(name: string, attributes: string, terminator: string): string | null {
  const tag = name.toLowerCase();
  if (tag === "base") return null;
  if (tag === "meta") {
    let equiv = "";
    ATTRIBUTE_RE.lastIndex = 0;
    let attribute: RegExpExecArray | null;
    while ((attribute = ATTRIBUTE_RE.exec(attributes)) !== null) {
      if (attribute[1].toLowerCase() === "http-equiv") {
        equiv = (attribute[2] ?? "").replace(/^["']|["']$/g, "").trim().toLowerCase();
      }
    }
    // A refresh or a location header would leave the frame for another page.
    return equiv === "refresh" || equiv === "location" ? null : `<meta${attributes}${terminator}`;
  }
  // A link without href cannot navigate, whatever the reader clicks.
  const kept = attributes.replace(ATTRIBUTE_RE, (whole: string, key: string) =>
    INERT_ATTRIBUTES.has(key.toLowerCase()) ? "" : whole);
  return `<${tag}${kept}${terminator}`;
}

/** Put the policy first in the document, so it governs everything that follows. */
function sandboxedHtmlDocument(source: string): string {
  const inert = source.replace(
    NAVIGATING_TAG_RE,
    (_whole: string, name: string, attributes: string, terminator: string) =>
      inertTag(name, attributes, terminator) ?? "",
  );
  const head = /<head[^>]*>/i.exec(inert);
  if (head) return `${inert.slice(0, head.index + head[0].length)}${HTML_PREVIEW_META}${inert.slice(head.index + head[0].length)}`;
  const html = /<html[^>]*>/i.exec(inert);
  if (html) return `${inert.slice(0, html.index + html[0].length)}<head>${HTML_PREVIEW_META}</head>${inert.slice(html.index + html[0].length)}`;
  return `${HTML_PREVIEW_META}${inert}`;
}

export type FilePreviewPanelState =
  | { status: "loading" }
  | { status: "error"; message?: string; routeMissing?: boolean }
  | { status: "ready"; payload: FilePreviewPayload };

export function FilePreviewPanelView({ path, state, imageOpen, onImageOpenChange, onImageError, onOpenFilePreview }: {
  path: string;
  state: FilePreviewPanelState;
  imageOpen: boolean;
  onImageOpenChange: (open: boolean) => void;
  onImageError: () => void;
  onOpenFilePreview?: (path: string) => void;
}) {
  const { t } = useTranslation();
  const actionsHost = useContext(SidebarPanelActionsContext);
  const [mode, setMode] = useState<"preview" | "source">("preview");
  // Another file opens in the rendered view again, never in the source it left.
  useEffect(() => { setMode("preview"); }, [path]);
  const scrollRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [mode]);
  const previewKind = fileKindForPath(path);
  const displayPath = state.status === "ready" ? state.payload.display_path : path;
  const markdown = state.status === "ready" && state.payload.kind !== "image"
    && state.payload.language === "markdown";
  const html = state.status === "ready" && state.payload.kind !== "image"
    && fileKindForPath(displayPath) === "html";
  const { name } = splitFilePath(displayPath);
  const fileName = name || displayPath;
  const errorMessage = state.status === "error"
    ? (state.routeMissing
      ? t("filePreview.routeMissing", {
          defaultValue: "File preview needs the latest gateway. Restart nanobot gateway and try again.",
        })
      : state.message ?? t("filePreview.failed", { defaultValue: "Could not preview this file." }))
    : null;

  const modeLabel = t(mode === "preview"
    ? "filePreview.source"
    : html ? "filePreview.rendered" : "filePreview.preview");
  const modeControl = <button type="button" onClick={() => setMode(value => value === "preview" ? "source" : "preview")}
    className="touch-target inline-flex h-8 items-center justify-center rounded-control px-3 text-xs text-muted-foreground transition-[color,background-color,transform] duration-150 hover:bg-muted/60 hover:text-foreground motion-safe:active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
    <BlurMorph contentKey={mode}>{modeLabel}</BlurMorph>
  </button>;
  const contentKey = state.status === "ready" ? `${state.status}:${mode}` : state.status;

  return (
    <section aria-label={t("filePreview.aria")} data-testid="file-preview-panel" className="flex min-h-0 flex-1 flex-col">
          {(markdown || html) && (actionsHost ? createPortal(modeControl, actionsHost) : <div className="flex shrink-0 justify-end px-4 py-2">{modeControl}</div>)}
          <div ref={scrollRef} data-file-preview-scroll tabIndex={0}
            className="min-h-0 flex-1 overflow-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60">
            <BlurMorph contentKey={contentKey} variant="block" className="min-h-full">
            {state.status === "loading" ? (
              <div role="status" aria-label={t("filePreview.loading", { defaultValue: "Loading preview..." })}
                className="h-full" aria-busy="true">
                <span className="sr-only">{t("filePreview.loading", { defaultValue: "Loading preview..." })}</span>
                <div aria-hidden className="h-full animate-pulse [animation-duration:900ms] motion-reduce:animate-none">
                  {previewKind === "image" ? <div className="flex h-full items-center justify-center p-4">
                    <div className="aspect-[8/5] w-full max-w-sm rounded-compact bg-muted/40" />
                  </div> : <>
                    {previewKind === "markdown" && !actionsHost ? <div className="flex justify-end px-4 py-2">
                      <div className="touch-target inline-flex h-8 items-center rounded-control bg-muted/40 px-3 text-xs">
                        <span className="invisible">{modeLabel}</span>
                      </div>
                    </div> : null}
                    {previewKind === "markdown" && mode === "preview" ? <div className="markdown-content px-5 pb-6 pt-1 sm:px-6">
                      <h1 data-file-preview-heading-skeleton className="flex h-[1lh] items-center"><div className="h-[0.75em] w-2/3 rounded bg-muted/40" /></h1>
                      {["w-full", "w-5/6", "w-3/4"].map((width) => <div key={width} className="mt-4 flex h-[1lh] items-center">
                        <div className={`h-3 rounded bg-muted/40 ${width}`} />
                      </div>)}
                    </div> : <div className="py-3 pl-2 pr-4 font-mono text-code">
                      {["w-2/3", "w-full", "w-5/6", "w-3/4", "w-1/2", "w-3/5"].map((width) => <div key={width} className="flex h-[1lh] items-center">
                        <div className="w-[calc(1ch+1.15rem)] shrink-0 pr-[1.15rem]"><div className="ml-auto h-3 w-2 rounded bg-muted/40" /></div>
                        <div className={`h-3 max-w-[calc(100%-1ch-1.15rem)] rounded bg-muted/40 ${width}`} />
                      </div>)}
                    </div>}
                  </>}
                </div>
              </div>
            ) : state.status === "error" ? (
              <div className="flex h-full items-center justify-center px-8 text-center text-sm text-muted-foreground">
                <div className="max-w-sm">
                  <AlertCircle
                    className="mx-auto mb-3 h-5 w-5 text-muted-foreground/70"
                    aria-hidden
                  />
                  <p>{errorMessage}</p>
                </div>
              </div>
            ) : state.payload.kind === "image" ? (
              <div className="flex min-h-full items-center justify-center p-4">
                <button type="button" aria-label={`${t("lightbox.open")}: ${fileName}`} onClick={() => onImageOpenChange(true)}
                  className="flex max-h-full max-w-full cursor-zoom-in items-center justify-center rounded-compact focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                  <img
                  src={state.payload.data_url}
                  alt={fileName}
                  className="max-h-full max-w-full object-contain"
                  onError={onImageError}
                  />
                </button>
                <ImageLightbox images={[{ url: state.payload.data_url, name: fileName }]} index={imageOpen ? 0 : null}
                  onIndexChange={() => {}} onOpenChange={onImageOpenChange} />
              </div>
            ) : (
              <div className="min-h-full">
                {state.payload.truncated ? (
                  <p className="px-5 pt-3 text-xs text-muted-foreground sm:px-6">
                    {t("filePreview.truncated", {
                      defaultValue: "Preview is truncated because this file is large.",
                    })}
                  </p>
                ) : null}
                {markdown && mode === "preview" ? (
                  <MarkdownText documentPath={state.payload.path} onOpenFilePreview={onOpenFilePreview}
                    className="px-5 pb-6 pt-1 [overflow-wrap:anywhere] sm:px-6 [&>:first-child]:mt-0">
                    {state.payload.content}
                  </MarkdownText>
                ) : html && mode === "preview" ? (
                  <iframe
                    title={fileName}
                    sandbox=""
                    referrerPolicy="no-referrer"
                    srcDoc={sandboxedHtmlDocument(state.payload.content)}
                    data-testid="file-preview-html"
                    className="h-[70vh] min-h-[20rem] w-full border-0 bg-white"
                  />
                ) : <CodeBlock
                  language={state.payload.language}
                  code={state.payload.content}
                  chrome="none"
                  highlight
                  showLineNumbers
                  wrapLongLines={false}
                  viewportHighlight
                  className="min-h-full"
                />}
              </div>
            )}
            </BlurMorph>
          </div>
    </section>
  );
}
