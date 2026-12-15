import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ExternalAppsPanel } from "@/components/ExternalAppsPanel";
import {
  externalAppNameError,
  isEmbeddableAppUrl,
  nextExternalAppId,
} from "@/lib/external-apps";
import type { ExternalAppConfig, SettingsPayload } from "@/lib/types";
import {
  installSettingsViewTestHooks,
  renderSettingsView,
  requestMutationMock,
  settingsPayload,
} from "@/tests/settings-test-utils";

const GRAFANA: ExternalAppConfig = { id: "grafana", name: "Grafana", url: "https://dash.example.com" };
const JENKINS: ExternalAppConfig = { id: "jenkins", name: "Jenkins", url: "http://127.0.0.1:8080" };

function payloadWithApps(apps: ExternalAppConfig[]): SettingsPayload {
  return { ...settingsPayload(), external_apps: apps };
}

describe("Settings external apps section", () => {
  installSettingsViewTestHooks();

  it("shows the empty state and adds a valid https app", async () => {
    const user = userEvent.setup();
    requestMutationMock.mockResolvedValue(payloadWithApps([GRAFANA]));
    renderSettingsView({ initialSection: "externalApps", initialSettings: settingsPayload() });

    expect(screen.getByText("No external apps yet.")).toBeVisible();
    expect(requestMutationMock).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Add app" }));
    await user.type(screen.getByLabelText("Name"), "  Grafana  ");
    await user.type(screen.getByLabelText("URL"), "  https://dash.example.com  ");
    await user.click(screen.getByRole("button", { name: "Add app" }));

    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.external_apps.update",
      { external_apps: [GRAFANA] },
      expect.any(Number),
    ));
    expect(await screen.findByText(GRAFANA.url)).toBeVisible();
  });

  it("rejects javascript and malformed URLs without calling the gateway", async () => {
    const user = userEvent.setup();
    renderSettingsView({ initialSection: "externalApps", initialSettings: settingsPayload() });

    for (const url of ["javascript:alert(1)", "not-a-url", "https://bad host.com"]) {
      await user.click(screen.getByRole("button", { name: "Add app" }));
      await user.type(screen.getByLabelText("Name"), "Evil");
      await user.type(screen.getByLabelText("URL"), url);
      await user.click(screen.getByRole("button", { name: "Add app" }));
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Enter a valid http:// or https:// URL.",
      );
      expect(requestMutationMock).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: "Cancel" }));
    }
  });

  it("rejects an empty name inline", async () => {
    const user = userEvent.setup();
    renderSettingsView({ initialSection: "externalApps", initialSettings: settingsPayload() });

    await user.click(screen.getByRole("button", { name: "Add app" }));
    await user.type(screen.getByLabelText("URL"), "https://dash.example.com");
    await user.click(screen.getByRole("button", { name: "Add app" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Enter a name.");
    expect(requestMutationMock).not.toHaveBeenCalled();
  });

  it("edits an existing app and saves the whole list", async () => {
    const user = userEvent.setup();
    const updated = { ...GRAFANA, name: "Dashboards", url: "https://dash.example.com/team" };
    requestMutationMock.mockResolvedValue(payloadWithApps([updated]));
    renderSettingsView({ initialSection: "externalApps", initialSettings: payloadWithApps([GRAFANA]) });

    await user.click(screen.getByRole("button", { name: "Edit" }));
    const nameInput = screen.getByLabelText("Name");
    expect(nameInput).toHaveValue(GRAFANA.name);
    await user.clear(nameInput);
    await user.type(nameInput, updated.name);
    await user.clear(screen.getByLabelText("URL"));
    await user.type(screen.getByLabelText("URL"), updated.url);
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.external_apps.update",
      { external_apps: [updated] },
      expect.any(Number),
    ));
  });

  it("deletes an app from the row action and saves the remaining list", async () => {
    const user = userEvent.setup();
    requestMutationMock.mockResolvedValue(payloadWithApps([GRAFANA]));
    renderSettingsView({ initialSection: "externalApps", initialSettings: payloadWithApps([GRAFANA, JENKINS]) });

    await user.click(screen.getByRole("button", { name: "Delete Jenkins" }));

    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.external_apps.update",
      { external_apps: [GRAFANA] },
      expect.any(Number),
    ));
  });

  it("rejects names longer than 80 characters and enforces the 20-app limit", async () => {
    const user = userEvent.setup();
    renderSettingsView({ initialSection: "externalApps", initialSettings: settingsPayload() });

    await user.click(screen.getByRole("button", { name: "Add app" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "a".repeat(81) } });
    fireEvent.change(screen.getByLabelText("URL"), { target: { value: "https://dash.example.com" } });
    await user.click(screen.getByRole("button", { name: "Add app" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Name must be at most 80 characters.",
    );
    expect(requestMutationMock).not.toHaveBeenCalled();

    cleanup();
    const twentyApps = Array.from({ length: 20 }, (_, i) => ({
      id: `app-${i}`,
      name: `App ${i}`,
      url: `https://app-${i}.example.com`,
    }));
    renderSettingsView({ initialSection: "externalApps", initialSettings: payloadWithApps(twentyApps) });
    await user.click(screen.getByRole("button", { name: "Add app" }));
    await user.type(screen.getByLabelText("Name"), "One Too Many");
    await user.type(screen.getByLabelText("URL"), "https://extra.example.com");
    await user.click(screen.getByRole("button", { name: "Add app" }));
    expect(await screen.findByText("Up to 20 apps are supported.")).toBeVisible();
    expect(requestMutationMock).not.toHaveBeenCalled();
  });

  it("surfaces an error toast when saving external apps fails", async () => {
    const user = userEvent.setup();
    requestMutationMock.mockRejectedValueOnce(new Error("save rejected"));
    renderSettingsView({ initialSection: "externalApps", initialSettings: settingsPayload() });

    await user.click(screen.getByRole("button", { name: "Add app" }));
    await user.type(screen.getByLabelText("Name"), "Grafana");
    await user.type(screen.getByLabelText("URL"), "https://dash.example.com");
    await user.click(screen.getByRole("button", { name: "Add app" }));

    expect(await screen.findByText("save rejected")).toBeVisible();
  });

  it("generates unique ids on name collisions and rejects whitespace URLs", () => {
    expect(nextExternalAppId("Grafana", ["grafana", "grafana-2"])).toBe("grafana-3");
    expect(nextExternalAppId("???", [])).toBe("app");
    expect(isEmbeddableAppUrl("https://example.com/path")).toBe(true);
    expect(isEmbeddableAppUrl("https:/example.com")).toBe(false);
    expect(isEmbeddableAppUrl("https:example.com")).toBe(false);
    expect(isEmbeddableAppUrl("http:///example.com")).toBe(false);
    expect(isEmbeddableAppUrl("https://example.com:bad")).toBe(false);
    expect(isEmbeddableAppUrl("https://example.com:99999")).toBe(false);
    expect(isEmbeddableAppUrl("https://bad host.com")).toBe(false);
    expect(isEmbeddableAppUrl("https://example.com\nfoo")).toBe(false);
    expect(externalAppNameError("😀".repeat(80))).toBeNull();
    expect(externalAppNameError("😀".repeat(81))).toBe("tooLong");
  });
});

function renderPanel(props: Partial<Parameters<typeof ExternalAppsPanel>[0]>) {
  return render(
    <ExternalAppsPanel
      apps={[GRAFANA, JENKINS]}
      open
      width={420}
      activeId={GRAFANA.id}
      onSelect={() => {}}
      onClose={() => {}}
      onResizeStart={() => {}}
      {...props}
    />,
  );
}

describe("External apps panel", () => {
  afterEach(() => cleanup());

  it("renders app tabs, the active iframe, and toolbar actions", () => {
    const onSelect = vi.fn();
    renderPanel({ onSelect });

    const tabs = screen.getByRole("tablist", { name: "External apps" });
    expect(tabs).toBeVisible();
    expect(within(tabs).getAllByRole("tab")).toHaveLength(2);

    const frame = screen.getByTitle(GRAFANA.name);
    expect(frame).toHaveAttribute("src", GRAFANA.url);
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");

    const newTab = screen.getByRole("link", { name: "Open in new tab" });
    expect(newTab).toHaveAttribute("href", GRAFANA.url);
    expect(newTab).toHaveAttribute("target", "_blank");
    expect(newTab).toHaveAttribute("rel", "noopener noreferrer");

    expect(screen.getByRole("button", { name: "Reload" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Close external apps" })).toBeVisible();
    expect(screen.getByText(/site blocks embedding/)).toBeVisible();
  });

  it("switches apps from the tab list", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const { rerender } = renderPanel({ onSelect });

    await user.click(screen.getByRole("tab", { name: JENKINS.name }));
    expect(onSelect).toHaveBeenCalledWith(JENKINS.id);

    rerender(
      <ExternalAppsPanel
        apps={[GRAFANA, JENKINS]}
        open
        width={420}
        activeId={JENKINS.id}
        onSelect={() => {}}
        onClose={() => {}}
        onResizeStart={() => {}}
      />,
    );
    expect(screen.getByTitle(JENKINS.name)).toHaveAttribute("src", JENKINS.url);
    expect(screen.queryByTitle(GRAFANA.name)).not.toBeInTheDocument();
  });

  it("supports keyboard roving focus across app tabs and wires ARIA panel ids", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    renderPanel({ onSelect });

    const firstTab = screen.getByRole("tab", { name: GRAFANA.name });
    const secondTab = screen.getByRole("tab", { name: JENKINS.name });
    const panel = screen.getByRole("tabpanel");

    expect(firstTab).toHaveAttribute("aria-controls", panel.id);
    expect(panel).toHaveAttribute("aria-labelledby", firstTab.id);

    firstTab.focus();
    await user.keyboard("{ArrowRight}");
    expect(onSelect).toHaveBeenCalledWith(JENKINS.id);
    expect(secondTab).toHaveFocus();

    await user.keyboard("{Home}");
    expect(onSelect).toHaveBeenLastCalledWith(GRAFANA.id);
    expect(firstTab).toHaveFocus();

    await user.keyboard("{End}");
    expect(onSelect).toHaveBeenLastCalledWith(JENKINS.id);
    expect(secondTab).toHaveFocus();
  });

  it("remounts the frame on reload and reports close", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    renderPanel({ onClose });

    const before = screen.getByTitle(GRAFANA.name);
    await user.click(screen.getByRole("button", { name: "Reload" }));
    const after = screen.getByTitle(GRAFANA.name);
    expect(after).toHaveAttribute("src", GRAFANA.url);
    expect(after).not.toBe(before);

    await user.click(screen.getByRole("button", { name: "Close external apps" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows the app title without tabs for a single app and refuses unsafe URLs", () => {
    const unsafe: ExternalAppConfig = { id: "evil", name: "Evil", url: "javascript:alert(1)" };
    renderPanel({ apps: [unsafe], activeId: unsafe.id });

    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(screen.getByText(unsafe.name)).toBeVisible();
    expect(screen.queryByTitle(unsafe.name)).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Open in new tab" })).not.toBeInTheDocument();
    expect(screen.getByText(/not an http\(s\) link/)).toBeVisible();
  });
});
