import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { Plugin } from "esbuild";

// Use the React that Next ships with the app. npm's React 19.1 can lose a second submit on a slow page
// with "Cannot read properties of null (reading 'queue')".
export const appReact: Plugin = {
  name: "app-react",
  setup(build) {
    const require = createRequire(import.meta.url);
    build.onResolve({ filter: /^(react(\/jsx(-dev)?-runtime)?|react-dom(\/(client|server\.browser))?)$/ }, ({ path }) => ({
      path: require.resolve(`next/dist/compiled/${path}`),
    }));
  },
};

/**
 * LPQ-77: the one browser launcher for the mounted (Playwright) unit tests.
 *
 * - Browser choice is unchanged: Playwright's own Chromium when installed, else the installed Google Chrome. Tests keep
 *   their own explicit skip when neither exists.
 * - The installed Chrome is started through scripts/mounted-chrome.sh, which turns off Chrome's macOS per-launch
 *   code-sign clone of its whole app bundle (MacAppCodeSignClone) while keeping Playwright's own --disable-features
 *   list. That clone, re-validated by the system on every launch, is what made launches take tens of seconds or abort
 *   ("library load denied by system policy") when several test runs or files launched at once.
 * - A launch is bounded: it fails with a clear message instead of riding Playwright's 3-minute default past the
 *   tests' own 30–120 s timeouts (which surfaced only as an opaque "test timed out").
 * Nothing is retried: a browser that does not start fails the test.
 */
export const SYSTEM_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
export const SYSTEM_CHROME_WRAPPER = fileURLToPath(new URL("../../scripts/mounted-chrome.sh", import.meta.url));
export const MOUNTED_LAUNCH_TIMEOUT_MS = 60_000;

/** Whether a mounted test can run here at all (the tests' existing skip rule, in one place). */
export async function mountedBrowserAvailable(): Promise<boolean> {
  const { chromium } = await import("playwright");
  return existsSync(chromium.executablePath()) || existsSync(SYSTEM_CHROME);
}

export async function launchMountedBrowser() {
  const { chromium } = await import("playwright");
  const executablePath = existsSync(chromium.executablePath()) ? undefined : SYSTEM_CHROME_WRAPPER;
  try {
    return await chromium.launch({ headless: true, timeout: MOUNTED_LAUNCH_TIMEOUT_MS, ...(executablePath ? { executablePath } : {}) });
  } catch (error) {
    throw new Error(`LPQ-77: the mounted-test browser (${executablePath ? "installed Google Chrome" : "Playwright Chromium"}) did not start within `
      + `${MOUNTED_LAUNCH_TIMEOUT_MS / 1000} s or exited at launch; the machine may be overloaded. ${(error as Error).message.split("\n")[0]}`, { cause: error });
  }
}
