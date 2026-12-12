import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { FilePreviewPanel } from "@/components/FilePreviewPanel";
import { preloadMarkdownText } from "@/components/MarkdownText";
import { CodeBlock } from "@/components/CodeBlock";
import { PreviewPane } from "@/components/PreviewPane";
import { FilePreviewStore, useFilePreviewState } from "@/hooks/useFilePreviewState";
import { setAppLanguage } from "@/i18n";
import { fetchFilePreview } from "@/lib/api";
import { createFilePreviewResource } from "@/lib/file-preview-resource";

vi.mock("@/components/CodeBlock", () => ({
  CodeBlock: vi.fn(({
    code,
    language,
    highlight,
  }: {
    code: string;
    language?: string;
    highlight?: boolean;
  }) => (
    <pre
      data-testid="mock-code-block"
      data-language={language}
      data-highlight={String(highlight)}
    >
      {code}
    </pre>
  )),
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    fetchFilePreview: vi.fn(),
  };
});

describe("FilePreviewPanel", () => {
  beforeAll(preloadMarkdownText);

  async function resetScenario() {
    cleanup();
    await setAppLanguage("en");
    vi.mocked(fetchFilePreview).mockReset();
    vi.mocked(CodeBlock).mockClear();
  }

  beforeEach(resetScenario);
  afterEach(cleanup);

  it("renders raster previews, handles decoding failure, opens the zoomable viewer, and preserves zoom across token renewal", async () => {
    const dataUrl = "data:image/png;base64,example";
    const imagePayload = {
      kind: "image" as const,
      path: "/workspace/chart.png",
      display_path: "chart.png",
      project_path: "/workspace",
      size: 42,
      mime_type: "image/png",
      data_url: dataUrl,
    };

    // Renders raster instead of source and reports failed image decoding.
    vi.mocked(fetchFilePreview).mockResolvedValue(imagePayload);
    render(<FilePreviewPanel sessionKey="websocket:a" path="chart.png" token="test" />);
    const img = await screen.findByRole("img", { name: "chart.png" });
    expect(img).toHaveAttribute("src", dataUrl);
    expect(screen.queryByTestId("mock-code-block")).not.toBeInTheDocument();
    fireEvent.error(img);
    expect(await screen.findByText("Could not preview this file.")).toBeInTheDocument();

    await resetScenario();

    // Opens sidebar image in shared zoomable viewer and returns focus on Escape.
    vi.mocked(fetchFilePreview).mockResolvedValue(imagePayload);
    render(<FilePreviewPanel sessionKey="websocket:a" path="chart.png" token="test" />);
    const trigger = await screen.findByRole("button", { name: "View image: chart.png" });
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("img", { name: "chart.png" })).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Zoom in" }));
    expect(within(dialog).getByRole("button", { name: "Fit image" })).toHaveTextContent("150%");
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(screen.getByTestId("file-preview-panel")).toBeInTheDocument();
    expect(fetchFilePreview).toHaveBeenCalledTimes(1);

    await resetScenario();

    // Preserves open image and zoom on token renewal, using the renewed token for the next file.
    vi.mocked(fetchFilePreview).mockResolvedValue(imagePayload);
    const view = (token: string, path = "chart.png") =>
      <FilePreviewPanel sessionKey="websocket:a" path={path} token={token} />;
    const { rerender } = render(view("old"));
    fireEvent.click(await screen.findByRole("button", { name: "View image: chart.png" }));
    const openDialog = screen.getByRole("dialog");
    fireEvent.click(within(openDialog).getByRole("button", { name: "Zoom in" }));
    rerender(view("renewed"));
    expect(fetchFilePreview).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("dialog")).toBe(openDialog);
    expect(within(openDialog).getByRole("button", { name: "Fit image" })).toHaveTextContent("150%");
    rerender(view("renewed", "second.png"));
    await waitFor(() => expect(fetchFilePreview).toHaveBeenLastCalledWith("renewed", "websocket:a", "second.png"));
  });

  it("renders code without duplicate chrome, ignores stale session responses, and handles cached preview revalidation", async () => {
    // Renders file content without a second filename or breadcrumb below the tabs.
    vi.mocked(fetchFilePreview).mockResolvedValue({
      path: "/Users/hr/workspace/quicksort.py",
      display_path: "quicksort.py",
      project_path: "/Users/hr/workspace",
      size: 11,
      language: "python",
      content: "print('ok')",
      truncated: false,
    });
    render(<FilePreviewPanel sessionKey="websocket:chat-1" path="quicksort.py" token="tok" />);
    const codeBlock = await screen.findByTestId("mock-code-block");
    expect(codeBlock).toHaveTextContent("print('ok')");
    expect(codeBlock).toHaveAttribute("data-language", "python");
    expect(codeBlock).toHaveAttribute("data-highlight", "true");
    expect(screen.queryByText("quicksort.py")).not.toBeInTheDocument();

    await resetScenario();

    // Ignores a late response after changing session.
    const resolvePath = vi.fn();
    let resolveFirst!: (payload: import("@/lib/types").FilePreviewPayload) => void;
    vi.mocked(fetchFilePreview).mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }));
    const sessionPayload = {
      path: "/workspace/b.txt", display_path: "b.txt", project_path: "/workspace",
      language: "text", content: "session B", truncated: false, size: 9,
    };
    vi.mocked(fetchFilePreview).mockResolvedValueOnce(sessionPayload);
    const sessionView = (key: string) => (
      <FilePreviewPanel key={key} sessionKey={key} path="notes.txt" token="test" onResolvePath={resolvePath} />
    );
    const sessionRender = render(sessionView("a"));
    sessionRender.rerender(sessionView("b"));
    await screen.findByText("session B");
    await act(async () => resolveFirst({ ...sessionPayload, content: "session A" }));
    expect(screen.queryByText("session A")).not.toBeInTheDocument();
    expect(resolvePath).toHaveBeenCalledOnce();
    expect(resolvePath).toHaveBeenCalledWith("notes.txt", "/workspace/b.txt");

    await resetScenario();

    const cached = {
      path: "notes.txt", display_path: "notes.txt", project_path: "/workspace",
      size: 6, language: "text", content: "Cached", truncated: false,
    };

    // Paints cached content immediately, revalidates it, and does not restart when cache ages.
    let resolveCached!: (payload: typeof cached) => void;
    const loadRevalidate = vi.fn(() => new Promise<typeof cached>((r) => { resolveCached = r; }));
    const cacheView = (initialPreview?: typeof cached) => (
      <FilePreviewPanel sessionKey="a" path="notes.txt" token="test" loadPreview={loadRevalidate} initialPreview={initialPreview} />
    );
    const cacheRender = render(cacheView(cached));
    expect(screen.getByTestId("mock-code-block")).toHaveTextContent("Cached");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    await act(async () => resolveCached({ ...cached, content: "Updated" }));
    expect(screen.getByTestId("mock-code-block")).toHaveTextContent("Updated");
    cacheRender.rerender(cacheView());
    expect(screen.getByTestId("mock-code-block")).toHaveTextContent("Updated");
    expect(loadRevalidate).toHaveBeenCalledTimes(1);

    await resetScenario();

    // Reports failed revalidation rather than leaving stale cached content looking current.
    render(
      <FilePreviewPanel
        sessionKey="a"
        path="notes.txt"
        token="test"
        initialPreview={cached}
        loadPreview={vi.fn().mockRejectedValue(new Error("Forbidden"))}
      />,
    );
    await screen.findByText("Could not preview this file.");
    expect(screen.queryByText("Cached")).not.toBeInTheDocument();

    await resetScenario();

    // Does not repaint a cache hit twice after its initial synchronous paint.
    const loadSame = vi.fn().mockResolvedValue(cached);
    render(<FilePreviewPanel sessionKey="a" path="notes.txt" token="test" initialPreview={cached} loadPreview={loadSame} />);
    await act(async () => { await Promise.resolve(); });
    expect(loadSame).toHaveBeenCalledOnce();
    expect(CodeBlock).toHaveBeenCalledOnce();
  });

  it("handles Markdown preview/source toggling, locale chrome updates, truncation notices, and display resets", async () => {
    // Updates translated chrome without refetching the open file.
    vi.mocked(fetchFilePreview).mockResolvedValue({
      path: "/workspace/notes.md",
      display_path: "notes.md",
      project_path: "/workspace",
      size: 7,
      language: "markdown",
      content: "# Notes",
      truncated: false,
    });
    render(<FilePreviewPanel sessionKey="websocket:chat-1" path="notes.md" token="tok" />);
    await screen.findByRole("heading", { name: "Notes" });
    expect(fetchFilePreview).toHaveBeenCalledTimes(1);
    await act(async () => { await setAppLanguage("zh-CN"); });
    expect(screen.getByRole("heading", { name: "Notes" })).toBeVisible();
    expect(screen.getByRole("button", { name: "原文" })).toBeInTheDocument();
    expect(fetchFilePreview).toHaveBeenCalledTimes(1);

    await resetScenario();

    // Defaults Markdown payloads to preview, toggles exact source without refetching, preserves focus and truncation notice.
    const content = "# Report\n\n**Done**\n\n| Item | Status |\n| --- | --- |\n| Copy | OK |\n";
    vi.mocked(fetchFilePreview).mockResolvedValue({
      path: "/workspace/REPORT.md", display_path: "REPORT.md",
      project_path: "/workspace", size: new TextEncoder().encode(content).byteLength,
      language: "markdown", content, truncated: true,
    });
    render(<FilePreviewPanel sessionKey="a" path="REPORT.md" token="test" />);
    await screen.findByRole("heading", { name: "Report" });
    expect(screen.getByRole("table")).toHaveTextContent("CopyOK");
    const notice = "Preview is truncated because this file is large.";
    expect(screen.getByText(notice)).toBeInTheDocument();
    const source = screen.getByRole("button", { name: "Source" });
    source.focus();
    fireEvent.click(source);
    expect(source).toHaveFocus();
    expect(source).toHaveAccessibleName("Preview");
    expect(screen.getByTestId("mock-code-block").textContent).toBe(content);
    expect(CodeBlock).toHaveBeenLastCalledWith(expect.objectContaining({
      code: content, chrome: "none", showLineNumbers: true, wrapLongLines: false, viewportHighlight: true,
    }), expect.anything());
    expect(screen.getByText(notice)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    await screen.findByRole("heading", { name: "Report" });
    expect(fetchFilePreview).toHaveBeenCalledTimes(1);

    await resetScenario();

    // Resets display for another file or session, but keeps source view on credential renewal.
    const notesPayload = {
      path: "/workspace/notes.md", display_path: "notes.md", language: "markdown",
      project_path: "/workspace", size: 7, content: "# Notes", truncated: false,
    };
    vi.mocked(fetchFilePreview).mockResolvedValue(notesPayload);
    const view = (path: string, sessionKey = "a", token = "old") =>
      <FilePreviewPanel sessionKey={sessionKey} path={path} token={token} />;
    const { rerender } = render(view("notes.md"));
    await screen.findByRole("heading", { name: "Notes" });
    fireEvent.click(screen.getByRole("button", { name: "Source" }));
    rerender(view("notes.md", "a", "new"));
    expect(screen.getByRole("button", { name: "Preview" })).toBeVisible();
    expect(screen.getByTestId("mock-code-block")).toHaveTextContent("# Notes");
    expect(fetchFilePreview).toHaveBeenCalledTimes(1);
    rerender(view("other.md"));
    await screen.findByRole("heading", { name: "Notes" });
    fireEvent.click(screen.getByRole("button", { name: "Source" }));
    rerender(view("other.md", "b"));
    await screen.findByRole("heading", { name: "Notes" });
    expect(fetchFilePreview).toHaveBeenCalledTimes(3);
  });

  it("navigates relative Markdown links across deduplicated tabs and keeps unsafe document resources inert", async () => {
    // Follows relative links and returns to one report tab with working source controls.
    const report = "# Report\n\n[Details](./details.md)\n";
    vi.mocked(fetchFilePreview).mockImplementation(async (_token, _session, path) => {
      const details = path.endsWith("details.md");
      const name = details ? "details.md" : "REPORT.md";
      const content = details ? "# Details\n\n[Return](./REPORT.md)\n" : report;
      return {
        path: `/workspace/reports/${name}`, display_path: `reports/${name}`,
        project_path: "/workspace", size: new TextEncoder().encode(content).byteLength,
        language: "markdown", content, truncated: false,
      };
    });
    const store = new FilePreviewStore();
    const resource = createFilePreviewResource((path) => fetchFilePreview("test", "a", path));
    store.open("a", "reports/REPORT.md");
    function View() {
      const { state, openFile, resolveFile, selectTab, closeTab, close } = useFilePreviewState("a", store);
      const active = state.tabs.find((tab) => tab.id === state.activeId)!;
      return (
        <PreviewPane
          tabs={state.tabs}
          activeId={active.id}
          width={544}
          isClosing={false}
          onSelect={selectTab}
          onCloseTab={closeTab}
          onClose={close}
          onResizeStart={() => {}}
        >
          <FilePreviewPanel
            key={active.id}
            sessionKey="a"
            path={active.value}
            token="test"
            loadPreview={resource.load}
            initialPreview={resource.peek(active.value)}
            onOpenFilePreview={openFile}
            onResolvePath={resolveFile}
          />
        </PreviewPane>
      );
    }
    render(<View />);
    await screen.findByRole("heading", { name: "Report" });
    fireEvent.click(screen.getByRole("button", { name: "/workspace/reports/./details.md" }));
    await screen.findByRole("heading", { name: "Details" });
    fireEvent.click(screen.getByRole("button", { name: "/workspace/reports/./REPORT.md" }));
    await screen.findByRole("heading", { name: "Report" });
    expect(screen.getAllByRole("tab", { name: "REPORT.md" })).toHaveLength(1);
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(screen.getByRole("tab", { name: "REPORT.md" })).toHaveAttribute("aria-selected", "true");
    expect(fetchFilePreview).toHaveBeenCalledTimes(3);
    fireEvent.click(screen.getByRole("button", { name: "Source" }));
    expect(screen.getByTestId("mock-code-block").textContent).toBe(report);
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    await screen.findByRole("heading", { name: "Report" });
    expect(fetchFilePreview).toHaveBeenCalledTimes(3);

    await resetScenario();

    // Keeps document resources inert and opens relative links through the session preview callback.
    const open = vi.fn();
    const content = [
      "# Report", "[Local](../notes%20one.md)", "![Chart](https://example.com/chart.png)",
      "- Reference — [Website](https://example.com)", "[Section](#details)", "[Chat](#/chat/websocket:other)",
      "[Unsafe](javascript:alert(1))", '<img src="https://example.com/raw.png" onerror="alert(1)">',
      '<iframe src="https://example.com/frame"></iframe>', "<script>alert(1)</script>",
      "`skills/cron/SKILL.md`", "<CustomComponent />",
    ].join("\n\n");
    vi.mocked(fetchFilePreview).mockResolvedValue({
      path: "/workspace/reports/REPORT.mdx", display_path: "reports/REPORT.mdx",
      project_path: "/workspace", size: new TextEncoder().encode(content).byteLength,
      language: "markdown", truncated: false, content,
    });
    const { container } = render(
      <FilePreviewPanel sessionKey="a" path="reports/REPORT.mdx" token="test" onOpenFilePreview={open} />,
    );
    await screen.findByRole("heading", { name: "Report" });
    expect(container.querySelector("img, iframe, script, video, audio")).toBeNull();
    expect(screen.getByRole("link", { name: "Chart" })).toHaveAttribute("href", "https://example.com/chart.png");
    expect(screen.getByRole("link", { name: "Website" })).toHaveAttribute("rel", "noreferrer noopener");
    expect(screen.queryByRole("link", { name: /Section|Chat|Unsafe/ })).not.toBeInTheDocument();
    expect(container.querySelector("code")?.textContent).toBe("skills/cron/SKILL.md");
    expect(open).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "/workspace/reports/../notes one.md" }));
    expect(open).toHaveBeenCalledWith("/workspace/reports/../notes one.md");
    expect(fetchFilePreview).toHaveBeenCalledTimes(1);
  });

  it("renders HTML in a sandboxed frame by default and toggles back to source", async () => {
    const content = [
      "<html><head><title>Report</title>",
      '<meta http-equiv="refresh" content="0; url=/api/sessions/websocket%3Aa/files">',
      '<base href="/api/">',
      '</head><body><a href="/api/sessions">go</a><a href="https://example.com" target="_top">away</a>',
      '<script>void 0</script><img src="/secret.png"></body></html>',
    ].join("");
    vi.mocked(fetchFilePreview).mockResolvedValue({
      path: "/workspace/page.html", display_path: "page.html", project_path: "/workspace",
      size: content.length, kind: "text", language: "html", truncated: false, content,
    });
    render(<FilePreviewPanel sessionKey="websocket:a" path="page.html" token="test" />);

    const frame = await screen.findByTestId("file-preview-html");
    expect(frame.tagName).toBe("IFRAME");
    // No scripts, no same-origin access, no forms, no popups.
    expect(frame).toHaveAttribute("sandbox", "");
    expect(frame).toHaveAttribute("referrerpolicy", "no-referrer");
    const srcDoc = frame.getAttribute("srcdoc") ?? "";
    expect(srcDoc).toContain("default-src 'none'");
    expect(srcDoc).toContain("form-action 'none'");
    expect(srcDoc).toContain("navigate-to 'none'");
    expect(srcDoc.indexOf("Content-Security-Policy")).toBeLessThan(srcDoc.indexOf("<script>"));
    // A sandboxed frame may still navigate itself, so nothing in the document
    // can: no refresh, no base, and no link to follow.
    expect(srcDoc.toLowerCase()).not.toContain("refresh");
    expect(srcDoc.toLowerCase()).not.toContain("<base");
    expect(srcDoc).not.toMatch(/<a[^>]*\shref=/i);
    expect(srcDoc).not.toContain("example.com");

    fireEvent.click(screen.getByRole("button", { name: "Source" }));
    expect(screen.queryByTestId("file-preview-html")).not.toBeInTheDocument();
    expect(screen.getByTestId("mock-code-block").textContent).toBe(content);

    fireEvent.click(screen.getByRole("button", { name: "Rendered" }));
    expect(screen.getByTestId("file-preview-html")).toBeInTheDocument();

    await resetScenario();

    // A .htm file is rendered the same way as a .html one.
    vi.mocked(fetchFilePreview).mockResolvedValue({
      path: "/workspace/page.htm", display_path: "page.htm", project_path: "/workspace",
      size: content.length, kind: "text", language: "html", truncated: false, content,
    });
    render(<FilePreviewPanel sessionKey="websocket:a" path="page.htm" token="test" />);
    const htmFrame = await screen.findByTestId("file-preview-html");
    expect(htmFrame).toHaveAttribute("sandbox", "");
    expect(htmFrame.getAttribute("srcdoc") ?? "").toContain("navigate-to 'none'");
  });
});
