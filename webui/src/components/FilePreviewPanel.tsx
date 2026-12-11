import { useCallback, useEffect, useState } from "react";
import { FilePreviewPanelView } from "@/components/FilePreviewPanelView";
import { useFilePreviewLoad } from "@/hooks/useFilePreviewLoad";
import type { FilePreviewPayload } from "@/lib/types";

interface FilePreviewPanelProps {
  sessionKey: string;
  path: string;
  token: string;
  loadPreview?: (path: string) => Promise<FilePreviewPayload>;
  initialPreview?: FilePreviewPayload;
  onOpenFilePreview?: (path: string) => void;
  onResolvePath?: (path: string, canonicalPath: string) => void;
}

export function FilePreviewPanel({
  sessionKey,
  path,
  token,
  loadPreview,
  initialPreview,
  onOpenFilePreview,
  onResolvePath,
}: FilePreviewPanelProps) {
  const loaded = useFilePreviewLoad({ sessionKey, path, token, loadPreview, initialPreview, onResolvePath });
  const [imageOpen, setImageOpen] = useState(false);
  const [imageFailed, setImageFailed] = useState(false);
  useEffect(() => {
    setImageOpen(false);
    setImageFailed(false);
  }, [path, sessionKey, loadPreview]);

  const reportImageError = useCallback(() => setImageFailed(true), []);
  const state = imageFailed ? { status: "error" as const } : loaded;
  return <FilePreviewPanelView key={`${sessionKey}:${path}`} path={path} state={state} imageOpen={imageOpen}
    onOpenFilePreview={onOpenFilePreview}
    onImageOpenChange={setImageOpen} onImageError={reportImageError} />;
}
