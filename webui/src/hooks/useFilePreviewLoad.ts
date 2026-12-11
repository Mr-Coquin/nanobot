import { useEffect, useRef, useState } from "react";

import type { FilePreviewPanelState } from "@/components/FilePreviewPanelView";
import { ApiError, fetchFilePreview } from "@/lib/api";
import type { FilePreviewPayload } from "@/lib/types";

interface FilePreviewLoadOptions {
  sessionKey: string;
  path: string;
  token: string;
  loadPreview?: (path: string) => Promise<FilePreviewPayload>;
  initialPreview?: FilePreviewPayload;
  onResolvePath?: (path: string, canonicalPath: string) => void;
  fetchPreview?: (token: string, sessionKey: string, path: string) => Promise<FilePreviewPayload>;
}

/** Loads one file preview, keeping the cached paint and credential-renewal semantics
 * shared by the side panel and the document dialog. */
export function useFilePreviewLoad({
  sessionKey,
  path,
  token,
  loadPreview,
  initialPreview,
  onResolvePath,
  fetchPreview = fetchFilePreview,
}: FilePreviewLoadOptions): FilePreviewPanelState {
  const [state, setState] = useState<FilePreviewPanelState>(() => initialPreview
    ? { status: "ready", payload: initialPreview } : { status: "loading" });
  // Cache aging must not restart an already open preview on unrelated rerenders.
  const initialPreviewRef = useRef(initialPreview);
  initialPreviewRef.current = initialPreview;
  // Credential renewal is not a new file selection. Read the current token only
  // when a session/path/loader change actually starts another request.
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const onResolvePathRef = useRef(onResolvePath);
  onResolvePathRef.current = onResolvePath;
  const fetchPreviewRef = useRef(fetchPreview);
  fetchPreviewRef.current = fetchPreview;

  useEffect(() => {
    let cancelled = false;
    const cached = initialPreviewRef.current;
    setState(previous => cached
      ? (previous.status === "ready" && previous.payload === cached ? previous : { status: "ready", payload: cached })
      : (previous.status === "loading" ? previous : { status: "loading" }));
    (loadPreview?.(path) ?? fetchPreviewRef.current(tokenRef.current, sessionKey, path))
      .then((payload) => {
        if (cancelled) return;
        setState(previous => previous.status === "ready" && previous.payload === payload
          ? previous : { status: "ready", payload });
        onResolvePathRef.current?.(path, payload.path);
      })
      .catch((error: unknown) => {
        if (!cancelled) setState({ status: "error",
          ...(error instanceof ApiError ? {
            message: error.message,
            code: error.code,
            downloadUrl: error.downloadUrl ?? undefined,
            routeMissing: error.status === 404 && /API route not found/i.test(error.message),
          } : {}),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [path, sessionKey, loadPreview]);

  return state;
}
