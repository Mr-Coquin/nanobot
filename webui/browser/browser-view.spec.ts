import { expect, test } from "@playwright/test";

const path = "/browser/fixture.html?case=browser-view";

test.beforeEach(async ({ page }) => {
  await page.goto(path);
  await page.getByRole("main").waitFor();
});

test("the desktop slot docks at the stored width with a usable resize handle", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 740 });
  const pane = page.getByTestId("browser-pane");
  await expect(pane).toBeVisible();
  const box = (await pane.boundingBox())!;
  expect(Math.abs(box.width - 544)).toBeLessThan(1);
  expect(box.height).toBeGreaterThan(500);
  await expect(pane.getByRole("button", { name: "Close browser" })).toBeVisible();
  await expect(pane.locator("canvas")).toHaveCount(1);

  // The resize handle is only interactive in the wide split layout.
  const handle = pane.locator(".file-preview-resize");
  await expect(handle).toBeVisible();
  const handleBox = (await handle.boundingBox())!;
  expect(Math.abs(handleBox.x - box.x)).toBeLessThan(2);

  // Dragging the handle widens the slot live.
  const shell = page.locator(".thread-preview-layout");
  const shellBox = (await shell.boundingBox())!;
  await page.mouse.move(handleBox.x + 1, handleBox.y + handleBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(shellBox.x + 40, handleBox.y + handleBox.height / 2, { steps: 4 });
  await page.mouse.up();
  const widened = (await pane.boundingBox())!;
  expect(widened.width).toBeGreaterThan(box.width + 100);
});

test("the disconnected state recovers through the toast action", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 740 });
  await expect(page.getByTestId("browser-pane")).toBeVisible();
  await page.getByRole("button", { name: "Disconnected" }).click();
  await expect(page.getByText("Browser view disconnected.")).toBeVisible();
  await page.getByRole("button", { name: "Reconnect" }).click();
  await expect(page.getByRole("status")).toBeVisible();
  await page.getByRole("button", { name: "Connected" }).click();
  await expect(page.locator("canvas")).toBeVisible();
});

test("the pane covers the thread full width on mobile screens", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const pane = page.getByTestId("browser-pane");
  await expect(pane).toBeVisible();
  const shell = page.locator(".thread-preview-layout");
  const shellBox = (await shell.boundingBox())!;
  const paneBox = (await pane.boundingBox())!;
  // The overlay pane spans the whole thread shell instead of the desktop slot width.
  expect(Math.abs(paneBox.width - shellBox.width)).toBeLessThan(1);
  expect(Math.abs(paneBox.x - shellBox.x)).toBeLessThan(1);
  expect(paneBox.width).toBeGreaterThan(300);
  expect(paneBox.width).toBeLessThan(360);
  // The resize handle stays out of the way on touch layouts.
  await expect(pane.locator(".file-preview-resize")).toBeHidden();
  await expect(page.getByRole("region", { name: "Browser live view" })).toBeVisible();
});
