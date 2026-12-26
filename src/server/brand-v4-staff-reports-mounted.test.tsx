// Brand 4.0 屋主報表 of the staff in a real browser: 「更正報表」 opens once from an address with #correct, and a refused transfer says so only where it was sent.
import assert from "node:assert/strict";
import test from "node:test";
import type { Plugin } from "esbuild";
import { appReact, launchMountedBrowser } from "./mounted-browser";

/** The server actions and the router, made up: the panels and what they keep are the real ones. */
const stubs: Plugin = { name: "stubs", setup(build) {
  build.onResolve({ filter: /owner-net-ledger-actions$|owner-transfer-actions$|^next\/navigation$/ }, args => ({ path: args.path, namespace: "stub" }));
  build.onLoad({ filter: /.*/, namespace: "stub" }, args => ({ loader: "js", contents: args.path === "next/navigation" ? "const router={refresh(){window.refreshed()}};export const useRouter=()=>router;"
    : args.path.endsWith("owner-net-ledger-actions") ? 'export const recordStatementVersionAction=async()=>({state:"recorded"});export const recordReportDeliveryAction=async()=>({state:"recorded"});'
    : 'export const recordOwnerTransferAction=async()=>({state:"unavailable"});export const reverseOwnerTransferAction=async()=>({state:"unavailable"});' }));
} };
const source = `
  import React, { useEffect, useState } from "react";
  import { createRoot } from "react-dom/client";
  import { StaffReportCorrectV4 } from "./src/components/v4/staff-report-correct";
  import { OwnerTransfersV4 } from "./src/components/v4/owner-transfers";
  const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
  // Like Next's router (client/components/app-router): on a direct load it takes over replaceState in its own effect, after its children's, and a refresh writes the address it knows.
  const native = window.history.replaceState.bind(window.history); let address = window.location.pathname + window.location.search + window.location.hash;
  native({ __NA: true }, "", address);
  function Router({ children }) { useEffect(() => { window.history.replaceState = (_state, _unused, url) => { address = url; native({ __NA: true }, "", url); }; }, []); return children; }
  // Like the page: the unreadable report's part goes away after the correction and the report's own comes in its place.
  function Report() { const [read, setRead] = useState(false); window.refreshed = () => { native({ __NA: true }, "", address); setRead(true); };
    return read ? <section data-testid="readable"><StaffReportCorrectV4 statementId={id(9)} next={3} locale="zh-TW" /></section> : <div data-testid="unread"><StaffReportCorrectV4 statementId={id(9)} next={null} locale="zh-TW" /></div>; }
  const header = n => ({ id: id(n), property_id: id(5), kind: "owner_payout", reverses_transaction_id: null, created_by: id(2), currency: "TWD", minor_unit: 2, effective_date: "2026-12-22", created_at: "2026-12-22 02:00:00+00", description: "", reason: null });
  const view = { options: [{ propertyId: id(5), ownerId: id(4), property: "測試公寓", owner: "測試屋主", currency: "TWD", minorUnit: 2, archiveState: "active", periods: [{ from: "2026-01-01", to: null }] }], records: [50, 51].map(n => ({ amountMinor: "100000", ownerId: id(4), header: header(n) })) };
  const labels = Object.fromEntries([50, 51].map(n => [id(n), { amount: "NT$1,000", createdAt: "2026-12-22 10:00", recorder: "會計測試" }]));
  window.refreshed = () => {};
  window.mount = kind => createRoot(document.getElementById("root")).render(kind === "report" ? <Router><Report /></Router> : <OwnerTransfersV4 view={view} locale="zh-TW" scope="s" labels={labels} expectedScope={{ userId: id(2), orgId: id(1), liveOrgId: id(1), environment: "live" }} />);
`;

test("the panel opens once from the address, and errors stay with what was sent", { timeout: 120_000 }, async t => {
  const { build } = await import("esbuild");
  const bundle = await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser", jsx: "automatic", logLevel: "silent", plugins: [appReact, stubs], define: { "process.env.NODE_ENV": '"test"' } });
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  const open = async (kind: string, path: string) => {
    const page = await browser.newPage({ viewport: { width: 390, height: 760 } });
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: '<!doctype html><html lang="zh-TW"><div id="root"></div></html>' }));
    await page.goto(`http://127.0.0.1${path}`); await page.addScriptTag({ content: bundle.outputFiles[0].text }); await page.evaluate(`window.mount(${JSON.stringify(kind)})`);
    return page;
  };
  await t.test("a correction of an unreadable report doesn't open the next, empty form", async () => {
    const page = await open("report", "/m/statements/one?from=close#correct");
    await page.getByTestId("report-correct-form").waitFor(); await page.waitForTimeout(50);
    assert.equal(page.url(), "http://127.0.0.1/m/statements/one?from=close"); assert.equal(await page.evaluate("window.history.state?.__NA"), true, "Back still reaches the page through the router");
    await page.getByRole("textbox").fill("電費記錯對象"); await page.getByTestId("report-correct-form").locator("[type=submit]").click();
    await page.getByTestId("readable").waitFor(); await page.waitForTimeout(200);
    assert.equal(await page.locator("dialog[open]").count(), 0); assert.equal(page.url(), "http://127.0.0.1/m/statements/one?from=close", "the refresh doesn't bring #correct back");
    await page.getByTestId("report-correct-open").click(); assert.equal(await page.locator("dialog[open]").count(), 1, "by hand it still opens");
  });
  await t.test("a refused reversal says so in its own panel and in no other; its row says that it is still open", async () => {
    const page = await open("transfers", "/m/statements/transfers"), rows = page.getByTestId("owner-transfer-record"), panel = page.locator("dialog[open]");
    await rows.nth(0).getByRole("button").click(); await panel.locator("[type=date]").fill("2026-12-23"); await panel.locator("textarea").fill("金額寫錯"); await panel.locator("[type=submit]").click();
    await panel.getByRole("alert").waitFor(); assert.equal(await page.getByTestId("owner-transfer-form").getByRole("alert").count(), 0);
    await panel.locator(".b4-x").click();
    const [first, second] = [await rows.nth(0).getByRole("button").textContent(), await rows.nth(1).getByRole("button").textContent()]; assert.notEqual(first, second); assert.match(first ?? "", /^重試/);
    await rows.nth(1).getByRole("button").click(); assert.equal(await panel.getByRole("alert").count(), 0);
  });
  await t.test("a browser that can't keep an open request says why the whole form is off", async () => {
    const page = await open("transfers", "/m/statements/transfers"), form = page.getByTestId("owner-transfer-form"), panel = page.locator("dialog[open]");
    await page.evaluate("Storage.prototype.setItem = () => { throw new Error('full'); }");
    await page.getByTestId("owner-transfer-record").nth(0).getByRole("button").click(); await panel.locator("[type=date]").fill("2026-12-23"); await panel.locator("textarea").fill("金額寫錯"); await panel.locator("[type=submit]").click();
    await panel.getByRole("alert").waitFor(); await panel.locator(".b4-x").click();
    assert.equal(await form.getByRole("alert").count(), 1); assert.equal(await form.locator("[type=submit]").isDisabled(), true);
  });
});
