import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page } from "@playwright/test";

// Shared steps of the browser journeys (ADR-008).

const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

interface FocusedElement {
  readonly description: string;
  readonly indicated: boolean;
}

/** The focused element, and whether it shows a focus indicator. */
async function focusedElement(page: Page): Promise<FocusedElement> {
  return page.evaluate(() => {
    const element = document.activeElement;
    if (element === null || element === document.body) {
      return { description: "body", indicated: false };
    }
    const style = getComputedStyle(element);
    const outline = style.outlineStyle !== "none" && Number.parseFloat(style.outlineWidth) >= 2;
    const ring = style.boxShadow !== "none";
    const text = (element.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
    return {
      description: `${element.tagName.toLowerCase()} "${text}"`,
      indicated: outline || ring,
    };
  });
}

/**
 * Presses Tab until the target has the focus, checking on the way that every
 * focused element shows a focus indicator.
 */
export async function tabTo(page: Page, target: Locator, limit = 60): Promise<void> {
  for (let presses = 0; presses < limit; presses += 1) {
    await page.keyboard.press("Tab");
    const focused = await focusedElement(page);
    expect(focused.indicated, `focus indicator on ${focused.description}`).toBe(true);
    if (await target.evaluate((element) => element === document.activeElement)) {
      return;
    }
  }
  throw new Error(`Tab did not reach the target in ${String(limit)} presses`);
}

export function jobPath(jobId: string): string {
  return `/dashboard/remote-jobs/${jobId}`;
}

/** Signs in at the development sign-in with the keyboard only. */
export async function signInWithKeyboard(page: Page, user: string): Promise<void> {
  await page.goto("/dev/login");
  await tabTo(page, page.getByRole("button", { name: `Sign in as ${user}` }));
  await page.keyboard.press("Enter");
  // Signing in leads to the console's home page.
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(page.getByRole("banner")).toContainText(user);
}

/** Signs in when the journey is not about signing in. */
export async function signIn(page: Page, user: string): Promise<void> {
  await page.goto("/dev/login");
  await page.getByRole("button", { name: `Sign in as ${user}` }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
}

export async function expectNoAccessibilityViolations(page: Page, name: string): Promise<void> {
  const results = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  const violations = results.violations.map(
    (violation) =>
      `${violation.id} (${violation.impact ?? "unknown"}): ${violation.nodes
        .map((node) => node.target.join(" "))
        .join(", ")}`,
  );
  expect(violations, `WCAG 2.2 A/AA violations on ${name}`).toEqual([]);
}

const widths = [
  { height: 800, name: "desktop", width: 1280 },
  { height: 844, name: "phone", width: 390 },
] as const;

// What a window of 1280 by 800 pixels holds at each zoom level.
const zooms = [
  { height: 400, name: "200 % zoom", width: 640 },
  { height: 200, name: "400 % zoom", width: 320 },
] as const;

/**
 * Checks the page as it is, in both themes and at desktop and phone widths, and
 * that it needs no sideways scrolling at 200 % and 400 % zoom. Then puts the
 * page back as it was.
 */
export async function expectAccessibleEverywhere(page: Page, name: string): Promise<void> {
  const original = page.viewportSize();
  try {
    for (const width of widths) {
      await page.setViewportSize({ height: width.height, width: width.width });
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        await expectNoAccessibilityViolations(page, `${name}, ${width.name}, ${colorScheme}`);
      }
    }
    for (const zoom of zooms) {
      await page.setViewportSize({ height: zoom.height, width: zoom.width });
      const sideways = await page.evaluate(() => {
        const { clientWidth, scrollWidth } = document.documentElement;
        return scrollWidth - clientWidth;
      });
      expect(sideways, `pixels of sideways scroll on ${name}, ${zoom.name}`).toBe(0);
    }
  } finally {
    await page.emulateMedia({ colorScheme: null });
    if (original !== null) {
      await page.setViewportSize(original);
    }
  }
}
