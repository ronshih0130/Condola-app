import { defineConfig, devices } from "@playwright/test";
import { resolve } from "node:path";

// Claude starts the disposable local app with brand_v3 and room_invite_v1 on.
// No database connection material belongs to this config. Refuse non-loopback origins.
const baseURL = process.env.MGT173_LOCAL_ORIGIN ?? "http://127.0.0.1:43163";
const origin = new URL(baseURL);
if (!["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname) ||
    !["http:", "https:"].includes(origin.protocol) ||
    origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) {
  throw new Error("MGT-173 visual tests require a local disposable app origin");
}

export default defineConfig({
  testDir: ".", testMatch: "mgt173-property.visual.ts", workers: 1, fullyParallel: false, timeout: 120_000,
  outputDir: resolve(__dirname, "results/mgt173"), reporter: "line",
  use: { baseURL, trace: "off", video: "off", screenshot: "off" },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
});
