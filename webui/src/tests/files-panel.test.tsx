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
  actions?: Record<string, boolean>;
}

const ALL_ACTIONS = {
  createFolders: true,
  renameMove: true,
  editText: true,
  overwriteUploads: true,
  delete: true,
};

/** The listing reports which optional actions the gateway enforces. */
function enabled(...names: Array<keyof typeof ALL_ACTIONS>) {
  return Object.fromEntries(
    Object.keys(ALL_ACTIONS).map((key) => [key, names.includes(key as keyof typeof ALL_ACTIONS)]),
  );
}

function postCall() {
  return fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
}

function postBody(init: RequestInit | undefined) {
  return JSON.parse(String(init?.body));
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

    // A result shows its own name; the folder it lives in goes to the meta line.
    const result = await screen.findByText("inner.txt");
    expect(within(result.closest("li") as HTMLElement).getByTestId("files-row-meta"))
      .toHaveTextContent("docs/deep");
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

  it("keeps the buttons beside the name and the size and date on one meta line", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const query = listingQuery(input);
      return jsonResponse(payload(query.get("path") ?? "", query.get("hidden") === "1", {
        actions: enabled("delete"),
      }));
    });
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Files" }));
    await screen.findByText("notes.md");

    for (const row of screen.getAllByTestId("files-row")) {
      const text = within(row).getByTestId("files-row-text");
      const actions = within(row).getByTestId("files-row-actions");
      // The two columns share one line, so the buttons cannot drop under the meta line.
      const line = text.parentElement as HTMLElement;
      expect(actions.parentElement).toBe(line);
      expect(line.children).toHaveLength(2);
      expect(line).toHaveClass("flex", "items-center");
      expect(text).toHaveClass("min-w-0", "flex-1");
      expect(actions).toHaveClass("shrink-0");
      expect(within(text).getByTestId("files-row-meta")).toHaveClass("truncate");
    }

    const file = screen.getByText("notes.md").closest("li") as HTMLElement;
    const fileActions = within(file).getByTestId("files-row-actions");
    expect(fileActions).toContainElement(within(file).getByRole("link", { name: /Download/ }));
    expect(fileActions).toContainElement(within(file).getByRole("button", { name: "Open" }));
    expect(fileActions).toContainElement(within(file).getByRole("button", { name: "Actions — notes.md" }));

    // The size and the date are one element, not two.
    const meta = within(file).getByTestId("files-row-meta");
    expect(meta).toHaveTextContent("2.0 KB");
    expect(meta.textContent).toContain("·");
    expect(meta.children).toHaveLength(0);

    const folder = screen.getByRole("button", { name: "docs/" }).closest("li") as HTMLElement;
    expect(within(folder).getByTestId("files-row-text"))
      .toContainElement(within(folder).getByRole("button", { name: "docs/" }));
    expect(within(folder).getByTestId("files-row-actions"))
      .toContainElement(within(folder).getByRole("button", { name: "Actions — docs/" }));
  });

  it("shows only the actions the listing reports", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const query = listingQuery(input);
      return jsonResponse(payload(query.get("path") ?? "", query.get("hidden") === "1", {
        actions: enabled("createFolders", "editText", "delete"),
      }));
    });
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Files" }));
    expect(await screen.findByText("notes.md")).toBeInTheDocument();

    expect(screen.getByRole("button", { name: "New folder" })).toBeInTheDocument();
    // Every row's menu names the entry it opens, so the rows can be told apart.
    const menus = screen.getAllByRole("button", { name: /^Actions — / });
    expect(menus.map((menu) => menu.getAttribute("aria-label"))).toEqual([
      "Actions — docs/", "Actions — notes.md",
    ]);
    expect(menus[1]).toHaveAttribute("aria-haspopup", "menu");
    await user.click(menus[1]);

    expect(await screen.findByRole("menuitem", { name: "Edit" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Delete" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Rename or move" })).not.toBeInTheDocument();
  });

  it("offers no action buttons when the listing reports none", async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Files" }));
    expect(await screen.findByText("notes.md")).toBeInTheDocument();

    expect(screen.queryByRole("button", { name: "New folder" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Actions — / })).not.toBeInTheDocument();
  });

  it("creates a folder in the open folder", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") return jsonResponse({ name: "drafts", path: "drafts" }, 201);
      const query = listingQuery(input);
      return jsonResponse(payload(query.get("path") ?? "", query.get("hidden") === "1", {
        actions: enabled("createFolders"),
      }));
    });
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Files" }));
    await screen.findByText("notes.md");

    await user.click(screen.getByRole("button", { name: "New folder" }));
    await user.type(screen.getByLabelText("Folder name"), "drafts");
    await user.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(screen.getByText("Created drafts")).toBeInTheDocument());
    const [url, init] = postCall() ?? [];
    expect(String(url)).toBe("/api/sessions/websocket%3Aa/files/mkdir");
    expect(postBody(init)).toEqual({ path: "", name: "drafts" });
  });

  it("renames or moves an entry through the row menu", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") return jsonResponse({ path: "docs/renamed.md" });
      const query = listingQuery(input);
      return jsonResponse(payload(query.get("path") ?? "", query.get("hidden") === "1", {
        actions: enabled("renameMove"),
      }));
    });
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Files" }));
    await screen.findByText("notes.md");

    await user.click(screen.getAllByRole("button", { name: /^Actions — / })[1]);
    await user.click(await screen.findByRole("menuitem", { name: "Rename or move" }));
    const field = screen.getByLabelText("New path");
    await user.clear(field);
    await user.type(field, "docs/renamed.md");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(screen.getByText("Moved to docs/renamed.md")).toBeInTheDocument());
    const [url, init] = postCall() ?? [];
    expect(String(url)).toBe("/api/sessions/websocket%3Aa/files/move");
    expect(postBody(init)).toEqual({ path: "notes.md", target: "docs/renamed.md" });
  });

  it("asks before deleting and moves the item to the trash", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") return jsonResponse({ path: "notes.md", trash: ".trash/20260101T000000000000Z/notes.md" });
      const query = listingQuery(input);
      return jsonResponse(payload(query.get("path") ?? "", query.get("hidden") === "1", {
        actions: enabled("delete"),
      }));
    });
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Files" }));
    await screen.findByText("notes.md");

    await user.click(screen.getAllByRole("button", { name: /^Actions — / })[1]);
    await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
    const confirm = screen.getByRole("dialog", { name: "Delete notes.md?" });
    // Nothing is sent until the confirmation is accepted.
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
    await user.click(within(confirm).getByRole("button", { name: "Delete" }));

    await waitFor(() => expect(screen.getByText("Moved notes.md to the trash")).toBeInTheDocument());
    const [url, init] = postCall() ?? [];
    expect(String(url)).toBe("/api/sessions/websocket%3Aa/files/delete");
    expect(postBody(init)).toEqual({ path: "notes.md" });
  });

  it("reports an action the gateway refuses", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") return jsonResponse({ error: "file action disabled" }, 403);
      const query = listingQuery(input);
      return jsonResponse(payload(query.get("path") ?? "", query.get("hidden") === "1", {
        actions: enabled("delete"),
      }));
    });
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Files" }));
    await screen.findByText("notes.md");

    await user.click(screen.getAllByRole("button", { name: /^Actions — / })[1]);
    await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
    await user.click(within(screen.getByRole("dialog", { name: "Delete notes.md?" })).getByRole("button", { name: "Delete" }));

    await waitFor(() => expect(screen.getByText("This action is turned off in Settings")).toBeInTheDocument());
    expect(screen.queryByText(/file action disabled/)).not.toBeInTheDocument();
    // The confirmation stays open, so the user can read the refusal before closing it.
    const refused = screen.getByRole("dialog", { name: "Delete notes.md?" });
    await user.click(within(refused).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Delete notes.md?" })).not.toBeInTheDocument());
  });

  it("edits a text file and saves it with the version it was opened with", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST") return jsonResponse({ path: "notes.md", content: "hello!", version: "v2", size: 6 });
      if (url.includes("/files/content?")) {
        return jsonResponse({ path: "notes.md", content: "hello", version: "v1", size: 5 });
      }
      const query = listingQuery(input);
      return jsonResponse(payload(query.get("path") ?? "", query.get("hidden") === "1", {
        actions: enabled("editText"),
      }));
    });
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Files" }));
    await screen.findByText("notes.md");

    // Only files can be edited, so only the file row has a menu.
    await user.click(screen.getByRole("button", { name: /^Actions — / }));
    await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
    const editor = await screen.findByRole("dialog", { name: "notes.md" });
    const text = within(editor).getByLabelText("Edit");
    await user.type(text, "!");
    await user.click(within(editor).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(screen.getByText("Saved notes.md")).toBeInTheDocument());
    const [url, init] = postCall() ?? [];
    expect(String(url)).toBe("/api/sessions/websocket%3Aa/files/content");
    expect(postBody(init)).toEqual({ path: "notes.md", content: "hello!", version: "v1" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "notes.md" })).not.toBeInTheDocument());
  });

  it("keeps the editor open when the file changed since it was opened", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST") return jsonResponse({ error: "file changed" }, 409);
      if (url.includes("/files/content?")) {
        return jsonResponse({ path: "notes.md", content: "hello", version: "v1", size: 5 });
      }
      const query = listingQuery(input);
      return jsonResponse(payload(query.get("path") ?? "", query.get("hidden") === "1", {
        actions: enabled("editText"),
      }));
    });
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Files" }));
    await screen.findByText("notes.md");

    // Only files can be edited, so only the file row has a menu.
    await user.click(screen.getByRole("button", { name: /^Actions — / }));
    await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
    const editor = await screen.findByRole("dialog", { name: "notes.md" });
    await user.click(within(editor).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(screen.getByText(
      "This file changed since you opened it. Close the editor and open it again.",
    )).toBeInTheDocument());
    expect(screen.getByRole("dialog", { name: "notes.md" })).toBeInTheDocument();
    await user.click(within(screen.getByRole("dialog", { name: "notes.md" })).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "notes.md" })).not.toBeInTheDocument());
  });

  it("asks before replacing an existing file and then sends the overwrite flag", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST") {
        return url.includes("overwrite=1")
          ? jsonResponse({ name: "notes.md", path: "notes.md", size: 1 }, 201)
          : jsonResponse({ error: "a file with this name already exists" }, 409);
      }
      const query = listingQuery(input);
      return jsonResponse(payload(query.get("path") ?? "", query.get("hidden") === "1", {
        actions: enabled("overwriteUploads"),
      }));
    });
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Files" }));
    await screen.findByText("notes.md");

    const input = screen.getByLabelText("Upload", { selector: "input" });
    await user.upload(input, new File(["x"], "notes.md", { type: "text/plain" }));
    const confirm = await screen.findByRole("dialog", { name: "Replace notes.md?" });
    await user.click(within(confirm).getByRole("button", { name: "Replace" }));

    await waitFor(() => expect(screen.getByText("Replaced notes.md")).toBeInTheDocument());
    const uploads = fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(uploads).toHaveLength(2);
    expect(String(uploads[0][0])).toBe("/api/sessions/websocket%3Aa/files/upload?path=");
    expect(String(uploads[1][0])).toBe("/api/sessions/websocket%3Aa/files/upload?path=&overwrite=1");
  });

  it("asks about each existing name and still uploads the other files", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST") {
        const headers = init.headers as Record<string, string>;
        const name = decodeURIComponent(headers["X-File-Name"]);
        if (url.includes("overwrite=1")) return jsonResponse({ name, path: name, size: 1 }, 201);
        if (name !== "fresh.txt") return jsonResponse({ error: "a file with this name already exists" }, 409);
        return jsonResponse({ name, path: name, size: 1 }, 201);
      }
      const query = listingQuery(input);
      return jsonResponse(payload(query.get("path") ?? "", query.get("hidden") === "1", {
        actions: enabled("overwriteUploads"),
      }));
    });
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Files" }));
    await screen.findByText("notes.md");

    const input = screen.getByLabelText("Upload", { selector: "input" });
    await user.upload(input, [
      new File(["x"], "notes.md", { type: "text/plain" }),
      new File(["x"], "fresh.txt", { type: "text/plain" }),
      new File(["x"], "old.txt", { type: "text/plain" }),
    ]);

    // Every file was tried, so one existing name no longer drops the rest.
    await waitFor(() => expect(screen.getByText("Uploaded fresh.txt")).toBeInTheDocument());
    const attempts = fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(attempts.map(([, init]) => decodeURIComponent((init?.headers as Record<string, string>)["X-File-Name"])))
      .toEqual(["notes.md", "fresh.txt", "old.txt"]);

    // The first conflict is asked about, and the second one after it.
    const first = await screen.findByRole("dialog", { name: "Replace notes.md?" });
    await user.click(within(first).getByRole("button", { name: "Replace" }));
    const second = await screen.findByRole("dialog", { name: "Replace old.txt?" });
    await user.click(within(second).getByRole("button", { name: "Replace" }));

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Replace old.txt?" })).not.toBeInTheDocument());
    const overwrites = fetchMock.mock.calls.filter(([url, init]) =>
      init?.method === "POST" && String(url).includes("overwrite=1"));
    expect(overwrites).toHaveLength(2);
  });

  it("asks the gateway for the search results again after an action", async () => {
    const user = userEvent.setup();
    const searchCalls = () => fetchMock.mock.calls
      .filter(([url]) => String(url).includes("/files/search?")).length;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST") {
        return jsonResponse({ path: "docs/deep/inner.txt", trash: ".trash/stamp/docs/deep/inner.txt" });
      }
      const query = listingQuery(input);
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
      return jsonResponse(payload(query.get("path") ?? "", query.get("hidden") === "1", {
        actions: enabled("delete"),
      }));
    });
    renderPanel();
    await user.click(screen.getByRole("button", { name: "Files" }));
    await screen.findByText("notes.md");

    await user.type(screen.getByLabelText("Filter files"), "inner");
    await user.click(screen.getByRole("switch", { name: "Search in subfolders" }));
    const found = await screen.findByText("inner.txt");
    expect(within(found.closest("li") as HTMLElement).getByTestId("files-row-meta"))
      .toHaveTextContent("docs/deep");
    const before = searchCalls();

    await user.click(screen.getByRole("button", { name: "Actions — docs/deep/inner.txt" }));
    await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
    await user.click(within(screen.getByRole("dialog", { name: "Delete docs/deep/inner.txt?" }))
      .getByRole("button", { name: "Delete" }));

    await waitFor(() => expect(screen.getByText("Moved docs/deep/inner.txt to the trash")).toBeInTheDocument());
    // The list under a running search is the search answer, so it is asked again.
    await waitFor(() => expect(searchCalls()).toBeGreaterThan(before));
  });
});

