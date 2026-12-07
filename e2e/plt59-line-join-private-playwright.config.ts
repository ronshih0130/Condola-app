import { defineConfig, devices } from "@playwright/test";
import { resolve } from "node:path";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { assertLocalHarness, localTestSecret, TEST_ORIGIN } from "./plt59-local-only.mjs";

assertLocalHarness();
localTestSecret();
if (process.env.PLT59_PRIVATE_E2E !== "1") throw new Error("Use the PLT59 private runner");
const origin = TEST_ORIGIN;
if (process.env.PLT59_BASE_URL && process.env.PLT59_BASE_URL !== origin) throw new Error("PLT59 base URL must be its dedicated loopback dev server");
const root = resolve(__dirname, "..");
if ([".env", ".env.local", ".env.development", ".env.development.local"].some(file => existsSync(resolve(root, file)))) {
  throw new Error("PLT59 requires no ambient Next environment files");
}
if (!process.env.PLT59_TLS_KEY || !existsSync(process.env.PLT59_TLS_KEY) ||
    !process.env.PLT59_TLS_CERT || !existsSync(process.env.PLT59_TLS_CERT)) {
  throw new Error("PLT59 requires ephemeral runner-generated local TLS material");
}
const preload = pathToFileURL(resolve(__dirname, "line-fake-provider.mjs")).href;

export default defineConfig({
  globalSetup: "./plt59-warmup.ts",
  testDir: ".", testMatch: "plt59-line-join-webkit.spec.ts", workers: 1,
  fullyParallel: false, retries: 0, timeout: 180_000, expect: { timeout: 15_000 },
  reporter: "line", outputDir: "../test-results/plt59-line",
  use: {
    baseURL: origin, ignoreHTTPSErrors: true, trace: "off", screenshot: "off", video: "off", serviceWorkers: "block",
    // Fail closed even if WebKit misses a route: only loopback bypasses the
    // deliberately unreachable local proxy. No remote provider connections.
    proxy: { server: "http://127.0.0.1:1", bypass: "127.0.0.1,localhost" },
  },
  projects: [{ name: "webkit-iphone-390", use: { ...devices["iPhone 15"], browserName: "webkit",
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, locale: "zh-TW", headless: true } }],
  webServer: {
    cwd: root, command: "node scripts/third-party-licenses.mjs --check && node scripts/third-party-licenses.mjs --vendor && node e2e/plt59-dev-server.mjs",
    url: origin, ignoreHTTPSErrors: true, reuseExistingServer: false, timeout: 180_000, stdout: "ignore", stderr: "ignore",
    env: { ...process.env, NODE_OPTIONS: `--import=${preload}`, NODE_EXTRA_CA_CERTS: process.env.PLT59_TLS_CERT },
  },
});
