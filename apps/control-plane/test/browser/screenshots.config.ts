import { defineConfig, devices } from "@playwright/test";

import browserTests from "./playwright.config.js";

// The README's screenshots of the operator console, taken by
// `./scripts/dev screenshots` in the browser test image, with the browser
// tests' settings and origin forwarding, against the demo that
// `./scripts/dev demo` starts.

export default defineConfig({
  ...browserTests,
  // Playwright empties this folder before each run. The script then copies
  // the images into docs/images/.
  outputDir: "../../browser-test-results/screenshots",
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        deviceScaleFactor: 2,
        viewport: { height: 800, width: 1280 },
      },
    },
  ],
  testMatch: "readme-screenshots.ts",
  use: { ...browserTests.use, screenshot: "off" },
});
