// Joining through LINE in a browser: the real panel, the real page script and the real card. The answers come from the server's
// own comparison; no network, no database.
import "./legal-texts-test-loader";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import en from "../i18n/en.json";
import zh from "../i18n/zh-TW.json";
import { inviteJoinPanel } from "./line/invite-join-panel";
import { lineTermsRefusal } from "./line/line-terms";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "./mounted-browser";
import { shownTerms } from "./shown-terms";

const origin = "https://app.condola.app", flow = "f".repeat(43), slot = "a".repeat(24), json = "application/json";
async function open(t: TestContext) {
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 390, height: 850 }, userAgent: "iPhone Mobile Safari" }), page = await context.newPage(), failures: string[] = [];
  page.setDefaultTimeout(6000);
  page.on("pageerror", error => failures.push(error.message));
  return { page, failures };
}
type Copy = typeof zh;

test("the panel inside LINE: after a refusal only the tick is empty, the code stays, and the next click names the current text", { timeout: 120_000 }, async t => {
  if (!await mountedBrowserAvailable()) return t.skip("No installed browser");
  const { page, failures } = await open(t), now = await shownTerms(), other = `${now.split(".")[0]}.${"0".repeat(64)}`;
  const joins: Record<string, string>[] = [];
  let shown = other, locale: "zh-TW" | "en" = "zh-TW", extra: object = {}, code = false, strip = false, wrong = false, loads = 0;
  await page.route("**/*", async route => {
    const url = new URL(route.request().url()), path = url.pathname, body = () => JSON.parse(route.request().postData()!) as Record<string, string>;
    if (url.origin !== origin) return route.abort();
    if (path === "/liff") {
      loads++;
      return route.fulfill({ contentType: "text/html; charset=utf-8", headers: { "set-cookie": `csrf_${slot}=proof; path=/` },
        body: `<div id="line-panel"></div><script type="application/json" id="line-bootstrap">${JSON.stringify({ unified: true, csrf: "proof", joinCsrfPrefix: "csrf_" })}</script><script src="/line-bootstrap.js" defer></script>` });
    }
    if (path === "/line-bootstrap.js") return route.fulfill({ contentType: "text/javascript", body: readFileSync("public/line-bootstrap.js", "utf8") });
    // LINE's own script for pages inside LINE: signed in, and it leaves the address alone.
    if (path === "/line-liff-sdk.js") return route.fulfill({ contentType: "text/javascript", body: `export default { init: async () => {}, isLoggedIn: () => true, getIDToken: () => "token", isInClient: () => true };` });
    if (path === "/api/line/entry") {
      const phone = body().query.startsWith("?join=");
      const config = { persona: "tenant" as const, purpose: "invite", orgId: "org", lineJoin: true as const, verified: true, company: "Example", csrf: "proof",
        flow: phone ? "line-" + slot : flow, shownTerms: shown, ...(code ? { emailCode: { state: "code" as const, maskedEmail: "m•••i@example.test", requiresTotp: false, resendBlocked: false, resendAt: 0 } } : { joinWithoutCredentials: true }), ...extra };
      let panel = inviteJoinPanel(config, locale)!;
      if (strip) panel = panel.replace(/<input type="hidden" name="shownTerms"[^>]*>/, "").replace(/<p id="line-terms-changed"[^>]*><\/p>/, "");
      return route.fulfill({ contentType: json, body: JSON.stringify({ kind: "portal", config, panel }) });
    }
    if (path === "/api/line/invites/accept") {
      const sent = body(); joins.push(sent);
      if (wrong) return route.fulfill({ status: 400, contentType: json, body: '{"error":"code_wrong"}' });
      const terms = await lineTermsRefusal(sent.ticked ? other : sent.shownTerms);
      return route.fulfill(terms ? { status: 409, contentType: json, body: JSON.stringify({ error: "terms_changed", terms }) } : { contentType: json, body: '{"next":"/t"}' });
    }
    if (path === "/api/line/links") return route.fulfill({ contentType: json, body: "{}" });
    return route.fulfill({ contentType: "text/html", body: path === "/t" ? "<main>Home</main>" : "" });
  });
  const box = page.locator('[name="portalConsent"]'), line = page.locator('[name="consent"]'), sentence = page.locator("#line-terms-changed"), missing = page.locator("#line-consent-missing"), submit = page.locator("#line-submit");
  const start = async (address: string) => { joins.length = 0; loads = 0; await page.goto(origin + address); await submit.waitFor(); };
  const inside = `/liff?portal=tenant&flow=${flow}`, phone = `/liff?join=${slot}`;

  for (const address of [inside, phone]) for (const withCode of [false, true]) for (const lang of ["zh-TW", "en"] as const) {
    const label = `${address.slice(0, 11)} ${withCode ? "code" : "panel"} ${lang}`, copy: Copy = lang === "en" ? en : zh;
    code = withCode; locale = lang; shown = other; extra = {}; strip = false;
    await start(address);
    assert.equal(await sentence.isVisible(), false, label);
    if (code) await page.fill('[name="emailCode"]', "123456");
    await line.check(); await box.check(); await submit.click();
    await sentence.waitFor();
    assert.equal(await sentence.textContent(), copy.i_terms_changed_privacy, label);
    assert.deepEqual([await box.isChecked(), await line.isChecked()], [false, true], label);
    if (code) assert.equal(await page.inputValue('[name="emailCode"]'), "123456", label);
    assert.equal(await page.locator("#line-status").isVisible(), false, `${label}: one sentence only`);
    assert.equal(await page.locator('a[href="/privacy"]').count(), 1);
    // The button alone sends nothing. Without a code it can be pressed, and then only the newest sentence shows.
    if (!code) {
      await submit.click();
      assert.deepEqual([await missing.isVisible(), await sentence.isVisible()], [true, false], label);
    } else assert.equal(await submit.isEnabled(), false, label);
    assert.equal(joins.length, 1, label);
    await box.check();
    assert.equal(await sentence.isVisible(), false, label);
    await submit.click(); await page.getByText("Home").waitFor();
    assert.deepEqual(joins.map(sent => [sent.portalConsent, sent.shownTerms, sent.emailCode]), [other, now].map(value => ["true", value, code ? "123456" : undefined]), label);
    assert.equal(loads, 1, `${label}: the page was never left`);
  }
  // A wrong code first, then the text changes: only the newest sentence.
  code = true; shown = other;
  for (const address of [inside, phone]) {
    wrong = true;
    await start(address);
    await page.fill('[name="emailCode"]', "123456"); await line.check(); await box.check(); await submit.click();
    await page.locator("#plt59-code-error").waitFor();
    assert.equal(await sentence.isVisible(), false);
    wrong = false; await submit.click(); await sentence.waitFor();
    assert.equal(await page.locator("#plt59-code-error").isVisible(), false);
  }
  // The page didn't get a checksum: the sentence doesn't claim that a text changed.
  code = false; locale = "zh-TW"; shown = "";
  await start(inside); await line.check(); await box.check(); await submit.click(); await sentence.waitFor();
  assert.equal(await sentence.textContent(), zh.i_terms_changed_unknown);
  // Ticked on the phone's card before LINE, and the text changed meanwhile: known when the page opens, or only when it joins.
  for (const when of [{ termsChange: "privacy" }, { joinTicked: true }]) {
    shown = now; extra = when;
    await start(phone); await sentence.waitFor();
    assert.equal(await sentence.textContent(), zh.i_terms_changed_privacy);
    assert.deepEqual([await box.isChecked(), await page.locator("#line-confirm").isVisible(), await page.locator("#line-finishing").isVisible()], [false, true, false]);
    assert.equal(joins.length, "joinTicked" in when ? 1 : 0);
    await submit.click();
    assert.deepEqual([await missing.isVisible(), await sentence.isVisible()], [true, false]);
    await line.check(); await box.check(); await submit.click(); await page.getByText("Home").waitFor();
    assert.equal(joins.at(-1)!.shownTerms, now);
  }
  // A panel from before this field: the page loads once more by itself, at the same address, and joins nobody.
  extra = {}; strip = true; shown = now;
  for (const address of [inside, phone]) for (const withCode of [false, true]) {
    code = withCode; strip = true;
    await start(address);
    if (code) await page.fill('[name="emailCode"]', "123456");
    await line.check(); await box.check(); strip = false;
    const loaded = page.waitForEvent("load"); await submit.click(); await loaded; await submit.waitFor();
    assert.equal(new URL(page.url()).pathname + new URL(page.url()).search, address);
    await page.waitForTimeout(100);
    assert.deepEqual([loads, joins.length, await box.isChecked()], [2, 1, false]);
    assert.equal(await page.locator('[name="shownTerms"]').inputValue(), now);
  }
  assert.deepEqual(failures, []);
});

test("the card on the phone's invitation page: another text leads nowhere, only its tick is empty, and the next one leads to LINE", { timeout: 120_000 }, async t => {
  if (!await mountedBrowserAvailable()) return t.skip("No installed browser");
  const { page, failures } = await open(t), now = await shownTerms(), { build } = await import("esbuild");
  const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
    import { createRoot } from "react-dom/client"; import { LocaleProvider } from "./src/components/locale"; import { InviteAcceptV3 } from "./src/components/v3/invite/invite-accept";
    window.mount = (shown, locale, look) => createRoot(document.querySelector("main")).render(<LocaleProvider locale={locale}><InviteAcceptV3 shown={shown} locale={locale} look={look} token="${"t".repeat(43)}"
      lead="Example" identity="" email="" collectEmail initialMode={null} error="" action={async () => {}} line={{ orgId: "org", persona: "tenant", handoff: true }} lineAgain lineReturn="line-${slot}" joinHere /></LocaleProvider>);` },
    bundle: true, write: false, jsx: "automatic", platform: "browser", plugins: [appReact], define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" } });
  const told: Record<string, string>[] = [];
  let offline = false;
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname !== "/api/line/flows") return route.fulfill({ contentType: "text/html; charset=utf-8", body: "<main></main>" });
    const sent = JSON.parse(route.request().postData()!) as Record<string, string>;
    if (sent.handoff === "authorize") return route.fulfill({ status: 201, contentType: json, body: JSON.stringify({ expiresIn: 900, url: "https://access.line.me/oauth2/v2.1/authorize?" + new URLSearchParams({
      response_type: "code", client_id: "1", redirect_uri: origin + "/api/line/login/callback", state: "p75_" + "s".repeat(43), scope: "openid", nonce: "n".repeat(43), code_challenge: "c".repeat(43), code_challenge_method: "S256" }) }) });
    if (offline) return route.abort();
    told.push(sent);
    const terms = sent.agreed === "true" ? await lineTermsRefusal(sent.shownTerms) : null;
    return route.fulfill(terms ? { status: 409, contentType: json, body: JSON.stringify({ error: "terms_changed", terms }) } : { contentType: json, body: "{}" });
  });
  const line = page.getByTestId("invite-v3-line-consent"), box = page.getByTestId("invite-v3-consent"), sentence = page.getByTestId("terms-changed"), way = page.getByTestId("invite-v3-line");
  const refuse = async (served: string, locale: string, look?: string) => {
    told.length = 0;
    await page.goto(origin + "/accept/line-" + slot + "?line=again"); await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.evaluate(([a, b, c]) => (window as unknown as { mount: (...x: unknown[]) => void }).mount(a, b, c), [served, locale, look]);
    await page.locator('[data-testid="invite-v3-line"]:not([aria-busy])').waitFor();
    await line.check(); await box.check(); await sentence.waitFor();
  };
  for (const look of [undefined, "v4"]) for (const locale of ["zh-TW", "en"]) for (const [served, key] of [[`${"0".repeat(64)}.${now.split(".")[1]}`, "i_terms_changed_terms"], ["", "i_terms_changed_unknown"]] as const) {
    const label = `${look ?? "v3"} ${locale} ${key}`;
    await refuse(served, locale, look);
    assert.equal((await sentence.textContent())!.trim(), (locale === "en" ? en : zh)[key], label);
    assert.deepEqual([await box.isChecked(), await line.isChecked(), await way.getAttribute("href")], [false, true, null], label);
    assert.equal(await page.getByTestId("invite-v3-line-failed").count(), 0, label);
    // Pressed with the box still empty: only the newest sentence.
    await way.click();
    assert.deepEqual([await page.getByTestId("invite-v3-consent-missing").count(), await sentence.count()], [1, 0], label);
    await box.check();
    assert.equal(await page.getByTestId("invite-v3-consent-missing").count(), 0, label);
    await page.locator('[data-testid="invite-v3-line"][href^="https://access.line.me/"]').waitFor();
    assert.equal(await sentence.count(), 0, label);
    assert.deepEqual(told.map(sent => [sent.agreed, sent.shownTerms]), [["true", served], ["true", now]], label);
    // Taking the tick back later is no refusal.
    await box.uncheck();
    assert.deepEqual([await way.getAttribute("href"), await sentence.count()], [null, 0], label);
  }
  // Refused, then no connection: the older sentence doesn't come back beside the newest.
  for (const look of [undefined, "v4"]) {
    await refuse("", "zh-TW", look);
    offline = true; await box.check(); await page.getByTestId("invite-v3-line-failed").waitFor();
    assert.deepEqual([await sentence.count(), await box.isChecked(), await line.isChecked()], [0, false, false]);
    offline = false; await line.check(); await box.check();
    await page.locator('[data-testid="invite-v3-line"][href^="https://access.line.me/"]').waitFor();
    assert.equal(await page.getByTestId("invite-v3-line-failed").count(), 0);
  }
  assert.deepEqual(failures, []);
});

test("guard: LINE's box for the two texts comes with their checksums, and every join that stores an acceptance compares them first", () => {
  const files = (readdirSync("src/server/line") as string[]).filter(file => /\.ts$/.test(file) && !/\.test\.ts$/.test(file)).map(file => join("src/server/line", file));
  const boxes = files.filter(file => readFileSync(file, "utf8").includes('type="checkbox" name="portalConsent"'));
  assert.deepEqual(boxes, ["src/server/line/invite-join-panel.ts"]);
  const panel = readFileSync(boxes[0], "utf8");
  assert.equal(panel.match(/name="portalConsent"/g)!.length, 1);
  assert.ok(panel.split("portalConsentCheckbox(locale").length - 1 === panel.split("portalConsentCheckbox(locale, config.shownTerms)").length, "every use passes them on");
  const link = readFileSync("src/server/line/login-link.ts", "utf8"), accept = link.slice(link.indexOf("export async function acceptLineLink"), link.indexOf("export async function lineLinkedToAnother"));
  const gate = accept.indexOf('if (purpose === "invite" && (ticks || input.portalConsent === "true")) await requireShownTerms(ticks ? ticks.shown : input.shownTerms);');
  assert.ok(gate > 0 && gate < accept.indexOf("acceptInviteEmailCode(") && gate < accept.indexOf("admitFlow("), "before an attempt, a code or LINE's answer is used");
  // Both ways that store it start in that one function.
  // Spec-Change: VEN-33-AC2. A vendor agrees on a page of their own, /v/connect. It sends the checksums too, compared before anything else happens.
  assert.deepEqual(files.filter(file => /writeConsentSql\(|appendConsentOn\(/.test(readFileSync(file, "utf8"))), ["src/server/line/login-link.ts", "src/server/line/vendor-connect-routes.ts"]);
  const connect = readFileSync("src/server/line/vendor-connect-routes.ts", "utf8"), post = connect.slice(connect.indexOf("export const makeVendorConnectPOST")), compared = post.indexOf(" await requireShownTerms(b.shownTerms);");
  assert.ok(connect.includes("shownTerms: await shownTerms()") && compared > 0 && compared < post.indexOf("lineTransaction") && connect.indexOf("agreeOn(c, request, f") > connect.indexOf("requireShownTerms(b"), "before the visit to LINE is used");
  assert.deepEqual(files.filter(file => /\bacceptInviteEmailCode\(/.test(readFileSync(file, "utf8"))).sort(), ["src/server/line/invite-email-code.ts", "src/server/line/login-link.ts"]);
  assert.deepEqual(files.filter(file => /\bfinishInviteLinkOn\(/.test(readFileSync(file, "utf8"))).sort(), ["src/server/line/invite-email-code.ts", "src/server/line/login-link.ts"]);
});
