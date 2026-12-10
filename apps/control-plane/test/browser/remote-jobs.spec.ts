import { expect, test } from "@playwright/test";

import { createJobTarget, createPendingJob, seed, type JobTarget } from "./fixtures.js";
import {
  expectAccessibleEverywhere,
  jobPath,
  signIn,
  signInWithKeyboard,
  tabTo,
} from "./helpers.js";

// The remote job journeys of ADR-008, with the keyboard only:
// request maintenance from a device's page (ADR-008), review a job and see the
// notice, narrow the list to one organization, and open another organization's
// job.

let target: JobTarget;

test.beforeAll(async ({ baseURL }) => {
  target = await createJobTarget(baseURL ?? "");
});

test("requests maintenance from a device's page, and sees the notice", async ({ page }) => {
  const devicePath = `/dashboard/devices/${target.deviceId}`;
  await signInWithKeyboard(page, "Morgan Mixed");
  await page.goto(devicePath);
  await tabTo(page, page.getByRole("link", { name: "Request maintenance" }));
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`${devicePath}/request-maintenance$`));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Request maintenance");
  await expect(page.locator(".head .context")).toContainText(target.assetName);
  const runbooks = page.getByRole("group", { name: /^Runbook/ }).getByRole("radio");
  const restart = page.getByRole("radio", { name: /^Restart service \(development\)/ });
  const request = page.getByRole("button", { name: "Request maintenance" });
  await expect(restart).not.toBeChecked();
  await expect(page.getByRole("radio", { name: /^4 hours/ })).toBeChecked();
  await expectAccessibleEverywhere(page, "the maintenance form");

  // The browser asks for a runbook itself. Without its check, the server
  // refuses the form, which comes back with a summary that links to the group.
  await runbooks.evaluateAll((radios) => {
    for (const radio of radios) {
      radio.removeAttribute("required");
    }
  });
  await tabTo(page, request);
  const [refusal] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith(`${devicePath}/request-maintenance`),
    ),
    page.keyboard.press("Enter"),
  ]);
  expect(refusal.status()).toBe(400);
  await expect(page).toHaveTitle(/^Error: Request maintenance on /);
  await expect(page.getByRole("heading", { level: 2, name: "There is a problem" })).toBeVisible();
  await expectAccessibleEverywhere(page, "the maintenance form with an error");

  // The summary's link leads to the group's first choice, the next stop after
  // it. From there the arrow keys move the choice.
  const problem = page.getByRole("link", { name: "Choose a runbook." });
  await expect(problem).toHaveAttribute("href", "#runbook-1");
  await expect(runbooks.first()).toHaveAttribute("id", "runbook-1");
  await tabTo(page, problem);
  await page.keyboard.press("Tab");
  await expect(runbooks.first()).toBeFocused();
  for (let moves = await runbooks.count(); moves > 0 && !(await restart.isChecked()); moves -= 1) {
    await page.keyboard.press("ArrowDown");
  }
  await expect(restart).toBeChecked();
  await tabTo(page, page.getByRole("radio", { name: /^4 hours/ }));
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("radio", { name: /^8 hours/ })).toBeChecked();
  await tabTo(page, request);
  await page.keyboard.press("Enter");

  await expect(page).toHaveURL(/\/dashboard\/remote-jobs\/[0-9a-f-]{36}$/);
  await expect(page.getByText("You requested this job.")).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    `Restart service (development) on ${target.assetName}`,
  );
  await expect(page.locator(".head .status-line")).toContainText("Waiting for approval");
  await expect(page.getByRole("main")).toContainText(/in (?:8 h|7 h 59 min)/);
  await expectAccessibleEverywhere(page, "a requested job");
});

test("approves a pending job and sees the notice", async ({ baseURL, page }) => {
  const jobId = await createPendingJob(baseURL ?? "", target);
  await signInWithKeyboard(page, "Ana Admin");
  await page.goto(jobPath(jobId));
  const status = page.locator(".head .status-line");
  await expect(status).toContainText("Waiting for approval");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    `Restart service (development) on ${target.assetName}`,
  );
  await expectAccessibleEverywhere(page, "a job waiting for approval");

  await tabTo(page, page.locator("#review-reason"));
  await page.keyboard.type("Checked by the browser test.");
  await tabTo(page, page.getByRole("button", { name: "Approve" }));
  await page.keyboard.press("Enter");

  await expect(page).toHaveURL(new RegExp(`${jobPath(jobId)}$`));
  await expect(page.getByText("You approved this job.")).toBeVisible();
  await expect(status).toContainText("Ready");
  await expect(page.locator(".log")).toContainText("Checked by the browser test.");
  await expectAccessibleEverywhere(page, "a job after its approval");
});

test("rejects a pending job with the same form", async ({ baseURL, page }) => {
  const jobId = await createPendingJob(baseURL ?? "", target);
  await signInWithKeyboard(page, "Ana Admin");
  await page.goto(jobPath(jobId));

  await tabTo(page, page.getByRole("button", { name: "Reject" }));
  await page.keyboard.press("Enter");

  await expect(page).toHaveURL(new RegExp(`${jobPath(jobId)}$`));
  await expect(page.getByText("You rejected this job.")).toBeVisible();
  await expect(page.locator(".head .status-line")).toContainText("Rejected");
  await expect(page.getByRole("button", { name: "Approve" })).toHaveCount(0);
});

test("narrows the list to one organization", async ({ page }) => {
  await signInWithKeyboard(page, "Morgan Mixed");
  await page.goto("/dashboard/remote-jobs");
  const filter = page.getByRole("navigation", { name: "Organization" });
  await expect(filter.getByRole("link", { name: /^All organizations/ })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expectAccessibleEverywhere(page, "the remote job list");

  await tabTo(page, filter.getByRole("link", { name: /^Borealis Maintenance/ }));
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(
    new RegExp(`/dashboard/remote-jobs\\?organization=${seed.borealis}$`),
  );
  await expect(filter.getByRole("link", { name: /^Borealis Maintenance/ })).toHaveAttribute(
    "aria-current",
    "page",
  );
  // The Acme jobs that this run created are not listed.
  await expect(page.getByRole("main")).not.toContainText(target.assetName);
  await expectAccessibleEverywhere(page, "the remote job list of one organization");
});

test("does not show another organization's job", async ({ baseURL, page }) => {
  const jobId = await createPendingJob(baseURL ?? "", target);
  await signIn(page, "Bea Borealis");

  const response = await page.goto(jobPath(jobId));
  expect(response?.status()).toBe(404);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Page not found");
  await expect(page.locator("body")).not.toContainText(target.assetName);
  await expectAccessibleEverywhere(page, "another organization's job");

  const list = await page.goto(`/dashboard/remote-jobs?organization=${seed.acme}`);
  expect(list?.status()).toBe(404);
});
