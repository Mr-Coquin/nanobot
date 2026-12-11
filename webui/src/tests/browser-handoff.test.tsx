import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BrowserHandoffRow } from "@/components/thread/activity/BrowserHandoffRow";
import { BrowserPanelContext } from "@/components/thread/activity/browser-panel-context";
import {
  buildTrajectoryGraph,
  describeLiveTrajectoryActivity,
} from "@/components/thread/activity/trajectory-graph-model";
import i18n, { setAppLanguage } from "@/i18n";
import type { FileEditSummary } from "@/components/thread/activity/FileEditRow";
import type { McpServer } from "@/components/thread/activity/tool-event-utils";
import type { CliAppInfo, ToolProgressEvent, UIMessage } from "@/lib/types";

const EMPTY_EDITS = new Map<string, FileEditSummary[]>();
const EMPTY_CLI = new Map<string, CliAppInfo>();
const EMPTY_MCP = new Map<string, McpServer>();

function traceMessage(id: string, toolEvents: ToolProgressEvent[]): UIMessage {
  return { id, role: "tool", kind: "trace", content: "", traces: [], toolEvents, createdAt: 1 };
}

describe("BrowserHandoffRow", () => {
  beforeEach(async () => {
    cleanup();
    await setAppLanguage("en");
  });
  afterEach(cleanup);

  it("shows the reason and opens the browser panel from the handoff card", () => {
    const openBrowser = vi.fn();
    render(
      <BrowserPanelContext.Provider value={openBrowser}>
        <BrowserHandoffRow reason="solve the CAPTCHA on the login page" anchorIndex={2} />
      </BrowserPanelContext.Provider>,
    );
    expect(screen.getByTestId("browser-handoff-row")).toHaveAttribute("data-trajectory-anchor", "2");
    expect(screen.getByText("Browser handoff")).toBeInTheDocument();
    expect(screen.getByText("solve the CAPTCHA on the login page")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open browser" }));
    expect(openBrowser).toHaveBeenCalledOnce();
  });

  it("hides the action when the gateway has no browser view, and marks errors", () => {
    render(<BrowserHandoffRow reason="enter the 2FA code" />);
    expect(screen.queryByRole("button", { name: "Open browser" })).not.toBeInTheDocument();
    expect(screen.getByText("enter the 2FA code")).toBeInTheDocument();

    cleanup();
    render(<BrowserHandoffRow reason="" error />);
    expect(screen.getByText("Browser handoff")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open browser" })).not.toBeInTheDocument();
  });
});

describe("browser_request_human trajectory", () => {
  it("renders the handoff as its own persisted card instead of a generic tool row", async () => {
    await setAppLanguage("en");
    const handoff: ToolProgressEvent = {
      call_id: "handoff-1",
      name: "browser_request_human",
      arguments: { reason: "confirm the payment" },
      phase: "end",
    };
    const graph = buildTrajectoryGraph([traceMessage("t1", [handoff])], EMPTY_EDITS, false, undefined, EMPTY_CLI);
    const row = graph.rows.find((entry) => entry.kind === "browser-handoff");
    expect(row).toBeDefined();
    expect(row!.payload).toEqual({ type: "browser-handoff", reason: "confirm the payment" });
    expect(graph.rows.some((entry) => entry.kind === "tool")).toBe(false);
    expect(graph.stats.other).toBe(1);

    const live = buildTrajectoryGraph(
      [traceMessage("t1", [{ ...handoff, phase: "start" }])],
      EMPTY_EDITS,
      true,
      undefined,
      EMPTY_CLI,
    );
    expect(describeLiveTrajectoryActivity(live, EMPTY_MCP, i18n.t)).toContain("Waiting for browser input");
  });
});
