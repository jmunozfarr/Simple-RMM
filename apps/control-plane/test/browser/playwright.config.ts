import { defineConfig, devices } from "@playwright/test";

// Browser tests of the operator console (ADR-008), run by
// `./scripts/dev browser-test` in the pinned Playwright image against the
// running development control plane. One browser at a time, one worker, so the
// container stays within its process limit.

const origin = process.env.REMOTEOPS_BROWSER_TEST_ORIGIN;
if (origin === undefined || !/^https:\/\/localhost:[1-9][0-9]{0,4}$/.test(origin)) {
  throw new Error("REMOTEOPS_BROWSER_TEST_ORIGIN must be https://localhost:<port>");
}

export default defineConfig({
  forbidOnly: true,
  fullyParallel: false,
  globalSetup: "./forward-origin.ts",
  // A folder inside the writable mount: Playwright empties it before each run.
  outputDir: "../../browser-test-results/output",
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
  reporter: [["list"]],
  retries: 0,
  testDir: ".",
  testMatch: "*.spec.ts",
  timeout: 60_000,
  use: {
    baseURL: origin,
    // The development certificate is issued by the project's own CA. The
    // traffic stays encrypted on the internal browser network; only the
    // browsers' trust in that CA is skipped.
    ignoreHTTPSErrors: true,
    screenshot: "only-on-failure",
    trace: "off",
    video: "off",
  },
  workers: 1,
});
