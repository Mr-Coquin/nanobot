import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FilesPanel } from "@/components/FilesPanel";
import { ToastProvider } from "@/components/ui/toast";
import { MAX_DOWNLOAD_BYTES } from "@/lib/workspace-files";

vi.mock("@/components/CodeBlock", () => ({
  CodeBlock: ({ code }: { code: string }) => <pre data-testid="mock-code-block">{code}</pre>,
}));

const MODIFIED = "2026-01-01T00:00:00+00:00";

interface PayloadOverrides {
  truncated?: boolean;
  can_upload?: boolean;
}

function payload(path: string, showHidden: boolean, overrides: PayloadOverrides = {}) {
  return {
    path,
    parent: path ? "" : null,
    entries: path
      ? [{ name: "inner.txt", kind: "file", size: 12, modified: MODIFIED }]
      : [
        { name: "docs", kind: "directory", size: 0, modified: MODIFIED },
        { name: "notes.md", kind: "file", size: 2048, modified: MODIFIED },
        ...(showHidden
          ? [{ name: ".secret", kind: "file", size: 1, modified: MODIFIED }]
          : []),
      ],
    truncated: false,
    can_upload: true,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function listingQuery(input: RequestInfo | URL): URLSearchParams {
  return new URL(String(input), "http://localhost").searchParams;
}

const fetchMock = vi.fn();

function renderPanel() {
  return render(
    <FilesPanel sessionKey="websocket:a" token="tok" />,
    { wrapper: ToastProvider },
  );
}

function fileList() {
  return within(screen.getByRole("list", { name: "Files" }));
}

describe("FilesPanel", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        return jsonResponse({ error: "a file with this name already exists" }, 409);
      }
      const url = String(input);
      const query = listingQuery(input);
      if (url.includes("/file-preview?")) {
        return jsonResponse({
          path: query.get("path") ?? "",
          display_path: query.get("path") ?? "",
          project_path: "/workspace",
          size: 12,
          kind: "text",
          language: "text",
          content: "preview body",
          truncated: false,
        });
      }
      if (url.includes("/files/search?")) {
        return jsonResponse({
          path: query.get("path") ?? "",
          query: query.get("q") ?? "",
          entries: [{
            path: "docs/deep/inner.txt", name: "inner.txt", kind: "file", size: 12, modified: MODIFIED,
          }],
          truncated: false,
          scanned: 3,
        });
      }
      return jsonResponse(payload(query.get("path") ?? "", query.get("hidden") === "1"));
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("lists the workspace and reveals hidden files only when asked", async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Files" }));

    expect(await screen.findByText("notes.md")).toBeInTheDocument();
    expect(screen.queryByText(".secret")).not.toBeInTheDocument();

    const hiddenToggle = screen.getAllByRole("switch", { name: "Hidden files" });
    expect(hiddenToggle).toHaveLength(1);
    await user.click(hiddenToggle[0]);
    expect(await screen.findByText(".secret")).toBeInTheDocument();
  });

  it("navigates into a folder, back up, and links a download", async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Files" }));
    await user.click(await screen.findByRole("button", { name: "docs/" }));

    expect(await screen.findByText("inner.txt")).toBeInTheDocument();
    const download = screen.getByRole("link", { name: /Download/ });
    expect(download).toHaveAttribute(
      "href",
      "/api/sessions/websocket%3Aa/files/download?path=docs%2Finner.txt&token=tok",
    );

    await user.click(screen.getByRole("button", { name: "Up" }));
    expect(await screen.findByText("notes.md")).toBeInTheDocument();
  });

  it("keeps upload disabled until the first listing arrives", async () => {
    const user = userEvent.setup();
    const first = deferred<Response>();
    fetchMock.mockImplementation(() => first.promise);
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Files" }));

    expect(screen.getByRole("button", { name: "Upload" })).toBeDisabled();
    first.resolve(jsonResponse(payload("", false)));
    await screen.findByText("notes.md");
    expect(screen.getByRole("button", { name: "Upload" })).toBeEnabled();
  });

  it("keeps the native file picker hidden and reachable only through the Upload button", async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Files" }));
    await screen.findByText("notes.md");

    // The browser draws its own "no file chosen" text, so the picker must not be seen.
    const picker = screen.getByLabelText("Upload", { selector: "input" });
    expect(picker).not.toBeVisible();
    expect(picker).toHaveAttribute("hidden");
    expect(picker).toHaveAttribute("aria-hidden", "true");
    expect(picker).toHaveAttribute("tabindex", "-1");
    // No role query reaches the picker: "Upload" names the button alone.
    expect(screen.getAllByRole("button", { name: "Upload" })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Upload" })).toBeVisible();

    const openPicker = vi.spyOn(picker, "click").mockImplementation(() => {});
    await user.click(screen.getByRole("button", { name: "Upload" }));
    expect(openPicker).toHaveBeenCalledOnce();
  });

  it("says so when a listing is truncated", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async () => jsonResponse(payload("", false, { truncated: true })));
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Files" }));

    expect(await screen.findByText("Only the first entries are shown")).toBeInTheDocument();
    expect(screen.getByText("notes.md")).toBeInTheDocument();
  });

  it("ignores a listing response that arrives after a newer one", async () => {
    const user = userEvent.setup();
    const stale = deferred<Response>();
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      return listingQuery(input).get("hidden") === "1"
        ? Promise.resolve(jsonResponse(payload("", true)))
        : stale.promise;
    });
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Files" }));
    await user.click(screen.getAllByRole("switch", { name: "Hidden files" })[0]);
    expect(await screen.findByText(".secret")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // The first listing now answers with another folder; it must not replace the newer one.
    await act(async () => {
      stale.resolve(jsonResponse(payload("docs", false)));
    });
    expect(screen.getByText(".secret")).toBeInTheDocument();
    expect(screen.queryByText("inner.txt")).not.toBeInTheDocument();
    expect(screen.getByTestId("files-path")).toHaveTextContent("Workspace");
    expect(screen.getAllByRole("switch", { name: "Hidden files" })[0]).toBeChecked();
    // The superseded request was aborted, not merely ignored.
    expect((fetchMock.mock.calls[0][1] as RequestInit).signal?.aborted).toBe(true);
  });

  it("stays quiet when the panel closes while a listing is in flight", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (listingQuery(input).get("path") === "docs") {
        // This listing never answers on its own; it only fails when aborted.
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("The operation was aborted.", "AbortError"));
          });
        });
      }
      return Promise.resolve(jsonResponse(payload("", false)));
    });
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Files" }));
    await user.click(await screen.findByRole("button", { name: "docs/" }));
    await user.keyboard("{Escape}");
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.queryByText("Could not load this folder")).not.toBeInTheDocument();
    const calls = fetchMock.mock.calls;
    expect((calls[calls.length - 1][1] as RequestInit).signal?.aborted).toBe(true);
  });

  it("keeps the requested folder in the header when a listing fails", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const query = listingQuery(input);
      if (query.get("path") === "docs") return jsonResponse({ error: "directory not found" }, 404);
      return jsonResponse(payload(query.get("path") ?? "", query.get("hidden") === "1"));
    });
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Files" }));
    await user.click(await screen.findByRole("button", { name: "docs/" }));

    const list = fileList();
    expect(await list.findByText("Could not load this folder")).toBeInTheDocument();
    expect(screen.getByTestId("files-path")).toHaveTextContent("docs");
  });

  it("does not reload the upload folder when the user has navigated away", async () => {
    const user = userEvent.setup();
    const posting = deferred<Response>();
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") return posting.promise;
      const query = listingQuery(input);
      return Promise.resolve(jsonResponse(payload(query.get("path") ?? "", query.get("hidden") === "1")));
    });
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Files" }));
    await user.click(await screen.findByRole("button", { name: "docs/" }));
    await screen.findByText("inner.txt");

    const input = screen.getByLabelText("Upload", { selector: "input" });
    await user.upload(input, new File(["x"], "new.txt", { type: "text/plain" }));
    await user.click(screen.getByRole("button", { name: "Up" }));
    await screen.findByText("notes.md");

    await act(async () => {
      posting.resolve(jsonResponse({ name: "new.txt", path: "docs/new.txt", size: 1 }, 201));
      await posting.promise;
    });

    expect(screen.getByTestId("files-path")).toHaveTextContent("Workspace");
    const listingPaths = fetchMock.mock.calls
      .filter(([, init]) => init?.method !== "POST")
      .map(([url]) => listingQuery(url).get("path"));
    // The folder was listed once, when it was opened, and never reloaded.
    expect(listingPaths.filter(path => path === "docs")).toHaveLength(1);
  });

  it("offers no download link for a file above the download cap", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async () => jsonResponse({
      path: "",
      parent: null,
      truncated: false,
      can_upload: true,
      entries: [
        { name: "huge.bin", kind: "file", size: MAX_DOWNLOAD_BYTES + 1, modified: MODIFIED },
        { name: "small.txt", kind: "file", size: 10, modified: MODIFIED },
      ],
    }));
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Files" }));

    expect(await screen.findByText("huge.bin")).toBeInTheDocument();
    expect(screen.getAllByRole("link", { name: /Download/ })).toHaveLength(1);
    expect(screen.getByTitle("Too large to download (over 64 MB)")).toBeInTheDocument();
  });

  it("says that uploads are unavailable where the gateway refuses them", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async () => jsonResponse(payload("", false, { can_upload: false })));
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Files" }));

    expect(await screen.findByText("Uploads are not available in this folder")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Upload" })).toBeDisabled();
  });

  it("shows an inline failure with retry when a listing fails", async () => {
    const user = userEvent.setup();
    let failing = true;
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      if (failing) return jsonResponse({ error: "directory not found" }, 404);
      const query = listingQuery(input);
      return jsonResponse(payload(query.get("path") ?? "", query.get("hidden") === "1"));
    });
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Files" }));

    const list = fileList();
    expect(await list.findByText("Could not load this folder")).toBeInTheDocument();
    // The raw gateway text never reaches the panel.
    expect(screen.queryByText(/directory not found/)).not.toBeInTheDocument();
    expect(list.queryByText("This folder is empty")).not.toBeInTheDocument();

    failing = false;
    await user.click(list.getByRole("button", { name: "Retry" }));
    expect(await list.findByText("notes.md")).toBeInTheDocument();
    expect(list.queryByText("Could not load this folder")).not.toBeInTheDocument();
  });

  it("reports a refused upload through the shared toast", async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Files" }));
    await screen.findByText("notes.md");

    const input = screen.getByLabelText("Upload", { selector: "input" });
    await user.upload(input, new File(["x"], "notes.md", { type: "text/plain" }));

    await waitFor(() => {
      expect(screen.getByText("A file named notes.md already exists")).toBeInTheDocument();
    });
    expect(screen.queryByText(/a file with this name already exists/)).not.toBeInTheDocument();
  });

  it("maps upload failures to localized messages and targets the open folder", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        const headers = init.headers as Record<string, string>;
        const name = decodeURIComponent(headers["X-File-Name"]);
        if (name === "big.bin") return jsonResponse({ error: "file exceeds the upload limit" }, 413);
        return jsonResponse({ error: "upload failed" }, 500);
      }
      const query = listingQuery(input);
      return jsonResponse(payload(query.get("path") ?? "", query.get("hidden") === "1"));
    });
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Files" }));
    await user.click(await screen.findByRole("button", { name: "docs/" }));
    await screen.findByText("inner.txt");

    const input = screen.getByLabelText("Upload", { selector: "input" });
    await user.upload(input, [
      new File(["x"], "big.bin", { type: "application/octet-stream" }),
      new File(["x"], "broken.bin", { type: "application/octet-stream" }),
    ]);

    await waitFor(() => {
      expect(screen.getByText("big.bin is too large to upload")).toBeInTheDocument();
    });
    expect(screen.getByText("Upload failed")).toBeInTheDocument();
    expect(screen.queryByText(/upload limit|upload failed$/)).not.toBeInTheDocument();
    const uploads = fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(uploads).toHaveLength(2);
    for (const [url] of uploads) {
      expect(String(url)).toBe("/api/sessions/websocket%3Aa/files/upload?path=docs");
    }
  });

  it("opens a file in a viewer above the panel and returns to the same folder and filter", async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Files" }));
    await user.click(await screen.findByRole("button", { name: "docs/" }));
    await screen.findByText("inner.txt");
    await user.type(screen.getByLabelText("Filter files"), "inner");

    await user.click(fileList().getByRole("button", { name: "Open" }));

    // The viewer is a dialog of its own, layered over the Files dialog, which stays mounted.
    const viewer = await screen.findByRole("dialog", { name: "docs/inner.txt" });
    expect(within(viewer).getByTestId("mock-code-block")).toHaveTextContent("preview body");
    expect(screen.getByTestId("files-path")).toHaveTextContent("docs");

    await user.click(within(viewer).getByRole("button", { name: "Close" }));

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "docs/inner.txt" })).not.toBeInTheDocument();
    });
    expect(screen.getByRole("dialog", { name: "Files" })).toBeInTheDocument();
    expect(screen.getByTestId("files-path")).toHaveTextContent("docs");
    expect(screen.getByLabelText("Filter files")).toHaveValue("inner");
    expect(fileList().getByText("inner.txt")).toBeInTheDocument();
  });

  it("filters the open folder by name as the user types", async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Files" }));
    await screen.findByText("notes.md");

    await user.type(screen.getByLabelText("Filter files"), "NOTES");
    expect(screen.getByText("notes.md")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "docs/" })).not.toBeInTheDocument();
    // A local filter never asks the gateway for anything.
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/files/search?"))).toBe(false);

    await user.clear(screen.getByLabelText("Filter files"));
    expect(await screen.findByRole("button", { name: "docs/" })).toBeInTheDocument();

    await user.type(screen.getByLabelText("Filter files"), "zzz");
    expect(screen.getByText("No matches")).toBeInTheDocument();
    expect(screen.queryByText("This folder is empty")).not.toBeInTheDocument();
  });

  it("asks the gateway for names in subfolders and reports a capped answer", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") return jsonResponse({ error: "upload failed" }, 500);
      const url = String(input);
      const query = listingQuery(input);
      if (url.includes("/files/search?")) {
        return jsonResponse({
          path: query.get("path") ?? "",
          query: query.get("q") ?? "",
          entries: [{
            path: "docs/deep/inner.txt", name: "inner.txt", kind: "file", size: 12, modified: MODIFIED,
          }],
          truncated: true,
          scanned: 20,
        });
      }
      return jsonResponse(payload(query.get("path") ?? "", query.get("hidden") === "1"));
    });
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Files" }));
    await screen.findByText("notes.md");

    await user.type(screen.getByLabelText("Filter files"), "inner");
    expect(screen.getByText("No matches")).toBeInTheDocument();

    await user.click(screen.getByRole("switch", { name: "Search in subfolders" }));

    expect(await screen.findByText("docs/deep/inner.txt")).toBeInTheDocument();
    expect(screen.getByText("Only the first results are shown")).toBeInTheDocument();
    const searchCall = fetchMock.mock.calls.find(([url]) => String(url).includes("/files/search?"));
    expect(String(searchCall?.[0])).toBe("/api/sessions/websocket%3Aa/files/search?path=&q=inner&hidden=0");
  });

  it("keeps a deep path readable and shows the whole path on hover", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const path = listingQuery(input).get("path") ?? "";
      const segments = path ? path.split("/") : [];
      const next = segments.length < 4 ? String.fromCharCode(97 + segments.length) : null;
      return jsonResponse({
        path,
        parent: segments.length ? segments.slice(0, -1).join("/") : null,
        entries: next
          ? [{ name: next, kind: "directory", size: 0, modified: MODIFIED }]
          : [{ name: "leaf.txt", kind: "file", size: 3, modified: MODIFIED }],
        truncated: false,
        can_upload: true,
      });
    });
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Files" }));
    for (const name of ["a/", "b/", "c/", "d/"]) {
      await user.click(await screen.findByRole("button", { name }));
    }

    const breadcrumb = screen.getByTestId("files-path");
    expect(breadcrumb).toHaveTextContent("a/…/c/d");
    expect(breadcrumb).toHaveAttribute("title", "a/b/c/d");
  });

  it("shows the full name of a long entry on hover", async () => {
    const user = userEvent.setup();
    const longName = "a-very-long-file-name-that-does-not-fit-the-row.txt";
    fetchMock.mockImplementation(async () => jsonResponse({
      path: "",
      parent: null,
      truncated: false,
      can_upload: true,
      entries: [{ name: longName, kind: "file", size: 10, modified: MODIFIED }],
    }));
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Files" }));

    const name = await screen.findByText(longName);
    expect(name).toHaveClass("line-clamp-2");
    await user.hover(name);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(longName);
  });
});
