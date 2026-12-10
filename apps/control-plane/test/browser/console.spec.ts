import { expect, test } from "@playwright/test";

import { expectNoAccessibilityViolations, signIn, signInWithKeyboard, tabTo } from "./helpers.js";

// Keyboard and accessibility journeys of the operator console (ADR-008),
// against the development control plane and its seed data.

const ADMINISTRATOR = "Ana Admin";
// The preferences journey crosses the home page, the overview, to reach its
// footer. Each run of the other journeys adds devices, incidents and jobs to
// Acme Field Services, so this one signs in as Bea Borealis, an administrator
// of an organization that they leave alone.
const SHORT_LIST_ADMINISTRATOR = "Bea Borealis";

test.describe("keyboard journeys", () => {
  test("signs in and reaches the overview", async ({ page }) => {
    await signInWithKeyboard(page, ADMINISTRATOR);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Overview");
    await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
    // An administrator sees the jobs waiting for their approval.
    const main = page.getByRole("main");
    for (const part of [
      "Fleet",
      "Waiting for your approval",
      "Waiting for a resolution",
      "Not online",
      "Unresolved incidents",
    ]) {
      await expect(
        main.getByRole("heading", { level: 2, name: new RegExp(`^${part}`) }),
      ).toBeVisible();
    }

    // The fleet's link, before any list, leads on to the device list.
    await tabTo(page, main.getByRole("link", { name: "All devices" }).first());
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/dashboard\/devices$/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Devices");
  });

  test("skips to the main content, then moves between sections", async ({ page }) => {
    await signInWithKeyboard(page, ADMINISTRATOR);

    // The skip link is the first stop, and it is visible when focused. The
    // preferences page has controls in its main content to land on.
    await page.goto("/dashboard/preferences");
    await page.keyboard.press("Tab");
    const skip = page.getByRole("link", { name: "Skip to main content" });
    await expect(skip).toBeFocused();
    await expect(skip).toBeInViewport();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    expect(
      await page.evaluate(() => document.activeElement?.closest("main") !== null),
      "the next stop after the skip link is in the main content",
    ).toBe(true);

    // The primary navigation marks the current section.
    const primary = page.getByRole("navigation", { name: "Primary" });
    await page.goto("/dashboard");
    await tabTo(page, primary.getByRole("link", { name: "Incidents" }));
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/dashboard\/incidents$/);
    await expect(primary.getByRole("link", { name: "Incidents" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await tabTo(page, primary.getByRole("link", { name: "Remote jobs" }));
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/dashboard\/remote-jobs$/);
    await expect(primary.getByRole("link", { name: "Remote jobs" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await tabTo(page, primary.getByRole("link", { name: "Runbooks" }));
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/dashboard\/runbooks$/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Runbooks");
    await expect(primary.getByRole("link", { name: "Runbooks" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await tabTo(page, primary.getByRole("link", { name: "Overview" }));
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/dashboard$/);
    await expect(primary.getByRole("link", { name: "Overview" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  test("chooses the theme and the time zone", async ({ page }) => {
    await signInWithKeyboard(page, SHORT_LIST_ADMINISTRATOR);
    await tabTo(page, page.getByRole("contentinfo").getByRole("link", { name: "Preferences" }));
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/dashboard\/preferences$/);

    // The radio group is one stop; the arrow keys move the choice.
    await tabTo(page, page.getByRole("radio", { name: /^System/ }));
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("radio", { name: /^Dark/ })).toBeChecked();

    // The next stop is the time zone; typing a name selects it.
    const zone = page.getByRole("combobox", { name: "Time zone" });
    await page.keyboard.press("Tab");
    await expect(zone).toBeFocused();
    await page.keyboard.type("Europe/Madrid");
    await expect(zone).toHaveValue("Europe/Madrid");

    await tabTo(page, page.getByRole("button", { name: "Save preferences" }));
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/dashboard\/preferences$/);
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect(page.getByRole("radio", { name: /^Dark/ })).toBeChecked();
    await expect(zone).toHaveValue("Europe/Madrid");

    // The other pages follow, and their times are in the chosen zone.
    await page.goto("/dashboard/remote-jobs");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect(page.getByRole("contentinfo")).toContainText(
      "Times are in your time zone, Europe/Madrid.",
    );
  });
});

const consolePages = [
  { name: "overview", path: "/dashboard" },
  { name: "devices", path: "/dashboard/devices" },
  { name: "incidents", path: "/dashboard/incidents" },
  { name: "remote jobs", path: "/dashboard/remote-jobs" },
  { name: "runbooks", path: "/dashboard/runbooks" },
  { name: "preferences", path: "/dashboard/preferences" },
  { name: "page not found", path: "/dashboard/no-such-page" },
];

const viewports = [
  { height: 800, name: "desktop", width: 1280 },
  { height: 844, name: "mobile", width: 390 },
];

for (const viewport of viewports) {
  for (const colorScheme of ["light", "dark"] as const) {
    test.describe(`WCAG 2.2 A/AA, ${viewport.name}, ${colorScheme}`, () => {
      test.use({ colorScheme, viewport: { height: viewport.height, width: viewport.width } });

      test("pages without a session", async ({ page }) => {
        await page.goto("/dev/login");
        await expectNoAccessibilityViolations(page, "the development sign-in");
        const response = await page.goto("/dashboard");
        expect(response?.status()).toBe(401);
        await expectNoAccessibilityViolations(page, "the sign-in required page");
      });

      test("console pages", async ({ page }) => {
        await signIn(page, ADMINISTRATOR);
        for (const consolePage of consolePages) {
          await page.goto(consolePage.path);
          await expect(page.getByRole("main")).toBeVisible();
          await expectNoAccessibilityViolations(page, consolePage.name);
        }
      });
    });
  }
}
