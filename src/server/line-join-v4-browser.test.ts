// The Brand 4.0 card after LINE in a browser: the real panel, sheets and page script, under the page's own security rules. The answers are written here.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { inviteJoinPanel } from "./line/invite-join-panel";
import { launchMountedBrowser, mountedBrowserAvailable } from "./mounted-browser";

const origin = "https://app.condola.app", slot = "a".repeat(24), phone = "line-" + slot, inside = "f".repeat(43);
test("the page's script works on the 4.0 card as on the older one, and what it hides is gone", { timeout: 120_000 }, async t => {
  if (!await mountedBrowserAvailable()) return t.skip("No installed browser");
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const page = await (await browser.newContext({ viewport: { width: 375, height: 760 }, userAgent: "iPhone Mobile Safari" })).newPage(), failures: string[] = [], joins: Record<string, unknown>[] = [];
  page.setDefaultTimeout(6000); page.on("pageerror", error => failures.push(error.message));
  let config: object = {}, answer: object = {}, status = 409;
  await page.route("**/*", async route => {
    const url = new URL(route.request().url()), file = "public" + url.pathname;
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/page") return route.fulfill({ contentType: "text/html; charset=utf-8",
      headers: { "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'" },
      body: `<!doctype html><html lang="zh-TW" data-brand="v2"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/brand/v2/theme.css"><link rel="stylesheet" href="/line-bootstrap.css"></head><body><main class="auth-wrap">${inviteJoinPanel(config, "zh-TW")}<script type="application/json" id="line-bootstrap">${JSON.stringify(config)}</script><script src="/line-bootstrap.js" defer></script></main></body></html>` });
    if (url.pathname === "/api/line/invites/accept") { joins.push(route.request().postDataJSON()); return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(answer) }); }
    if (url.pathname === "/api/line/links") return route.fulfill({ contentType: "application/json", body: "{}" });
    if (existsSync(file) && /\.(css|js)$/.test(file)) return route.fulfill({ contentType: file.endsWith("css") ? "text/css" : "text/javascript", body: readFileSync(file) });
    return route.fulfill({ contentType: "text/html", body: url.pathname === "/t" ? "<main>Home</main>" : "" });
  });
  const seen = (id: string) => page.locator(id).isVisible(), lead = page.locator(".b4-line-lead"), title = page.locator(".b4-line-title");
  const start = async (more: object) => {
    config = { flow: phone, persona: "tenant", purpose: "invite", csrf: "proof", company: "Example", joinIdentity: "2A", shownTerms: "a.b", verified: true, lineJoin: true, brandV4: true, ...more };
    joins.length = 0; await page.goto(origin + "/page");
  };
  const join = async () => { await page.check('[name="consent"]'); await page.check('[name="portalConsent"]'); await page.click("#line-submit"); };
  const wide = async () => (await title.boundingBox())!.width > 1;

  for (const flow of [phone, inside]) {
    // Another account's LINE: the sentence and the way by Email, which the script writes itself inside LINE.
    await start({ flow, joinWithoutCredentials: true });
    assert.deepEqual([await lead.isVisible(), await wide(), await seen("#line-status"), await seen("#line-consent-missing")], [true, false, false, false]);
    await page.click("#line-submit");
    assert.deepEqual([await seen("#line-consent-missing"), joins.length], [true, 0]);
    status = 409; answer = flow === phone ? { error: "identity_conflict", linked: true } : { error: "join_by_email", way: phone };
    await join(); await page.locator("#line-status").waitFor();
    assert.deepEqual([await seen("#line-confirm"), await lead.isVisible(), await wide(), joins.length], [false, false, true, 1], "one heading stays");
    const way = page.locator("#line-email-way");
    assert.equal(await way.getAttribute("href"), `/accept/${phone}?mode=create`);
    assert.deepEqual(await way.evaluate(node => { const css = getComputedStyle(node), box = node.getBoundingClientRect(); return [css.backgroundColor, css.color, css.borderRadius, box.width, box.height >= 44]; }),
      ["rgb(31, 79, 209)", "rgb(255, 255, 255)", "6px", 335, true]);
  }
  await start({ joinWithoutCredentials: true }); status = 200; answer = { next: "/t" };
  await join(); await page.getByText("Home").waitFor();
  assert.deepEqual(joins, [{ flow: phone, consentTextKey: "line.binding.v1", portalConsent: "true", shownTerms: "a.b", csrf: "proof" }]);

  const code = (state: string) => ({ emailCode: { state, maskedEmail: "l•••n@example.test", requiresTotp: false, resendBlocked: false, resendAt: 0 } });
  await start(code("send"));
  await page.click("#plt59-not-mine");
  assert.deepEqual([await seen("#plt59-send"), await seen("#plt59-correct-email")], [false, true]);
  // A sent code replaces the whole card and works at once.
  await start(code("send")); answer = { panel: inviteJoinPanel({ ...config, ...code("code") } as Parameters<typeof inviteJoinPanel>[0], "zh-TW"), ...code("code") };
  await page.click("#plt59-send"); await page.locator('[name="emailCode"]').waitFor();
  assert.equal(await seen("#plt59-code-error"), false);
  status = 400; answer = { error: "code_wrong" };
  await page.fill('[name="emailCode"]', "123456"); await join(); await page.locator("#plt59-code-error").waitFor();
  assert.equal(await page.inputValue('[name="emailCode"]'), "123456");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
  assert.deepEqual(failures, []);
});
