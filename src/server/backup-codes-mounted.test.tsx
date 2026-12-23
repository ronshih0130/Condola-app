import assert from "node:assert/strict";
import test from "node:test";
import { launchMountedBrowser, mountedBrowserAvailable } from "./mounted-browser";

type Harness = { cleared: number; draw: (codes: string[]) => void };

// B-034: the codes are shown once. Clearing their cookie makes Next draw the page again, now without codes.
test("backup codes stay on screen after their cookie is cleared, and new codes replace old ones", async t => {
  if (!await mountedBrowserAvailable()) { t.skip("no Chromium or Google Chrome on this machine"); return; }
  const { build } = await import("esbuild");
  const bundle = await build({
    stdin: { contents: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { BackupCodes } from "./src/components/backup-codes";
      const root = createRoot(document.getElementById("root"));
      window.cleared = 0;
      window.draw = codes => root.render(<BackupCodes codes={codes} note="note" />);
      // What a server action that changes a cookie does: the page comes back without the codes.
      window.clear = async () => { window.cleared += 1; window.draw([]); };
    `, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, platform: "browser", jsx: "automatic", tsconfig: "tsconfig.json", define: { "process.env.NODE_ENV": '"test"' },
    plugins: [{ name: "actions-stub", setup(b) {
      b.onResolve({ filter: /server\/auth-actions$/ }, () => ({ path: "actions", namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ loader: "js", contents: "export const actionClearBackup = () => window.clear();" }));
    } }],
  });
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true });
  await page.setContent('<!doctype html><html><body><div id="root"></div></body></html>');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const draw = async (codes: string[], cleared: number) => {
    await page.evaluate(next => (window as unknown as Harness).draw(next), codes);
    await page.waitForFunction(n => (window as unknown as Harness).cleared === n, cleared);
    await page.waitForTimeout(100);
    return page.locator("code").allInnerTexts();
  };

  assert.deepEqual(await draw([], 1), [], "nothing to show without codes");
  assert.deepEqual(await draw(["1111-2222", "3333-4444"], 2), ["1111-2222", "3333-4444"], "still there after the cookie is gone");
  assert.deepEqual(await draw(["5555-6666"], 3), ["5555-6666"], "a new set replaces the old one");
});
