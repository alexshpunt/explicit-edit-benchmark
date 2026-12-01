import { defineConfig } from "@playwright/test";

if (process.env.EXPLORER_VISUAL_CONTAINER !== "1") {
  throw new Error(
    "Run visual tests through scripts/browser-in-container.mts to use the baseline image.",
  );
}

const port = 8782;
const baseURL = `http://127.0.0.1:${port}`;
const viewports = {
  desktop: { width: 1440, height: 1000 },
  mobile: { width: 390, height: 844 },
};
const themes = ["light", "dark"] as const;

export default defineConfig({
  testDir: "test/visual",
  outputDir: ".tmp/visual-results",
  snapshotPathTemplate: "{testDir}/baselines/{projectName}/{arg}{ext}",
  updateSnapshots: "none",
  reporter: "list",
  workers: 1,
  expect: {
    toHaveScreenshot: {
      animations: "disabled",
      caret: "hide",
      scale: "css",
      // Ignore minor color rounding on composited edges, not changed pixels above it.
      threshold: 0.1,
      maxDiffPixels: 0,
    },
  },
  use: {
    baseURL,
    browserName: "chromium",
    launchOptions: {
      // Use software rendering without CPU-specific Skia paths or subpixel text.
      args: [
        "--disable-gpu",
        "--disable-skia-runtime-opts",
        "--disable-font-subpixel-positioning",
        "--disable-lcd-text",
      ],
    },
    deviceScaleFactor: 1,
    locale: "en-US",
    timezoneId: "UTC",
    reducedMotion: "reduce",
    serviceWorkers: "block",
    trace: "retain-on-failure",
  },
  projects: Object.entries(viewports).flatMap(([size, viewport]) =>
    themes.map((colorScheme) => ({
      name: `${size}-${colorScheme}`,
      use: { viewport, colorScheme },
    })),
  ),
  webServer: {
    command: `node scripts/serve-preview.mts ${port}`,
    url: baseURL,
    reuseExistingServer: false,
  },
});
