import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { AttachmentTile } from "@/components/AttachmentTile";
import { FilePreviewPanel } from "@/components/FilePreviewPanel";
import { preloadMarkdownText } from "@/components/MarkdownText";
import { setAppLanguage } from "@/i18n";
import { ApiError } from "@/lib/api";
import type { FilePreviewPayload } from "@/lib/types";

vi.mock("@/components/CodeBlock", () => ({
  CodeBlock: vi.fn(({ code }: { code: string }) => <pre data-testid="mock-code-block">{code}</pre>),
}));

const PDF_DATA_URL = `data:application/pdf;base64,${btoa("%PDF-1.4 inline")}`;

function pdfPayload(overrides: Partial<Extract<FilePreviewPayload, { kind: "pdf" }>> = {}): FilePreviewPayload {
  return {
    kind: "pdf",
    path: "/workspace/report.pdf",
    display_path: "report.pdf",
    project_path: "/workspace",
    size: 16,
    mime_type: "application/pdf",
    data_url: PDF_DATA_URL,
    download_url: "/api/media/sig/report",
    ...overrides,
  };
}

describe("document preview", () => {
  beforeAll(preloadMarkdownText);

  beforeEach(async () => {
    cleanup();
    await setAppLanguage("en");
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: vi.fn(() => "blob:pdf-test") });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: vi.fn() });
  });
  afterEach(cleanup);

  it("opens PDF inline with download and open-in-new-tab actions", async () => {
    const loadPreview = vi.fn().mockResolvedValue(pdfPayload());
    render(<FilePreviewPanel sessionKey="websocket:a" path="report.pdf" token="test" loadPreview={loadPreview} />);

    const frame = await screen.findByTitle("Document preview");
    expect(frame.tagName).toBe("IFRAME");
    expect(frame).toHaveAttribute("src", "blob:pdf-test");
    expect(URL.createObjectURL).toHaveBeenCalled();

    const download = screen.getByRole("link", { name: "Download report.pdf" });
    expect(download).toHaveAttribute("href", "/api/media/sig/report");
    expect(download).toHaveAttribute("download", "report.pdf");
    const openTab = screen.getByRole("link", { name: "Open in new tab" });
    expect(openTab).toHaveAttribute("href", "blob:pdf-test");
    expect(openTab).toHaveAttribute("target", "_blank");
    expect(screen.queryByTestId("mock-code-block")).not.toBeInTheDocument();
  });

  it("shows a converting state for Office documents, then the viewer", async () => {
    let resolve!: (payload: FilePreviewPayload) => void;
    const loadPreview = vi.fn(() => new Promise<FilePreviewPayload>((r) => { resolve = r; }));
    render(<FilePreviewPanel sessionKey="websocket:a" path="report.docx" token="test" loadPreview={loadPreview} />);

    expect(await screen.findByRole("status")).toHaveAccessibleName("Converting document for preview");
    expect(screen.queryByTitle("Document preview")).not.toBeInTheDocument();

    await act(async () => resolve(pdfPayload({ path: "/workspace/report.docx", display_path: "report.docx" })));
    expect(await screen.findByTitle("Document preview")).toHaveAttribute("src", "blob:pdf-test");
  });

  it("shows the converter-missing message with a download action", async () => {
    const loadPreview = vi.fn().mockRejectedValue(
      new ApiError(501, "LibreOffice is required to preview this document", "office_converter_missing", "/api/media/sig/report"),
    );
    render(<FilePreviewPanel sessionKey="websocket:a" path="report.docx" token="test" loadPreview={loadPreview} />);

    expect(await screen.findByText(
      "Previewing this document needs LibreOffice on the server. Install it on the host, or build the Docker image with NANOBOT_SYSTEM_TOOLS=office.",
    )).toBeInTheDocument();
    const download = screen.getByRole("link", { name: "Download document" });
    expect(download).toHaveAttribute("href", "/api/media/sig/report");
    expect(screen.queryByTitle("Document preview")).not.toBeInTheDocument();
  });

  it("shows conversion failure and timeout messages with download", async () => {
    const failed = vi.fn().mockRejectedValue(
      new ApiError(422, "document conversion failed", "office_conversion_failed", "/api/media/sig/report"),
    );
    const view = render(<FilePreviewPanel sessionKey="websocket:a" path="report.docx" token="test" loadPreview={failed} />);
    expect(await screen.findByText(
      "This document could not be converted for preview. Download it to open on your device.",
    )).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Download document" })).toHaveAttribute("href", "/api/media/sig/report");

    const timedOut = vi.fn().mockRejectedValue(
      new ApiError(504, "document conversion timed out", "office_conversion_timeout", "/api/media/sig/report"),
    );
    view.rerender(<FilePreviewPanel sessionKey="websocket:a" path="report.docx" token="test" loadPreview={timedOut} />);
    expect(await screen.findByText(
      "Document conversion timed out. Download it to open on your device.",
    )).toBeInTheDocument();
  });

  it("opens a document attachment through the preview callback", async () => {
    const onOpenFilePreview = vi.fn();
    render(
      <AttachmentTile
        attachment={{ kind: "file", name: "report.docx", url: "/api/media/sig/report", referenceId: "ref-1" }}
        onOpenFilePreview={onOpenFilePreview}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Preview report.docx" }));
    expect(onOpenFilePreview).toHaveBeenCalledWith("/api/media/sig/report");
    // The download action remains available beside the open action.
    expect(screen.getByRole("link", { name: "Download report.docx" })).toHaveAttribute("href", "/api/media/sig/report");
  });

  it("keeps non-document attachments on the details popover without an open action", async () => {
    const onOpenFilePreview = vi.fn();
    render(
      <AttachmentTile
        attachment={{ kind: "file", name: "archive.zip", url: "/api/media/sig/archive", referenceId: "ref-2" }}
        onOpenFilePreview={onOpenFilePreview}
      />,
    );
    expect(screen.queryByRole("button", { name: "Preview archive.zip" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "archive.zip" }));
    expect(onOpenFilePreview).not.toHaveBeenCalled();
  });
});
