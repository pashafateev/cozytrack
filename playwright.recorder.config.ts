import { defineConfig, devices } from "@playwright/test";

// Recorder-only browser checks: they drive src/lib/recorder.ts in real browser
// engines against a synthetic audio stream. No app server, database, LiveKit
// or object storage is needed, so this runs without the smoke-test stack.
export default defineConfig({
  testDir: "./tests/recorder-browser",
  timeout: 60_000,
  outputDir: "output/playwright/recorder-results",
  reporter: [["list"]],
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        launchOptions: {
          args: ["--autoplay-policy=no-user-gesture-required"],
        },
      },
    },
    {
      name: "webkit",
      use: { ...devices["Desktop Safari"] },
    },
  ],
});
