import { expect, test } from "@playwright/test";

import {
  createAmbiguousJob,
  createJobTarget,
  createOpenIncident,
  reportIn,
  seed,
  type JobTarget,
} from "./fixtures.js";
import {
  expectAccessibleEverywhere,
  jobPath,
  signIn,
  signInWithKeyboard,
  tabTo,
} from "./helpers.js";

// The device journeys of ADR-008, with the keyboard only: from a
// device's page, resolve a job whose outcome is unknown; narrow the device
// list to one organization; and open another organization's device.

let target: JobTarget;

test.beforeAll(async ({ baseURL }) => {
  target = await createJobTarget(baseURL ?? "");
  // The device reports in, so its page shows it online and degraded.
  await reportIn(baseURL ?? "", target, "degraded");
});

function devicePath(deviceId: string): string {
  return `/dashboard/devices/${deviceId}`;
}

test("resolves a job whose outcome is unknown from its device's page", async ({
  baseURL,
  page,
}) => {
  const jobId = await createAmbiguousJob(baseURL ?? "", target);
  await createOpenIncident(baseURL ?? "", target, "Browser test: the pump is noisy.");
  await signInWithKeyboard(page, "Ana Admin");

  // Every run adds devices to the list, so the journey opens the device by its
  // address and uses the keyboard from there.
  await page.goto(devicePath(target.deviceId));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(target.assetName);
  const deviceStatus = page.locator(".head .status-line");
  await expect(deviceStatus).toContainText("Online");
  await expect(deviceStatus).toContainText("Degraded");
  await expect(page.getByRole("main")).toContainText("Browser test: the pump is noisy.");
  await expect(page.getByRole("main")).toContainText("Outcome unknown");
  await expectAccessibleEverywhere(page, "a device");

  await tabTo(page, page.locator(`main a[href="${jobPath(jobId)}"]`));
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`${jobPath(jobId)}$`));
  const jobStatus = page.locator(".head .status-line");
  await expect(jobStatus).toContainText("Outcome unknown");
  await expectAccessibleEverywhere(page, "a job whose outcome is unknown");

  // What was found: one radio group, whose arrow keys move the choice, then
  // the required reason.
  await tabTo(page, page.getByRole("radio", { name: /^Applied/ }));
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("radio", { name: /^Not applied/ })).toBeChecked();
  await tabTo(page, page.locator("#resolve-reason"));
  await page.keyboard.type("Checked on site by the browser test: no diagnostics were collected.");
  await tabTo(page, page.getByRole("button", { name: "Resolve" }));
  await page.keyboard.press("Enter");

  await expect(page).toHaveURL(new RegExp(`${jobPath(jobId)}$`));
  await expect(page.getByText("You resolved this job.")).toBeVisible();
  await expect(jobStatus).toContainText("Resolved");
  await expect(page.getByRole("main")).toContainText("no diagnostics were collected");
  await expect(page.getByRole("button", { name: "Resolve" })).toHaveCount(0);
  await expectAccessibleEverywhere(page, "a resolved job");

  // The job's page leads back to its device, where the job is now resolved.
  await tabTo(
    page,
    page.getByRole("main").getByRole("link", { exact: true, name: target.assetName }),
  );
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`${devicePath(target.deviceId)}$`));
  await expect(page.locator(`main tr:has(a[href="${jobPath(jobId)}"])`)).toContainText("Resolved");
});

test("narrows the device list to one organization", async ({ page }) => {
  // Signing in leads to the overview, whose navigation leads to the device list.
  await signInWithKeyboard(page, "Morgan Mixed");
  const primary = page.getByRole("navigation", { name: "Primary" });
  await tabTo(page, primary.getByRole("link", { name: "Devices" }));
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/dashboard\/devices$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Devices");
  const filter = page.getByRole("navigation", { name: "Organization" });
  await expect(filter.getByRole("link", { name: /^All organizations/ })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(page.getByRole("main")).toContainText(target.assetName);
  await expectAccessibleEverywhere(page, "the device list");

  await tabTo(page, filter.getByRole("link", { name: /^Borealis Maintenance/ }));
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/dashboard/devices\\?organization=${seed.borealis}$`));
  await expect(filter.getByRole("link", { name: /^Borealis Maintenance/ })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(page.getByRole("main")).not.toContainText(target.assetName);
  await expectAccessibleEverywhere(page, "the device list of one organization");
});

test("does not show another organization's device", async ({ page }) => {
  await signIn(page, "Bea Borealis");

  const response = await page.goto(devicePath(target.deviceId));
  expect(response?.status()).toBe(404);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Page not found");
  await expect(page.locator("body")).not.toContainText(target.assetName);
  await expectAccessibleEverywhere(page, "another organization's device");

  const list = await page.goto(`/dashboard/devices?organization=${seed.acme}`);
  expect(list?.status()).toBe(404);

  // Nor its forms for requesting maintenance and recording an incident (ADR-008).
  for (const form of ["request-maintenance", "record-incident"]) {
    const refused = await page.goto(`${devicePath(target.deviceId)}/${form}`);
    expect(refused?.status(), form).toBe(404);
    await expect(page.locator("body")).not.toContainText(target.assetName);
  }
});
