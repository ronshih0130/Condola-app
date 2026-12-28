import { defineConfig, devices } from "@playwright/test";

// B-005 S1 S1-R04 (Ron PR-074 a): mounted buttons and full-page parity on a seeded local app.
// Local only: two dev servers (base and head) on loopback against the same disposable database; the installed
// Chrome channel (no new dependency); every LINE hand-off request is intercepted in the browser.
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.B005S1_HEAD_URL ?? "") || !/^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.B005S1_BASE_URL ?? "")) {
  throw new Error("B005S1_BASE_URL and B005S1_HEAD_URL must be loopback dev servers");
}
export default defineConfig({
  testDir: ".", testMatch: "b005-s1-accept-old-new.by-hand.ts", fullyParallel: false, workers: 1, timeout: 120_000,
  expect: { timeout: 30_000 }, reporter: "line",
  use: { ...devices["Desktop Chrome"], trace: "off", screenshot: "off", video: "off", channel: "chrome", viewport: { width: 390, height: 900 } },
  projects: [{ name: "chrome-390" }],
});
