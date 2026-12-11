import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { AttachmentTile } from "@/components/AttachmentTile";
import { DocumentPreviewDialog } from "@/components/DocumentPreviewDialog";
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

function dialogView(path: string, loadPreview: (path: string) => Promise<FilePreviewPayload>, onClose: () => void = vi.fn()) {
  return <DocumentPreviewDialog sessionKey="websocket:a" path={path} token="test" loadPreview={loadPreview} onClose={onClose} />;
}

describe("document preview dialog", () => {
  beforeAll(preloadMarkdownText);

  beforeEach(async () => {
    cleanup();
    await setAppLanguage("en");
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: vi.fn(() => "blob:pdf-test") });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: vi.fn() });
  });
  afterEach(cleanup);

  it("opens PDF in a fit-width dialog with download and open-in-new-tab actions", async () => {
    const loadPreview = vi.fn().mockResolvedValue(pdfPayload());
    render(dialogView("report.pdf", loadPreview));

    const dialog = await screen.findByRole("dialog", { name: "report.pdf" });
    const frame = await screen.findByTitle("Document preview");
    expect(frame.tagName).toBe("IFRAME");
    expect(frame).toHaveAttribute("src", "blob:pdf-test#view=FitH");
    expect(URL.createObjectURL).toHaveBeenCalled();

    const download = screen.getByRole("link", { name: "Download report.pdf" });
    expect(download).toHaveAttribute("href", "/api/media/sig/report");
    expect(download).toHaveAttribute("download", "report.pdf");
    const openTab = screen.getByRole("link", { name: "Open in new tab" });
    expect(openTab).toHaveAttribute("href", "blob:pdf-test#view=FitH");
    expect(openTab).toHaveAttribute("target", "_blank");
    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
    expect(screen.queryByTestId("mock-code-block")).not.toBeInTheDocument();
    expect(dialog).toBeInTheDocument();
  });

  it("shows a converting state for Office documents inside the dialog, then the viewer", async () => {
    let resolve!: (payload: FilePreviewPayload) => void;
    const loadPreview = vi.fn(() => new Promise<FilePreviewPayload>((r) => { resolve = r; }));
    render(dialogView("report.docx", loadPreview));

    expect(await screen.findByRole("status")).toHaveAccessibleName("Converting document for preview");
    expect(screen.queryByTitle("Document preview")).not.toBeInTheDocument();

    await act(async () => resolve(pdfPayload({ path: "/workspace/report.docx", display_path: "report.docx" })));
    expect(await screen.findByTitle("Document preview")).toHaveAttribute("src", "blob:pdf-test#view=FitH");
  });

  it("shows the converter-missing message with a download action inside the dialog", async () => {
    const loadPreview = vi.fn().mockRejectedValue(
      new ApiError(501, "LibreOffice is required to preview this document", "office_converter_missing", "/api/media/sig/report"),
    );
    render(dialogView("report.docx", loadPreview));

    expect(await screen.findByText(
      "Previewing this document needs LibreOffice on the server. Install it on the host, or build the Docker image with NANOBOT_SYSTEM_TOOLS=office.",
    )).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Download document" })).toHaveAttribute("href", "/api/media/sig/report");
    expect(screen.queryByTitle("Document preview")).not.toBeInTheDocument();
  });

  it("shows conversion failure and timeout messages with download inside the dialog", async () => {
    const failed = vi.fn().mockRejectedValue(
      new ApiError(422, "document conversion failed", "office_conversion_failed", "/api/media/sig/report"),
    );
    const view = render(dialogView("report.docx", failed));
    expect(await screen.findByText(
      "This document could not be converted for preview. Download it to open on your device.",
    )).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Download document" })).toHaveAttribute("href", "/api/media/sig/report");

    const timedOut = vi.fn().mockRejectedValue(
      new ApiError(504, "document conversion timed out", "office_conversion_timeout", "/api/media/sig/report"),
    );
    view.rerender(dialogView("report.docx", timedOut));
    expect(await screen.findByText(
      "Document conversion timed out. Download it to open on your device.",
    )).toBeInTheDocument();
  });

  it("traps focus, closes on Escape, and restores focus to the opener", async () => {
    const loadPreview = vi.fn().mockResolvedValue(pdfPayload());
    function Harness() {
      const [open, setOpen] = useState(false);
      return <>
        <button type="button" onClick={() => setOpen(true)}>Open report</button>
        {open ? dialogView("report.pdf", loadPreview, () => setOpen(false)) : null}
      </>;
    }
    render(<Harness />);
    const trigger = screen.getByRole("button", { name: "Open report" });
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = await screen.findByRole("dialog");
    await screen.findByTitle("Document preview");
    expect(dialog).toContainElement(document.activeElement as HTMLElement);

    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(trigger).toHaveFocus());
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
