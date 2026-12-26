// MGT-240 in a real browser: what is sent, when, and what the page says afterwards. The server is made up here; synthetic names only.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { Plugin } from "esbuild";
import { importDepositCopy } from "@/i18n/lanes/import-deposit-list";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "./mounted-browser";

const c = importDepositCopy("zh-TW");
const stubs: Plugin = { name: "stubs", setup(build) {
  build.onResolve({ filter: /^@\/components\/link$|^next\/navigation$/ }, args => ({ path: args.path, namespace: "stub" }));
  build.onLoad({ filter: /.*/, namespace: "stub" }, args => ({ loader: "jsx", resolveDir: process.cwd(), contents: args.path === "next/navigation"
    ? "export const useRouter = () => window.router;" : 'import React from "react"; export default props => <a {...props} />;' }));
} };
const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { ImportDepositsV4 } from "./src/components/v4/import-deposits";
  import { ImportDepositLink, ImportDepositOffer } from "./src/components/import-deposit-link";
  const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
  const all = Array.from({ length: 8 }, (_, i) => ({ leaseId: id(i + 1), propertyId: id(100), place: "Home " + (i + 1), tenant: "Tenant " + (i + 1),
    start: "2028-02-0" + (i + 1), amountMinor: "1000000", paidMinor: "0", currency: "TWD", keeper: "company", block: null }));
  const later = { ...all[0], leaseId: id(9), place: "Home 9", tenant: "Tenant 9", start: "2028-04-01" };
  window.requests = []; window.records = []; window.answers = []; window.refreshed = 0;
  // As the real one: a repeated request number answers as the first time, and a full deposit takes no second record.
  const record = row => { const same = window.records.find(r => r.requestId === row.requestId); if (same) return "saved";
    if (window.records.some(r => r.leaseId === row.leaseId)) return "alreadyRecorded"; window.records.push(row); return "saved"; };
  window.asked = 0;
  window.fetch = async (url, init) => { if (!init.body) { window.asked++; return new Response("true", { status: 200 }); } const group = JSON.parse(init.body), answer = window.answers.shift() || "ok"; window.requests.push(group);
    if (answer === "request lost") throw new TypeError("Failed to fetch");
    const results = group.map(row => ({ leaseId: row.leaseId, status: answer[row.leaseId] || record(row) }));
    if (answer === "reply lost") throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify({ results }), { status: 200 }); };
  const root = createRoot(document.getElementById("root"));
  // As in the app, the list behind the page is only replaced when the server's answer is there.
  const Page = ({ ready, children }) => { if (ready) React.use(ready); return children; };
  window.hold = () => { window.gate = new Promise(done => { window.release = () => { window.gate = null; done(); }; }); };
  const draw = () => root.render(<Page ready={window.gate}><ImportDepositsV4 rows={[...all, later].filter(row => !window.records.some(r => r.leaseId === row.leaseId)).map(row => ({ ...row }))}
    today="2028-03-01" orgId={id(200)} locale="zh-TW" calendar="gregorian" billPreview /></Page>);
  window.router = { refresh: () => { window.refreshed++; draw(); } };
  draw();
  const link = document.body.appendChild(document.createElement("div")), linkRoot = createRoot(link);
  window.offer = on => linkRoot.render(<ImportDepositOffer key={String(on)} on={on}><p>{String(on)}</p><ImportDepositLink className="link" /></ImportDepositOffer>);
`;
type Sent = { leaseId: string; requestId: string; receivedOn: string; fromStart: boolean };
type W = { requests: Sent[][]; records: Sent[]; answers: unknown[]; refreshed: number; asked: number; offer: (on: boolean) => void; router: { refresh: () => void }; hold: () => void; release: () => void };

test("MGT-240 groups go out one after the other, and a lost answer never makes a second record", { timeout: 120_000 }, async t => {
  if (!await mountedBrowserAvailable()) { t.skip("No local Chromium or Chrome"); return; }
  const { build } = await import("esbuild");
  const bundle = await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser",
    jsx: "automatic", logLevel: "silent", tsconfig: "tsconfig.json", plugins: [appReact, stubs], define: { "process.env.NODE_ENV": '"test"' } });
  const browser = await launchMountedBrowser(); t.after(() => browser.close());

  const open = async (answers: unknown[] = [], blocked = false) => {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: '<!doctype html><html lang="zh-TW"><style>.b4-import-deposits-phone{display:none}</style><div id="root"></div></html>' }));
    await page.goto("http://127.0.0.1/m/leases/deposits");
    if (blocked) await page.evaluate(() => { Storage.prototype.setItem = () => { throw new DOMException("blocked", "QuotaExceededError"); }; });
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.evaluate(value => { (window as unknown as W).answers = value; }, answers);
    await page.locator("form").waitFor();
    const state = () => page.evaluate(() => { const w = window as unknown as W; return { requests: w.requests, records: w.records, refreshed: w.refreshed }; });
    const box = (n: number) => page.locator("tbody").getByRole("checkbox", { name: new RegExp(`^Home ${n}，`) });
    const record = async (n: number, received = c.confirmStartDates, listReady = true) => {
      await page.getByRole("button", { name: c.save(n), exact: true }).click();
      assert.equal(await page.getByRole("dialog").getByText(received, { exact: true }).count(), 1, "the confirmation says the date");
      await page.getByRole("dialog").getByRole("button", { name: c.confirm, exact: true }).click();
      await page.locator('.b4-import-deposits-result:focus').waitFor();
      if (listReady) await page.waitForFunction(() => !document.querySelector("fieldset:disabled"));
    };
    return { page, state, box, record, result: page.locator(".b4-import-deposits-result") };
  };

  // Nothing is chosen for the person, and only 「記錄」 in the confirmation sends.
  const plain = await open();
  assert.equal(await plain.page.locator("input:checked").count(), 0);
  await plain.page.getByRole("button", { name: c.save(0), exact: true }).click();
  assert.equal(await plain.page.getByRole("alert").innerText(), c.chooseLease);
  await plain.box(1).check();
  await plain.page.getByRole("button", { name: c.save(1), exact: true }).click();
  assert.equal(await plain.page.getByRole("alert").innerText(), c.chooseDate);
  await plain.page.getByRole("radio", { name: c.startDates }).check();
  assert.equal(await plain.box(9).isDisabled(), true, "a lease that starts later can't be ticked with its start date");
  await plain.page.getByRole("checkbox", { name: c.selectAll(8) }).check();
  await plain.page.getByRole("button", { name: c.save(8), exact: true }).click();
  await plain.page.getByRole("dialog").getByRole("button", { name: c.cancel, exact: true }).click();
  assert.deepEqual((await plain.state()).requests, []);
  await plain.record(8);
  let now = await plain.state();
  assert.deepEqual(now.requests.map(group => group.length), [5, 3]);
  assert.ok(now.records.every(row => row.fromStart && row.receivedOn === `2028-02-0${Number(row.leaseId.slice(-1))}`));
  assert.equal(now.refreshed, 1);
  assert.match(await plain.result.innerText(), new RegExp(c.result(8)));
  assert.equal(await plain.page.getByRole("link", { name: "前往帳單預覽" }).count(), 1);
  assert.equal(await plain.page.evaluate(() => sessionStorage.length), 0, "no request number is kept after definite answers");
  // A record voided elsewhere: the server lists the lease again, and so does this page.
  await plain.page.evaluate(() => { const w = window as unknown as W; w.records = w.records.filter(row => !row.leaseId.endsWith("3")); w.router.refresh(); });
  await plain.box(3).check();
  await plain.page.getByRole("radio", { name: c.oneDate }).check();
  await plain.page.getByLabel(c.commonDate).fill("2028-02-20");
  await plain.record(1, c.confirmDate("2028/2/20"));
  now = await plain.state();
  assert.deepEqual([now.records.length, now.records[7].receivedOn, now.records[7].fromStart], [8, "2028-02-20", false]);

  // The link on an import's last page asks only while the switch is on.
  await plain.page.evaluate(() => (window as unknown as W).offer(false));
  await plain.page.getByText("false", { exact: true }).waitFor();
  assert.deepEqual([await plain.page.evaluate(() => (window as unknown as W).asked), await plain.page.locator("a.link").count()], [0, 0]);
  await plain.page.evaluate(() => (window as unknown as W).offer(true));
  await plain.page.locator("a.link").waitFor();

  // The first group's answer is lost, whether or not it was saved. The rest is recorded without a reload.
  for (const lost of ["reply lost", "request lost"]) {
    const page = await open([lost]);
    await page.page.getByRole("radio", { name: c.startDates }).check();
    await page.page.getByRole("checkbox", { name: c.selectAll(8) }).check();
    await page.record(8);
    assert.equal((await page.state()).requests.length, 1, "nothing follows an unclear answer by itself");
    const first = await page.result.innerText();
    assert.ok(first.startsWith(c.lost(5)) && first.includes(c.notRecorded(3)));
    assert.doesNotMatch(first, /已記錄 \d+ 份/, "nobody knows how many were recorded");
    assert.equal(await page.page.locator("tbody").getByText(c.unknown).count(), 5);
    assert.equal(await page.page.locator("tbody").getByText(c.reasons.unsent).count(), 3);
    for (const n of [6, 7, 8]) await page.box(n).check();
    await page.record(3);
    const said = await page.result.innerText();
    assert.ok(said.startsWith(c.lost(5)), "the first group is still unconfirmed, and that comes first");
    assert.ok(said.includes(c.result(3)), "only this round is counted");
    now = await page.state();
    assert.equal(now.records.length, lost === "reply lost" ? 8 : 3);
    if (lost === "request lost") {
      for (const n of [1, 2, 3, 4, 5]) await page.box(n).check();
      await page.record(5);
      now = await page.state();
      assert.deepEqual(now.requests[2], now.requests[0], "the same request numbers go out again");
      assert.doesNotMatch(await page.result.innerText(), /無法確認/);
    } else {
      for (const n of [1, 2, 3, 4, 5]) assert.ok(said.includes(`Home ${n}，`), "an unconfirmed lease that left the list is named");
    }
    assert.deepEqual(now.records.map(row => row.leaseId).sort(), Array.from({ length: 8 }, (_, i) => `00000000-0000-4000-8000-00000000000${i + 1}`), "each exactly once");
  }

  // The new list takes a while: the result is there at once, and until then nothing can be ticked, sent or opened from an old row.
  const slow = await open();
  await slow.page.evaluate(() => (window as unknown as W).hold());
  await slow.page.getByRole("radio", { name: c.startDates }).check();
  await slow.box(1).check();
  await slow.record(1, c.confirmStartDates, false);
  assert.ok((await slow.result.innerText()).includes(c.result(1)));
  assert.equal(await slow.box(1).count(), 0);
  assert.equal(await slow.box(2).isDisabled(), true);
  assert.equal(await slow.page.getByRole("button", { name: c.save(0), exact: true }).isDisabled(), true);
  assert.equal(await slow.page.getByRole("link", { name: "前往帳單預覽" }).count(), 0);
  await slow.page.evaluate(() => (window as unknown as W).release());
  await slow.page.getByRole("link", { name: "前往帳單預覽" }).waitFor();
  assert.equal(await slow.box(1).count(), 0);
  await slow.box(2).check();
  await slow.record(1);
  assert.equal((await slow.state()).records.length, 2);

  // Changed meanwhile: that row stays, without its tick.
  for (const why of ["changed", "startChanged"] as const) {
  const changed = await open([{ "00000000-0000-4000-8000-000000000002": why }]);
  await changed.page.getByRole("radio", { name: c.startDates }).check();
  for (const n of [1, 2]) await changed.box(n).check();
  await changed.record(2);
  assert.ok((await changed.result.innerText()).includes(c.resultPartial(1, 1)));
  assert.equal(await changed.box(1).count(), 0);
  assert.equal(await changed.box(2).isChecked(), false);
  assert.equal(await changed.box(2).isEnabled(), true, "the refreshed row can be ticked again");
  assert.equal(await changed.page.locator("tbody").getByText(c.reasons[why]).count(), 1);
  }

  // A browser that keeps nothing: nothing is sent, and the ticks stay.
  const blocked = await open([], true);
  await blocked.page.getByRole("radio", { name: c.startDates }).check();
  await blocked.box(1).check();
  await blocked.page.getByRole("button", { name: c.save(1), exact: true }).click();
  await blocked.page.getByRole("dialog").getByRole("button", { name: c.confirm, exact: true }).click();
  await blocked.page.getByText(c.storageError).waitFor();
  assert.deepEqual((await blocked.state()).requests, []);
  assert.equal(await blocked.box(1).isChecked(), true);

  // With the page's own styles: what a press leads to is in view, not under the bar with the button.
  const css = ["public/brand/v4/tokens.css", "public/brand/v4/components.css", "public/brand/v4/shell.css"].map(file => readFileSync(file, "utf8")).join("\n");
  for (const width of [390, 1280]) {
    const { page, box, record } = await open([{ "00000000-0000-4000-8000-000000000001": "changed" }, "request lost"]);
    await page.setViewportSize({ width, height: 520 });
    await page.addStyleTag({ content: `${css} .v3-shell { --m-bottom-nav-height:64px; padding-bottom:80px; }` });
    await page.evaluate(() => { document.querySelector("#root")!.className = "v3-shell"; });
    const seen = (selector: string) => page.locator(selector).evaluate(node => {
      const { top, bottom, left } = node.getBoundingClientRect(), bar = document.querySelector(".b4-import-deposits-bar")!;
      return top >= 0 && bottom <= (bar.contains(node) ? innerHeight - 64 : bar.getBoundingClientRect().top) && node.contains(document.elementFromPoint(left + 8, bottom - 8));
    });
    await page.getByRole("button", { name: c.save(0), exact: true }).click();
    assert.equal(await seen('[role="alert"]'), true, `the refusal at ${width}`);
    assert.equal(await page.getByRole("alert").innerText(), c.chooseLease);
    await page.getByRole("radio", { name: c.startDates }).check();
    if (width === 1280) for (const n of [1, 2, 3, 4, 5, 6]) await box(n).check();
    else await page.getByRole("checkbox", { name: c.selectAll(8) }).check();
    await record(width === 1280 ? 6 : 8);
    await page.waitForFunction(() => !document.querySelector("fieldset:disabled"));
    assert.equal(await seen(".b4-import-deposits-result"), true, `the result at ${width}`);
    const words = await page.locator(".b4-import-deposits-result").innerText();
    assert.ok(words.startsWith(c.lost(width === 1280 ? 1 : 3)) && words.includes(c.result(4)) && words.includes(c.notRecorded(1)));
  }
});
