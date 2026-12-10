import { join } from "node:path";

import { expect, test, type Locator, type Page } from "@playwright/test";

import { signIn } from "./helpers.js";

// The README's screenshots (docs/images/), taken by `./scripts/dev screenshots`
// with screenshots.config.ts. They show what `./scripts/dev demo` creates on a
// fresh database, and they fail when other records would appear beside it.

const DEMO_JOB = "Restart service (development) on Boiler room controller";

/** The page from its top: the viewport, or down to the end of `last`. */
async function capture(page: Page, name: string, last?: Locator): Promise<void> {
  const path = join(test.info().project.outputDir, `${name}.png`);
  if (last === undefined) {
    await page.screenshot({ path });
    return;
  }
  const box = await last.boundingBox();
  const viewport = page.viewportSize();
  if (box === null || viewport === null) {
    throw new Error(`the end of the ${name} screenshot is not on the page`);
  }
  const clip = { height: box.y + box.height + 40, width: viewport.width, x: 0, y: 0 };
  await page.screenshot({ clip, fullPage: true, path });
}

test("the overview, devices and incidents of both organizations", async ({ page }) => {
  await signIn(page, "Morgan Mixed");
  await capture(page, "overview");
  await page.goto("/dashboard/devices");
  // The demo's three devices, and no other.
  await expect(page.getByRole("table").getByRole("row")).toHaveCount(4);
  await capture(page, "devices");
  await page.goto("/dashboard/incidents");
  await expect(page.getByRole("table").getByRole("row")).toHaveCount(3);
  await capture(page, "incidents");
});

test("a remote job waiting for the approval of a second person", async ({ page }) => {
  await signIn(page, "Ana Admin");
  await page.getByRole("link", { exact: true, name: DEMO_JOB }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(DEMO_JOB);
  await capture(page, "remote-job", page.getByRole("region", { name: "Review" }));
});
