import test from "node:test";
import { existsSync } from "node:fs";
import { webkit } from "playwright";
import { assertRowLinks } from "./row-links-browser-fixture";

test("WebKit: row overlays stay inside their own row", { timeout: 120_000 }, async () => {
  if (!existsSync(webkit.executablePath())) {
    throw new Error("WebKit not installed: npx playwright install webkit");
  }
  const browser = await webkit.launch({ headless: true, timeout: 60_000 });
  try {
    await assertRowLinks(browser);
  } finally {
    await browser.close();
  }
});
