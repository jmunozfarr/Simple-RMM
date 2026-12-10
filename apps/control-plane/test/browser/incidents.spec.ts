import { expect, test } from "@playwright/test";

import {
  acknowledgeIncident,
  createJobTarget,
  createOpenIncident,
  seed,
  type JobTarget,
} from "./fixtures.js";
import { expectAccessibleEverywhere, signIn, signInWithKeyboard, tabTo } from "./helpers.js";

// The incident journeys of ADR-008, with the keyboard only:
// record an incident from its device's page (ADR-008), acknowledge and
// resolve an incident with its one form and see the notice, post a form that
// another change has overtaken, narrow the list to one organization, and open
// another organization's incident.

let target: JobTarget;

test.beforeAll(async ({ baseURL }) => {
  target = await createJobTarget(baseURL ?? "");
});

function incidentPath(incidentId: string): string {
  return `/dashboard/incidents/${incidentId}`;
}

test("records an incident from its device's page, and sees the notice", async ({ page }) => {
  const devicePath = `/dashboard/devices/${target.deviceId}`;
  await signInWithKeyboard(page, "Morgan Mixed");
  await page.goto(devicePath);
  await tabTo(page, page.getByRole("link", { name: "Record incident" }));
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`${devicePath}/record-incident$`));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Record an incident");
  await expect(page.locator(".head .context")).toContainText(target.assetName);
  await expectAccessibleEverywhere(page, "the incident form");

  // Spaces pass the browser's check of a required field, and the server
  // refuses them: the form comes back with a summary that links to the field.
  const summary = page.getByRole("textbox", { name: /^What is happening\?/ });
  await tabTo(page, summary);
  await page.keyboard.type("   ");
  await tabTo(page, page.getByRole("button", { name: "Record incident" }));
  const [refusal] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith(`${devicePath}/record-incident`),
    ),
    page.keyboard.press("Enter"),
  ]);
  expect(refusal.status()).toBe(400);
  await expect(page).toHaveTitle(/^Error: Record an incident on /);
  await expect(page.getByRole("heading", { level: 2, name: "There is a problem" })).toBeVisible();
  await expect(summary).toHaveAttribute("aria-invalid", "true");
  await expectAccessibleEverywhere(page, "the incident form with an error");

  // The summary's link leads to the field, the next stop after it. The test
  // does not follow the link: in Playwright's WebKit, following it focuses the
  // field, but the text typed next does not reach it.
  const problem = page.getByRole("link", { name: "Describe what is happening." });
  await expect(problem).toHaveAttribute("href", "#summary");
  await tabTo(page, problem);
  await page.keyboard.press("Tab");
  await expect(summary).toBeFocused();
  await page.keyboard.type("Browser test: the alarm sounds every hour.");
  await tabTo(page, page.getByRole("button", { name: "Record incident" }));
  await page.keyboard.press("Enter");

  await expect(page).toHaveURL(/\/dashboard\/incidents\/[0-9a-f-]{36}$/);
  await expect(page.getByText("You recorded this incident.")).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    `Incident on ${target.assetName}`,
  );
  await expect(page.locator(".quote")).toHaveText("Browser test: the alarm sounds every hour.");
  await expectAccessibleEverywhere(page, "a recorded incident");
});

test("acknowledges and resolves an incident, and sees the notice", async ({ baseURL, page }) => {
  const summary = "Browser test: the display is blank.";
  const incidentId = await createOpenIncident(baseURL ?? "", target, summary);
  await signInWithKeyboard(page, "Morgan Mixed");
  await page.goto(incidentPath(incidentId));
  const status = page.locator(".head .status-line");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    `Incident on ${target.assetName}`,
  );
  await expect(status).toContainText("Open");
  await expect(page.locator(".quote")).toHaveText(summary);
  await expectAccessibleEverywhere(page, "an open incident");

  await tabTo(page, page.getByRole("button", { name: "Acknowledge" }));
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`${incidentPath(incidentId)}$`));
  await expect(page.getByText("You acknowledged this incident.")).toBeVisible();
  await expect(status).toContainText("Acknowledged");
  await expect(page.getByRole("button", { name: "Acknowledge" })).toHaveCount(0);
  await expectAccessibleEverywhere(page, "an acknowledged incident");

  await tabTo(page, page.getByRole("button", { name: "Resolve" }));
  await page.keyboard.press("Enter");
  await expect(page.getByText("You resolved this incident.")).toBeVisible();
  await expect(status).toContainText("Resolved");
  await expect(page.locator(".log")).toContainText("Resolved by Morgan Mixed");
  await expect(page.getByRole("button", { name: "Resolve" })).toHaveCount(0);
});

test("refuses a form that another change has overtaken", async ({ baseURL, page }) => {
  const incidentId = await createOpenIncident(
    baseURL ?? "",
    target,
    "Browser test: changed while its page was open.",
  );
  await signInWithKeyboard(page, "Morgan Mixed");
  await page.goto(incidentPath(incidentId));
  await expect(page.locator(".head .status-line")).toContainText("Open");

  // Oscar Operator acknowledges it while Morgan's page still offers Acknowledge.
  await acknowledgeIncident(baseURL ?? "", incidentId);
  await tabTo(page, page.getByRole("button", { name: "Acknowledge" }));
  const [refusal] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith(`${incidentPath(incidentId)}/transitions`),
    ),
    page.keyboard.press("Enter"),
  ]);
  expect(refusal.status()).toBe(409);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("The action was not completed");
  await expect(page.getByRole("main")).toContainText(
    "It may have changed since the page was loaded.",
  );
  await expectAccessibleEverywhere(page, "a refused incident form");

  // Back on the incident's page, it shows Oscar's change, and no notice of Morgan's.
  await tabTo(page, page.getByRole("link", { name: "Back to the incident" }));
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`${incidentPath(incidentId)}$`));
  await expect(page.locator(".head .status-line")).toContainText("Acknowledged");
  await expect(page.locator(".log")).toContainText("Acknowledged by Oscar Operator");
  await expect(page.getByText("You acknowledged this incident.")).toHaveCount(0);
});

test("narrows the incident list to one organization", async ({ baseURL, page }) => {
  await createOpenIncident(baseURL ?? "", target, "Browser test: listed in Acme only.");
  await signInWithKeyboard(page, "Morgan Mixed");
  await page.goto("/dashboard/incidents");
  const filter = page.getByRole("navigation", { name: "Organization" });
  await expect(filter.getByRole("link", { name: /^All organizations/ })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(page.getByRole("main")).toContainText(target.assetName);
  await expectAccessibleEverywhere(page, "the incident list");

  await tabTo(page, filter.getByRole("link", { name: /^Borealis Maintenance/ }));
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/dashboard/incidents\\?organization=${seed.borealis}$`));
  await expect(filter.getByRole("link", { name: /^Borealis Maintenance/ })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(page.getByRole("main")).not.toContainText(target.assetName);
  await expectAccessibleEverywhere(page, "the incident list of one organization");
});

test("does not show another organization's incident", async ({ baseURL, page }) => {
  const incidentId = await createOpenIncident(
    baseURL ?? "",
    target,
    "Browser test: hidden from Borealis.",
  );
  await signIn(page, "Bea Borealis");

  const response = await page.goto(incidentPath(incidentId));
  expect(response?.status()).toBe(404);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Page not found");
  await expect(page.locator("body")).not.toContainText(target.assetName);
  await expect(page.locator("body")).not.toContainText("hidden from Borealis");
  await expectAccessibleEverywhere(page, "another organization's incident");

  const list = await page.goto(`/dashboard/incidents?organization=${seed.acme}`);
  expect(list?.status()).toBe(404);
});
