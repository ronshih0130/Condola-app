import assert from "node:assert/strict";
import test from "node:test";
import { signerCopy3 } from "../../i18n/lanes/brand-v3-signer";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "../mounted-browser";

// TEN-60-AC3 and OWN-39-AC3 mounted: the real /t/lease body, the real page of the owner and the real signer card, on a phone. Only
// the reads, the actions and the parts around the card are stubs. As on /t and /o in the app, the answer of every action brings the page back: `window.refresh` resolves the
// server components again and hands React the new page before the action returns.
const entry = `
  import React from "react"; import { createRoot } from "react-dom/client";
  import { TenantLeaseV3Route } from "./src/components/v3/tenant/lease-route";
  import OwnerEsignPage from "./src/app/o/leases/[id]/esign/page";
  window.React = React; window.signed = false; window.person = "first"; window.answer = { ok: true, leaseId: "lease", completion: "done" };
  const root = createRoot(document.getElementById("root")), session = () => ({ kind: "tenant", userId: window.person, name: window.person, locale: "zh-TW", calendar: "gregorian", orgId: "org" });
  const isServer = type => typeof type === "function" && type.constructor.name === "AsyncFunction";
  async function resolve(node) {
    if (Array.isArray(node)) return Promise.all(node.map(resolve));
    if (!React.isValidElement(node)) return node;
    if (isServer(node.type)) return resolve(await node.type(node.props));
    const props = {}; for (const [name, value] of Object.entries(node.props)) props[name] = await resolve(value);
    return React.cloneElement(node, props);
  }
  window.refresh = async () => { const owner = location.pathname.startsWith("/o/");
    const page = await resolve(owner ? await OwnerEsignPage({ params: Promise.resolve({ id: "lease" }) }) : TenantLeaseV3Route({ session: session(), leaseId: "lease" }));
    root.render(<><nav onClick={event => { event.preventDefault(); void window.refresh(); }}><a href={location.pathname}>menu</a></nav>{page}</>); };
  void window.refresh();`;
const stubs: [RegExp, string][] = [
  [/server\/esign\/signer-ui$/, `const view = { caseId: "case", versionId: "version", leaseId: "lease", company: "安居物業", timezone: "Asia/Taipei", place: "信義路 2 樓", maskedEmail: null,
      versionStatus: "sent", digest: "digest", status: "pending_signature", identityMethods: ["email"], signBy: null, halted: null, expired: false, pages: 1, secondsUntilResend: 0, resendsLeftToday: 5,
      documentCheckPending: false, challenge: null, identityFailed: false, identityAvailable: { email: true, line: false }, tenantName: null };
    export const signerLeaseUI3 = async () => window.signed ? null : view, signerCompletedUI3 = async () => null, signerVoidedUI3 = async () => null, signerTasksUI3 = async () => [];
    export const ownerLeaseFilesUI3 = async () => ({ leaseId: "lease", v3: true, completed: window.answer.completion === "complete", waiting: window.answer.completion !== "complete", tenantName: null,
      startDate: "2027-01-01", endDate: "2027-12-31", signedDate: "2026-12-24", caseId: "case", versionId: "version", pages: 1 });`],
  [/server\/brand-v4$/, `export const pageBrandV4 = async () => false;`], [/v4\/signer-pages$/, `export const SignerRouteV4 = null, SignerVoidedV4 = null, OwnerLeaseV4 = null, OwnerPaperOnlyV4 = null, SignerPaperFilesV4 = null;`], [/v4\/tenant-lease$/, `export const LeaseWaysV4 = null, TenantLeaseErrorV4 = null, TenantLeaseV4Page = null, TenantNoLeaseV4 = null, TenantPaperV4 = null;`], // 4.0 has its own test
  [/^@\/server\/consent-gate$/, `export const requireCurrentConsent = async () => {};`],
  [/^@\/server\/session$/, `export const getSession = async () => ({ kind: "owner", userId: window.person, name: window.person, locale: "zh-TW", calendar: "gregorian", orgId: "org" });`],
  [/^@\/server\/esign\/access$/, `export class EsignDenied extends Error {} export class EsignUnavailable extends Error {} export const esignEnabled = () => true, esignAvailableFor = async () => true;`],
  [/^@\/server\/esign\/flow$/, `export const esignFlow = { list: async () => { throw new Error("unexpected"); } };`],
  [/^@\/components\/esign-section$/, `export const EsignSection = () => null;`],
  [/server\/esign\/actions(-v3)?$/, `export const actionEsignEmail3 = async () => { throw new Error("unexpected"); }, actionEsignStep3 = actionEsignEmail3, actionEsignStep = actionEsignEmail3;
    export const actionEsignSign3 = async () => { if (window.answer.ok || window.elsewhere) window.signed = true; await window.refresh(); await new Promise(done => setTimeout(done, 50)); return window.answer; };`],
  [/server\/b090-tenant-lease-repair$/, `export const tenantLeaseView = async () => ({ state: "ready", signedPdfs: [], terms: null, money: { lease: { status: "active", start_date: "2027-01-01", place: "信義路 2 樓", firm: "安居物業", first_period_basis: null } } });`],
  [/^\.\/lease$/, `export const TenantLeaseV3 = ({ after }) => <main><h1>LEASE</h1>{after}</main>, TenantLeaseError = () => <p>ERROR</p>, TenantLeaseLoading = () => <p>LOADING</p>;`],
  [/handover-entry$/, `export const TenantClosedLeaseHandoverEntry = () => null, TenantHandoverLeaseEntry = () => null;`],
  [/topup\/entry$/, `export const TenantSettlementEntry = () => null;`],
  [/intent-entry$/, `export const tenantIntentEntry = async () => null;`],
  [/server\/paper-contract-v3$/, `export const paperContractAvailableFor = async () => false, paperContractView3 = async () => null;`],
  [/server\/brand-(switches|v3)$/, `export const readBrandSwitches = async () => ({ paper: false }), brandV3EnabledForOrg = async () => true;`],
  [/server\/paper-lease-history-time$/, `export const signedPdfUploadedAt = () => null;`],
  [/server\/sandbox-data$/, `export const displaySampleName = name => name;`],
  [/server\/errors$/, `export const logServerError = (code, error) => { throw error; };`],
  [/first-period-summary$/, `export const FirstPeriodSummary = () => null;`],
  [/pdf-download-button$/, `export const PdfDownloadButton = () => null;`],
  [/^next\/navigation$/, `export const notFound = () => { throw new Error("404"); }; const router = { refresh() { void window.refresh(); }, push() {}, replace() {} }; export const useRouter = () => router, usePathname = () => "/t/lease";`],
  [/^(\.\/link|next\/link)$/, `export default function Link({ href, prefetch, children, ...rest }) { return <a href={href} {...rest}>{children}</a>; }`],
];

test("TEN-60-AC3 and OWN-39-AC3 on a phone: after the last step the tenant and the owner read that they have signed, and go on themselves", { timeout: 120_000 }, async t => {
  if (!await mountedBrowserAvailable()) return t.skip("no browser");
  const { build } = await import("esbuild");
  const js = (await build({ stdin: { contents: entry, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, format: "iife", platform: "browser", target: "es2022", jsx: "automatic", tsconfig: "tsconfig.json",
    define: { "process.env.NODE_ENV": '"production"' }, logLevel: "silent", plugins: [appReact, { name: "stubs", setup(b) {
      stubs.forEach(([filter, contents], index) => {
        b.onResolve({ filter }, () => ({ path: String(index), namespace: "stub" }));
        b.onLoad({ filter: new RegExp(`^${index}$`), namespace: "stub" }, () => ({ contents, loader: "jsx", resolveDir: process.cwd() }));
      });
    } }] })).outputFiles[0].text;
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  const open = async (set = "", at = "/t/lease") => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.route("**/*", route => { const path = new URL(route.request().url()).pathname;
      return path === at ? route.fulfill({ contentType: "text/html", body: `<!doctype html><meta charset="utf-8"><div id="root"></div><script src="/a.js"></script>` })
        : path === "/a.js" ? route.fulfill({ contentType: "text/javascript; charset=utf-8", body: js }) : route.abort(); });
    await page.goto(`http://127.0.0.1${at}`);
    const sign = page.getByRole("button", { name: signerCopy3.sign });
    await sign.waitFor(); if (set) await page.evaluate(set);
    const box = (await page.locator("canvas").boundingBox())!;
    await page.mouse.move(box.x + 20, box.y + 20); await page.mouse.down();
    await page.mouse.move(box.x + 120, box.y + 60, { steps: 5 }); await page.mouse.move(box.x + 200, box.y + 30, { steps: 5 }); await page.mouse.up();
    await sign.click();
    return { page, headings: () => page.getByRole("heading", { level: 1 }).allTextContents() };
  };
  await t.test("others still have to sign", async () => {
    const { page, headings } = await open();
    await page.getByRole("heading", { level: 1, name: signerCopy3.done }).waitFor({ timeout: 5000 });
    await page.getByText(signerCopy3.waiting).waitFor();
    assert.equal(await page.getByRole("link", { name: signerCopy3.home }).getAttribute("href"), "/t");
    // Another answer of the server doesn't take the sentence away; the tenant's own step does.
    await page.evaluate("window.refresh()"); assert.deepEqual(await headings(), [signerCopy3.done]);
    await page.getByRole("link", { name: "menu" }).click();
    await page.getByRole("heading", { name: "LEASE" }).waitFor({ timeout: 5000 }); assert.deepEqual(await headings(), ["LEASE"]);
    await page.close();
  });
  await t.test("the tenant signs last", async () => {
    const { page } = await open("window.answer.completion = 'complete'");
    await page.getByRole("heading", { level: 1, name: signerCopy3.allDone }).waitFor({ timeout: 5000 });
    assert.equal(await page.getByRole("link", { name: signerCopy3.download }).getAttribute("href"), "/api/esign/case/version?final=1");
    await page.close();
  });
  const OWNER = "/o/leases/lease/esign";
  await t.test("OWN-39-AC3: the owner has signed, others still have to", async () => {
    const { page, headings } = await open("", OWNER);
    await page.getByRole("heading", { level: 1, name: signerCopy3.done }).waitFor({ timeout: 5000 });
    assert.equal(await page.getByRole("link", { name: signerCopy3.home }).getAttribute("href"), "/o");
    // The sentence about 「我的租約」 is the tenant's; the owner has no such page.
    assert.equal(await page.getByText(signerCopy3.waiting).count(), 0);
    await page.evaluate("window.refresh()"); assert.deepEqual(await headings(), [signerCopy3.done]);
    await page.getByRole("link", { name: "menu" }).click();
    await page.getByRole("heading", { level: 2, name: signerCopy3.waitingHeading }).waitFor({ timeout: 5000 }); assert.deepEqual(await headings(), ["租約與合約"]);
    await page.close();
  });
  await t.test("OWN-39-AC3: the owner signs last", async () => {
    const { page, headings } = await open("window.answer.completion = 'complete'", OWNER);
    await page.getByRole("heading", { level: 1, name: signerCopy3.allDone }).waitFor({ timeout: 5000 });
    assert.equal(await page.getByRole("link", { name: signerCopy3.download }).getAttribute("href"), "/api/esign/case/version?final=1");
    await page.getByRole("link", { name: "menu" }).click();
    await page.getByRole("heading", { level: 2, name: "已簽署的租約" }).waitFor({ timeout: 5000 }); assert.deepEqual(await headings(), ["租約與合約"]);
    await page.close();
  });
  await t.test("somebody else signed in on the same lease never reads that they have signed", async () => {
    for (const [at, heading] of [["/t/lease", "LEASE"], [OWNER, "租約與合約"]]) {
      const { page, headings } = await open("", at);
      await page.getByRole("heading", { level: 1, name: signerCopy3.done }).waitFor({ timeout: 5000 });
      await page.evaluate("window.person = 'second'; window.refresh()");
      await page.getByRole("heading", { level: 1, name: heading }).waitFor({ timeout: 5000 }); assert.deepEqual(await headings(), [heading], at);
      await page.close();
    }
  });
  await t.test("a refused signature claims nothing: the page shows what the server knows", async () => {
    const other = await open("window.elsewhere = true; window.answer = { ok: false, error: 'errors.staleLease' }");
    await other.page.getByRole("heading", { name: "LEASE" }).waitFor({ timeout: 5000 }); assert.deepEqual(await other.headings(), ["LEASE"]);
    await other.page.close();
    const again = await open("window.answer = { ok: false, error: 'errors.generic' }");
    await again.page.getByRole("alert").filter({ hasText: signerCopy3.saveFailed }).waitFor({ timeout: 5000 });
    assert.deepEqual(await again.headings(), [signerCopy3.signature]);
    await again.page.close();
  });
});
