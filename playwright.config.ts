import { defineConfig, devices } from "@playwright/test";

// The demo runs on its own ports, so a `npm run dev` on 5173/8787 keeps working while the tests run.
const WEB = Number(process.env.E2E_WEB_PORT ?? 5179);
const API = Number(process.env.E2E_API_PORT ?? 8797);
const baseURL = `http://localhost:${WEB}`;

// A phone at 375 px with touch, in Safari's engine and in Chrome's.
const phone = { viewport: { width: 375, height: 667 }, hasTouch: true, isMobile: true };

export default defineConfig({
  testDir: "e2e",
  // Every test drives the one simulated chat ("demo"), so they run one at a time.
  workers: 1,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  // A test that only passes on its retry fails the run: flakiness shows up instead of hiding.
  retries: process.env.CI ? 1 : 0,
  failOnFlakyTests: !!process.env.CI,
  timeout: 60_000,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : [["list"]],
  use: {
    baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    { name: "webkit-iphone", use: { ...devices["iPhone 13"], ...phone } },
    { name: "chromium-mobile", use: { ...devices["Pixel 7"], ...phone } },
  ],
  webServer: [
    {
      // The scripted agent (no API key) on a database that starts empty every run. No .env is read.
      command: "npx tsx -C ui-calling-source server/index.ts",
      cwd: "apps/demo",
      url: `http://localhost:${API}/api/chat`,
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        AGENT: "scripted",
        UI_CALLING_DB: ":memory:",
        DEMO_API_PORT: String(API),
        PUBLIC_URL: baseURL,
        DEMO_WHATSAPP_CHECK: "0",
        // Nothing in these tests waits for a screen to be abandoned.
        ABANDON_AFTER_MS: "600000",
      },
    },
    {
      command: "npx vite",
      cwd: "apps/demo",
      url: baseURL,
      reuseExistingServer: false,
      timeout: 60_000,
      env: { DEMO_WEB_PORT: String(WEB), DEMO_API_PORT: String(API) },
    },
  ],
});
