import test from "node:test";
import { launchMountedBrowser } from "./mounted-browser";
import { assertRowLinks } from "./row-links-browser-fixture";

test("Chromium: row overlays stay inside their own row", { timeout: 120_000 }, async () => {
  const browser = await launchMountedBrowser();
  try {
    await assertRowLinks(browser);
  } finally {
    await browser.close();
  }
});
