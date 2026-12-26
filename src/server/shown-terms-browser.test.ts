// The real forms in a browser: what a person sees and keeps when the text changed while the page was open. Synthetic
// server actions, no network, no database.
import assert from "node:assert/strict";
import test from "node:test";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "./mounted-browser";

const OLD = `${"a".repeat(64)}.${"b".repeat(64)}`, NEW = `${"a".repeat(64)}.${"c".repeat(64)}`;
type Page = Window & { calls: Record<string, unknown>[]; answer: string; mount: (what: string, locale?: string, loaded?: boolean) => void; read: string[]; ticked: (what: string) => number };

test("after a refusal the tick is empty, what was typed stays, passwords don't, and the next click works at once", { timeout: 120_000 }, async (t) => {
  if (!await mountedBrowserAvailable()) return t.skip("No installed browser");
  const { build } = await import("esbuild");
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import React from "react"; import { createRoot, hydrateRoot } from "react-dom/client"; import { renderToString } from "react-dom/server.browser";
      import { LocaleProvider } from "./src/components/locale"; import { ConsentGateForm } from "./src/components/consent-check";
      import { SignupForm } from "./src/components/signup-form"; import { AccountV3 } from "./src/components/v3/signup/account";
      import { PartnerConsentScreen } from "./src/components/partner-consent-form"; import { FirmV3 } from "./src/components/v3/signup/firm";
      import { FirmSteps } from "./src/components/firm-steps"; import { TeamJoin } from "./src/components/team-join";
      import { InviteAcceptV3 } from "./src/components/v3/invite/invite-accept"; import { act } from "test-actions";
      const old = ${JSON.stringify(OLD)}, doc = [{ doc_type: "privacy", locale: "zh-TW", version: "v3.0@2026-12-01", effective_date: "2026-12-01", sha256: old.slice(65), full_text_url: "/privacy", fallback: false }];
      const again = {
        gate: l => <ConsentGateForm shown={old} action={act} variant="portal" next="/t" titleKey="i_reconsent_title" error="terms" />,
        signup: () => <SignupForm shown={old} error="terms" />, signup3: () => <AccountV3 shown={old} error="terms" />,
        partner: l => <PartnerConsentScreen locale={l} documents={doc} admin name="Stored" action={act} logout={act} error="terms" />,
        firm: () => <FirmSteps partnerCode="" partnerDocuments={doc} error="terms" />, firm3: () => <FirmV3 partnerDocuments={doc} error="terms" />,
        accept: l => <InviteAcceptV3 shown={old} termsChanged locale={l} token="t" action={act} lead="" identity="" company="" email="" collectEmail initialMode="create" error="" />,
        accept4: l => <InviteAcceptV3 shown={old} termsChanged look="v4" joinTitle="Join" locale={l} token="t" action={act} lead="" identity="" company="" email="" collectEmail initialMode="create" error="" />,
      };
      const forms = {
        gate: () => <ConsentGateForm shown={old} action={act} variant="service" next="/m" titleKey="i_reconsent_title" />,
        signup: () => <SignupForm shown={old} />, signup3: () => <AccountV3 shown={old} />,
        partner: l => <PartnerConsentScreen locale={l} documents={doc} admin name="Stored" action={act} logout={act} />,
        firm: () => <FirmSteps partnerCode="" partnerDocuments={doc} />, firm3: () => <FirmV3 partnerDocuments={doc} />, join: () => <TeamJoin shown={old} />,
        accept: l => <InviteAcceptV3 shown={old} locale={l} token="t" action={act} lead="" identity="" company="" email="" collectEmail initialMode="create" error="" />,
        accept4: l => <InviteAcceptV3 shown={old} look="v4" joinTitle="Join" locale={l} token="t" action={act} lead="" identity="" company="" email="" collectEmail initialMode="create" error="" />,
        signin: l => <InviteAcceptV3 shown={old} locale={l} token="t" action={act} lead="" identity="" company="" email="" collectEmail initialMode="signin" error="" />,
      };
      let root; window.calls = []; window.mount = (what, locale = "zh-TW", loaded = false) => { root?.unmount(); window.calls = []; window.answer = "refuse";
        root = createRoot(document.getElementById("root")); root.render(<LocaleProvider locale={locale}>{(loaded ? again : forms)[what](locale)}</LocaleProvider>); };
      // The server's page, in which the browser has brought the ticks back, and then React.
      window.ticked = what => { root?.unmount(); const page = <LocaleProvider locale="zh-TW">{again[what]("zh-TW")}</LocaleProvider>, at = document.getElementById("root");
        at.innerHTML = renderToString(page); const boxes = [...at.querySelectorAll("input[type=checkbox]")]; for (const box of boxes) box.checked = true;
        root = hydrateRoot(at, page); return boxes.length; };
    ` },
    bundle: true, write: false, platform: "browser", jsx: "automatic", define: { "process.env.NODE_ENV": '"test"', "process.env": "{}" },
    alias: { "@": `${process.cwd()}/src` },
    plugins: [appReact, { name: "stubs", setup(b) {
      b.onResolve({ filter: /^test-actions$|\/server\/(?:signup-actions|signup-v3|auth-actions)$|^next\/navigation$|components\/link$|line-invite-entry$/ }, ({ path }) => ({ path, namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, ({ path }) => ({ loader: "tsx", resolveDir: process.cwd(), contents:
        path === "next/navigation" ? `export const useRouter = () => ({}); export const usePathname = () => "/"; export const unstable_isUnrecognizedActionError = e => e?.name === "Unrecognized";`
        : path.endsWith("/link") ? `export default ({ children, ...p }) => <a {...p}>{children}</a>;`
        : path.endsWith("line-invite-entry") ? `const no = async () => ({}); export const agreePhoneInvite = no, createInviteHandoff = () => ({}), mintLineInvite = no, phoneOutsideLine = () => false, preparePhoneInvite = no, runLineInvite = no, startLineInvite = no;`
        : `export async function act(a, b) {
            const data = b instanceof FormData ? b : a, sent = data instanceof FormData ? Object.fromEntries(data) : data;
            window.calls.push(sent); await new Promise(done => setTimeout(done, 20));
            if (window.answer === "unknown") throw Object.assign(Error("gone"), { name: "Unrecognized" });
            const now = ${JSON.stringify(NEW)}, partner = "shownPrivacy" in sent;
            if (partner ? sent.shownPrivacy !== now.slice(65) : (sent.shownTerms ?? sent.shown) !== now) return partner
              ? { change: "privacy", shown: now.slice(65), documents: [{ doc_type: "privacy", locale: "zh-TW", version: "v3.1@2026-12-20", effective_date: "2026-12-20", sha256: now.slice(65), full_text_url: "/privacy", fallback: false }] }
              : { change: "privacy", shown: now };
            return "";
          }
          export const actionStartSignup = act, startSignupV3 = act, actionCreateFirm = act, createFirmV3 = act, actionAcceptTeamJoin = act, actionPreviewCode = async () => ({ state: "empty" }), previewSignupV3 = async () => "empty";
          export const actionResumeTeamJoin = async () => null; export const actionDescribeTeamJoin = async () => ({ ok: true, email: "mei@example.test", firm: "F", inviter: "I", role: "manager" });` }));
    } }],
  });
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 850 } });
  const failures: string[] = [];
  page.on("pageerror", error => failures.push(error.message));
  await page.route("**/*", route => route.request().url().startsWith("http://127.0.0.1/") ? route.fulfill({ contentType: "text/html", body: '<meta charset="utf-8"><div id="root"></div>' }) : route.abort());
  const open = async (path = "/") => { await page.goto(`http://127.0.0.1${path}`); await page.addScriptTag({ content: bundle.outputFiles[0].text }); };
  const mount = (what: string, locale?: string, loaded = false) => page.evaluate(([w, l, again]) => (window as unknown as Page).mount(w as string, l as string | undefined, again as boolean), [what, locale, loaded] as const);
  const calls = () => page.evaluate(() => (window as unknown as Page).calls);
  const field = (name: string) => page.locator(`form [name="${name}"]`);

  const FORMS: { what: string; typed: Record<string, string>; passwords?: boolean; both?: boolean; hidden: string; submit: string; before?: string[] }[] = [
    { what: "gate", typed: {}, hidden: "shownTerms", submit: "[data-testid=consent-submit], form button[type=submit]" },
    { what: "signup", typed: { email: "mei@example.test", partnerCode: "FRIEND" }, passwords: true, hidden: "shownTerms", submit: "form button[type=submit]" },
    { what: "signup3", typed: { email: "mei@example.test", partnerCode: "FRIEND" }, passwords: true, hidden: "shownTerms", submit: "[data-testid=signup-primary]" },
    { what: "accept", typed: { email: "mei@example.test" }, passwords: true, hidden: "shownTerms", submit: "form button[type=submit]" },
    { what: "accept4", typed: { email: "mei@example.test" }, passwords: true, hidden: "shownTerms", submit: "form button[type=submit]" },
    { what: "partner", typed: { consenterName: "Mei Lin" }, both: true, hidden: "shownPrivacy", submit: "[data-testid=partner-consent-submit]" },
    { what: "firm", typed: { name: "North", contactName: "Mei", phone: "0912345678", partnerCode: "FRIEND" }, both: true, hidden: "shownPrivacy", submit: "[data-testid=firm-submit]:not([disabled])", before: ["kind-firm", "kind-next"] },
    { what: "firm3", typed: { name: "North", contactName: "Mei", phone: "0912345678" }, both: true, hidden: "shownPrivacy", submit: "[data-testid=signup-primary]" },
  ];
  for (const form of FORMS) for (const locale of ["zh-TW", "en"]) {
    const label = `${form.what} ${locale}`;
    await open(); await mount(form.what, locale);
    const ticks = form.both ? ["partnerConsent", "partnerAuthority"] : ["consent"];
    for (const step of form.before ?? []) await page.getByTestId(step).click();
    const passwords = form.passwords ? ["password", "confirm"] : [];
    const fill = async (names: string[], value: string) => { for (const name of names) if (await field(name).count()) await field(name).fill(value); };
    for (const [name, value] of Object.entries(form.typed)) await field(name).fill(value);
    await fill(passwords, "Synthetic1234");
    for (const tick of ticks) await field(tick).check();
    await page.locator(form.submit).last().click();
    await page.getByTestId("terms-changed").waitFor({ timeout: 5000 });
    const sentence = (await page.getByTestId("terms-changed").textContent())!.trim();
    assert.equal(sentence, form.both
      ? locale === "en" ? "The Privacy Policy has been updated, so your agreement wasn't saved. Please read it again, then check both boxes." : "《隱私權政策》已更新，因此尚未儲存你的同意。請重新閱讀後再勾選兩個方框。"
      : locale === "en" ? "The Privacy Policy has been updated, so your agreement wasn't saved. Please read it again, then check the box." : "《隱私權政策》已更新，因此尚未儲存你的同意。請重新閱讀後再勾選。", label);
    await page.waitForTimeout(50);
    for (const [name, value] of Object.entries(form.typed)) assert.equal(await field(name).inputValue(), value, `${label} ${name}`);
    for (const name of passwords) if (await field(name).count()) assert.equal(await field(name).inputValue(), "", `${label} ${name}`);
    for (const tick of ticks) assert.equal(await field(tick).isChecked(), false, `${label} ${tick}`);
    assert.ok(await page.locator('form a[href="/privacy"]').count() > 0, `${label}: the link to the text`);
    const now = form.both ? NEW.slice(65) : NEW;
    assert.equal(await field(form.hidden).inputValue(), now, label);
    if (form.both) assert.match(await page.locator("#root").innerText(), /v3\.1/, `${label}: the version and date of the new text`);
    // The second click, with the new text.
    await fill(passwords, "Synthetic1234");
    for (const tick of ticks) await field(tick).check();
    assert.equal(await page.getByTestId("terms-changed").count(), 0, `${label}: the sentence goes when the box is ticked`);
    await page.locator(form.submit).last().click();
    await page.waitForFunction(() => (window as unknown as Page).calls.length === 2, undefined, { timeout: 5000 });
    const sent = await calls();
    assert.notEqual(sent[0][form.hidden], now); assert.equal(sent[1][form.hidden], now, label);
    for (const [name, value] of Object.entries(form.typed)) assert.equal(sent[1][name], value, `${label} sends ${name}`);
  }

  // The page was loaded again after a tick that wasn't saved: the boxes are empty, the button sends nothing, and the
  // sentence is put into an alert that is already there, which is what a screen reader reads out.
  for (const form of FORMS) for (const locale of ["zh-TW", "en"]) {
    const label = `${form.what} ${locale}, loaded again`;
    await open();
    await page.evaluate(() => {
      const read: string[] = (window as unknown as Page).read = [];
      new MutationObserver(all => { for (const one of all) if ((one.target as Element).closest("[role=alert]")) for (const node of one.addedNodes) read.push(node.textContent!); })
        .observe(document, { childList: true, subtree: true });
    });
    await mount(form.what, locale, true);
    for (const step of form.before ?? []) await page.getByTestId(step).click();
    await page.waitForFunction(() => (window as unknown as Page).read.length > 0, undefined, { timeout: 5000 });
    const sentence = form.both
      ? locale === "en" ? "Your agreement wasn't saved. Please read the Privacy Policy, then check both boxes." : "尚未儲存你的同意。請閱讀《隱私權政策》後，再勾選兩項確認。"
      : locale === "en" ? "Your agreement wasn't saved. Please read the Terms of Service and the Privacy Policy, then check the box." : "尚未儲存你的同意。請閱讀《服務條款》與《隱私權政策》後再勾選。";
    assert.deepEqual([await page.evaluate(() => (window as unknown as Page).read), (await page.getByTestId("terms-changed").textContent())!.trim()], [[sentence], sentence], label);
    for (const tick of form.both ? ["partnerConsent", "partnerAuthority"] : ["consent"]) assert.equal(await field(tick).isChecked(), false, `${label} ${tick}`);
    for (const [name, value] of Object.entries(form.typed)) await field(name).fill(value);
    for (const name of form.passwords ? ["password", "confirm"] : []) if (await field(name).count()) await field(name).fill("Synthetic1234");
    await page.locator(form.submit.replace(":not([disabled])", "")).last().click({ force: true });
    await page.evaluate(() => document.querySelector("form")!.requestSubmit());
    await page.waitForTimeout(50);
    assert.deepEqual(await calls(), [], `${label}: the button alone accepts nothing`);
  }

  for (const { what } of FORMS.filter(form => !form.before)) {
    await open();
    assert.ok(await page.evaluate(w => (window as unknown as Page).ticked(w), what) > 0);
    await page.waitForFunction(() => [...document.querySelectorAll<HTMLInputElement>("input[type=checkbox]")].every(box => !box.checked), undefined, { timeout: 5000 });
  }

  // The team form sends an object, and React doesn't reset it: the name stays by itself.
  await open("/join#t=token"); await mount("join");
  await field("name").fill("Mei"); await field("password").fill("Synthetic1234"); await field("confirm").fill("Synthetic1234"); await field("consent").check();
  await page.getByTestId("accept-submit").click(); await page.getByTestId("terms-changed").waitFor();
  assert.deepEqual([await field("name").inputValue(), await field("consent").isChecked()], ["Mei", false]);
  await field("consent").check(); await page.getByTestId("accept-submit").click();
  await page.waitForFunction(() => (window as unknown as Page).calls.length === 2);
  assert.deepEqual((await calls()).map(call => call.shown), [OLD, NEW]);

  // After a release the server doesn't know the form any more: the page loads anew, and what was typed is back once.
  await open("/signup"); await mount("signup"); await page.evaluate(() => { (window as unknown as Page).answer = "unknown"; });
  await field("email").fill("mei@example.test"); await field("password").fill("Synthetic1234"); if (await field("confirm").count()) await field("confirm").fill("Synthetic1234");
  await field("consent").check();
  const loaded = page.waitForEvent("load");
  await page.locator("form button[type=submit]").last().click(); await loaded;
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify({ ...sessionStorage })), /Synthetic1234|password|consent/);
  await page.addScriptTag({ content: bundle.outputFiles[0].text }); await mount("signup");
  await page.waitForFunction(() => document.querySelector<HTMLInputElement>('form [name="email"]')?.value === "mei@example.test");
  assert.deepEqual([await field("password").inputValue(), await field("consent").isChecked(), await page.evaluate(() => sessionStorage.length)], ["", false, 0]);
  assert.equal(await page.getByTestId("terms-changed").textContent(), "尚未儲存你的同意。請閱讀《服務條款》與《隱私權政策》後再勾選。");
  await open("/signup"); await mount("signup"); assert.equal(await field("email").inputValue(), "");
  // What an earlier attempt left behind isn't used after a minute.
  for (const [age, email] of [[61_000, ""], [1_000, "mei@example.test"]] as const) {
    await open("/signup");
    await page.evaluate(ms => sessionStorage.setItem("condola:shown-terms", JSON.stringify({ page: "/signup", values: [["email", "mei@example.test"]], ticked: true, at: Date.now() - ms })), age);
    await mount("signup"); await page.waitForTimeout(50);
    assert.deepEqual([await field("email").inputValue(), await page.getByTestId("terms-changed").count(), await page.evaluate(() => sessionStorage.length)], [email, email ? 1 : 0, 0]);
  }

  // The company form of two steps: what was typed waits until its fields are there.
  const details = async () => { for (const step of ["kind-firm", "kind-next"]) await page.getByTestId(step).click(); };
  const company = { name: "North", contactName: "Mei", phone: "0912345678", partnerCode: "FRIEND" };
  await open("/signup/firm"); await mount("firm"); await page.evaluate(() => { (window as unknown as Page).answer = "unknown"; });
  await details();
  for (const [name, value] of Object.entries(company)) await field(name).fill(value);
  for (const tick of ["partnerConsent", "partnerAuthority"]) await field(tick).check();
  const again = page.waitForEvent("load");
  await page.locator("[data-testid=firm-submit]:not([disabled])").click(); await again;
  await page.addScriptTag({ content: bundle.outputFiles[0].text }); await mount("firm"); await page.waitForTimeout(50);
  await details();
  await page.waitForFunction(() => document.querySelector<HTMLInputElement>('form [name="name"]')?.value === "North");
  for (const [name, value] of Object.entries(company)) assert.equal(await field(name).inputValue(), value, `company ${name}`);
  for (const tick of ["partnerConsent", "partnerAuthority"]) assert.equal(await field(tick).isChecked(), false);

  // Signing in on an invitation stays signing in, with the Email and without a word about the texts.
  await open("/accept/t"); await mount("signin"); await page.evaluate(() => { (window as unknown as Page).answer = "unknown"; });
  await field("email").fill("mei@example.test"); await field("password").fill("Synthetic1234");
  const signin = page.waitForEvent("load");
  await page.locator("form button[type=submit]").click(); await signin;
  assert.equal(new URL(page.url()).search, "?mode=signin");
  await page.addScriptTag({ content: bundle.outputFiles[0].text }); await mount("signin");
  await page.waitForFunction(() => document.querySelector<HTMLInputElement>('form [name="email"]')?.value === "mei@example.test");
  assert.deepEqual([await field("password").inputValue(), await page.getByTestId("terms-changed").count()], ["", 0]);
  assert.deepEqual(failures, []);
});
