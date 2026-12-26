import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { after, before, test, type TestContext } from "node:test";
import { R3MO_COPY as c } from "@/i18n/lanes/brand-v3-r3mo";
import { LEASE, line, photo, settled, settlementScript, topups, uuid } from "@/server/brand-v4-settlement-fixtures";
import { launchMountedBrowser, mountedBrowserAvailable } from "@/server/mounted-browser";

// Brand 4.0 退租結算 for staff: the real pages of 3.0 and 4.0 in a browser, on the same made-up server. What is saved must be the same.
type Look = "3.0" | "4.0";
type Call = { action: string; form: Record<string, unknown>; lines?: { form: Record<string, unknown> }[] } & Record<string, unknown>;
type W = { calls: Call[]; next: unknown[]; refreshed: number; mount: (p: unknown) => void; topup: unknown; server: { revision: string } };
let browser: Awaited<ReturnType<typeof launchMountedBrowser>> | undefined;
const scripts = {} as Record<Look, string>;
before(async () => { if (!await mountedBrowserAvailable()) return; for (const look of ["3.0", "4.0"] as const) scripts[look] = await settlementScript(look); browser = await launchMountedBrowser(); });
after(async () => { await browser?.close(); });

const css = ["tokens", "components", "shell"].map(name => `<link rel="stylesheet" href="/brand/v4/${name}.css">`).join("");
async function open(t: TestContext, look: Look, props: Record<string, unknown>) {
  const page = await browser!.newPage({ viewport: { width: 390, height: 844 } }); t.after(() => page.close()); page.setDefaultTimeout(15_000);
  const errors: string[] = []; page.on("pageerror", e => errors.push(e.message)); t.after(() => assert.deepEqual(errors, []));
  await page.route("**/*", route => {
    const file = `public${new URL(route.request().url()).pathname}`;
    if (file.endsWith(".css") && existsSync(file)) return route.fulfill({ contentType: "text/css", body: readFileSync(file, "utf8") });
    if (route.request().resourceType() !== "document") return route.fulfill({ status: 204, body: "" });
    return route.fulfill({ contentType: "text/html", body: `<!doctype html><html lang="zh-TW" data-brand="v2" data-brand-v3 data-brand-v4><head>${look === "4.0" ? css : ""}</head><body><div id="root"></div></body></html>` });
  });
  await page.goto("http://127.0.0.1/m/leases/x?tab=settlement"); await page.addScriptTag({ content: scripts[look] });
  await page.evaluate(p => (window as unknown as W).mount(p), { leaseId: LEASE, ...props });
  const panel = page.locator("dialog[open]"), v4 = look === "4.0", press = (name: string) => page.getByRole("button", { name, exact: true }).first().click();
  const calls = () => page.evaluate(() => (window as unknown as W).calls), rows = page.getByTestId("r3mo-line");
  /** One deduction's fields: in 3.0 they stand on the page, in 4.0 in its panel. */
  const at = (n: number) => v4 ? panel : page.locator(".r3mo-line").nth(n);
  const save = async () => { await press(c.draft); await page.getByText(c.draftSaved, { exact: true }).waitFor(); };
  /** The panel of 4.0 saves the draft when it closes; in 3.0 staff press 先存草稿. */
  const done = async () => { if (v4) { await panel.locator("button[type=submit]").click(); await panel.waitFor({ state: "detached" }); } else await save(); };
  return { page, panel, press, calls, rows, v4, errors, save, done,
    async add(category: string, amount: string, more?: () => Promise<void>) { await press(c.add); const n = v4 ? 0 : await page.locator(".r3mo-line").count() - 1; await at(n).getByLabel(c.category).fill(category); await at(n).getByLabel(c.amount).fill(amount); await more?.(); await done(); },
    async change(n: number, to: { category?: string; amount?: string }) { if (v4) await rows.nth(n).getByRole("button").first().click(); if (to.category) await at(n).getByLabel(c.category).fill(to.category); if (to.amount) await at(n).getByLabel(c.amount).fill(to.amount); await done(); },
    async remove(n: number) { if (v4) await rows.nth(n).getByRole("button").first().click(); await at(n).getByRole("button", { name: c.removeItem }).click(); },
    async confirm() { await page.getByRole("dialog").getByRole("button", { name: c.send, exact: true }).click(); await page.getByText(c.sent).waitFor(); },
    async send() { await press(c.sendAction); await this.confirm(); },
    async count(n: number) { await page.waitForFunction(k => (window as unknown as W).calls.length >= k, n); } };
}
type Page = Awaited<ReturnType<typeof open>>;
/** Requests with their made-up ids numbered in the order they appear, so two pages can be compared. */
const plain = (calls: Call[]) => { const ids = new Map<string, string>(); return JSON.parse(JSON.stringify(calls).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, id => ids.get(id) ?? (ids.set(id, `#${ids.size}`), ids.get(id)!))) as Call[]; };
const CURTAIN = line(1, "窗簾損壞", 1800, { evidence: [photo(51)], evidenceCount: 1 }), CLEAN = line(2, "清潔", 1500);
const power = (more: object = {}) => ({ registrationId: uuid(70), periodStart: "2026-12-01", periodEnd: "2026-12-20", amountMinor: "70000", currency: "TWD", kwh: "140", rateMinor: "500", shared: false, state: "unbilled", ...more });
const report = (more: object = {}) => ({ hasOwner: true, keeper: "company", ask: null, answer: null, openBill: false, openRent: false, counts: [], open: [], ...more });
const need = (t: TestContext) => { if (!browser) { t.skip("No local Chromium or Chrome"); return false; } return true; };

const same: [string, () => Record<string, unknown>, (p: Page) => Promise<void>, string[]][] = [
  ["a new deduction, a changed one and a removed one, saved and sent", () => ({ view: settled({ lines: [CURTAIN, CLEAN] }) }), async p => {
    await p.add("門鎖更換", "900"); await p.change(0, { category: "窗簾清洗", amount: "1200" }); await p.save(); await p.remove(1); await p.count(3); await p.send(); }, ["saveDraft", "saveDraft", "edit", "send"]],
  ["one amount changed, then sent", () => ({ view: settled({ lines: [CLEAN] }) }), async p => { await p.change(0, { amount: "1600.5" }); await p.send(); }, ["saveDraft", "send"]],
  ["electricity taken from the deposit, and a photo of the handover", () => ({ view: settled({ lines: [CLEAN], postLeaseElectricity: [power()] }) }), async p => {
    await p.page.getByRole("button", { name: new RegExp(`^${c.electricityAdd}`) }).click(); await p.page.getByText(c.electricityAdded, { exact: true }).waitFor();
    if (p.v4) await p.rows.nth(0).getByRole("button").first().click();
    await p.page.getByRole("button", { name: c.pick, exact: true }).first().click(); await p.page.getByAltText("點交照片 2.jpg").click(); await p.page.getByRole("button", { name: c.pickAdd.replace("{n}", "1") }).click(); await p.count(3); await p.page.getByAltText("點交照片.jpg").waitFor(); }, ["addElectricity", "picker", "attach"]],
  ["a bill taken from the deposit", () => ({ view: settled({ lines: [CLEAN], unpaidBills: [{ invoiceId: uuid(60), month: "2026-12", charge: "rent", amountMinor: "900000", owed: true, state: "open" }] }) }), async p => {
    await p.page.getByRole("button", { name: new RegExp(`^${c.electricityAdd} 12`) }).click(); await p.page.getByText(c.electricityAdded, { exact: true }).waitFor(); await p.send(); }, ["addBill", "send"]],
  ["electricity typed by hand above the whole amount has to be confirmed", () => ({ view: settled({ postLeaseElectricity: [power({ byHand: true, amountMinor: "120000" })], ownerReport: report() }) }), async p => {
    await p.page.getByRole("button", { name: new RegExp(`^${c.electricityAddByHand}`) }).first().click(); const box = p.v4 ? p.panel : p.page.locator(".r3mo-line").last(); await box.getByLabel(c.amount).fill("1500"); await p.done();
    await p.press(c.sendAction); assert.equal(await p.page.getByRole("dialog").getByRole("button", { name: c.send, exact: true }).isDisabled(), true); await p.page.getByLabel(c.electricityChecked).check(); await p.confirm(); }, ["saveDraft", "send"]],
  ["who holds the deposit, and what a deduction belongs to", () => ({ view: settled({ lines: [CLEAN], ownerReport: report({ keeper: null, ask: "missing" }) }) }), async p => {
    await p.press(c.sendAction); assert.deepEqual(await p.calls(), []); await p.page.getByRole("radio", { name: "公司保管" }).check();
    if (p.v4) await p.rows.nth(0).getByRole("button").first().click(); await p.page.getByRole("radio", { name: /^屋主負擔的費用/ }).check(); await p.done(); await p.send(); }, ["saveDraft", "edit", "send"]],
  ["a correction of what was sent, then money paid back", () => ({ view: settled({ sent: [[CURTAIN, CLEAN]] }) }), async p => {
    await p.press(c.correct); await p.page.getByRole("button", { name: c.cancelCorrection }).waitFor(); await p.change(1, { amount: "1000" }); await p.send(); await p.press(c.refund);
    const box = p.page.getByRole("dialog"); await box.getByLabel(c.amount).fill("16200"); await box.getByLabel(c.date).fill("2026-12-22"); await box.getByRole("button", { name: c.refund, exact: true }).click(); await p.page.getByText(c.refundSaved).waitFor(); }, ["edit", "saveDraft", "send", "refund"]],
  ["no deposit on record", () => ({ view: settled({ deposit: 0, lines: [CLEAN], agreedDepositMinor: "2300000" }) }), async p => {
    await p.press(c.sendAction); await p.page.getByText(c.unrecordedAsk).waitFor(); assert.deepEqual(await p.calls(), []); await p.page.getByLabel(c.unrecordedNone).check(); await p.send(); }, ["send"]],
];
for (const [name, props, act, actions] of same) test(`退租結算 saves in 4.0 what it saves in 3.0: ${name}`, { timeout: 120_000 }, async t => {
  if (!need(t)) return;
  const said: Call[][] = [];
  for (const look of ["3.0", "4.0"] as const) { const p = await open(t, look, props()); await act(p); said.push(plain(await p.calls())); }
  assert.deepEqual(said[1], said[0]); assert.deepEqual(said[1].map(x => x.action), actions);
});

test("4.0 退租結算: 取消 in the panel leaves the draft as it was, and 新增扣款 without an amount stays open", { timeout: 120_000 }, async t => {
  if (!need(t)) return; const p = await open(t, "4.0", { view: settled({ lines: [CURTAIN, CLEAN] }) }), sum = p.page.getByTestId("settlement-head").locator(".b4-amt");
  await p.press(c.add); await p.panel.getByLabel(c.amount).fill("0"); await p.panel.locator("button[type=submit]").click();
  assert.equal(await p.panel.getByRole("alert").count(), 2); await p.panel.getByLabel(c.category).fill("門鎖更換"); await p.panel.getByLabel(c.amount).fill("900"); assert.equal(await p.panel.getByRole("alert").count(), 0);
  assert.equal(await sum.textContent(), "NT$15,700", "nothing moves behind the panel"); assert.match((await p.page.getByRole("definition").allTextContents()).join(), /−NT\$3,300/); await p.panel.getByRole("button", { name: c.cancel, exact: true }).click(); await p.panel.waitFor({ state: "detached" });
  assert.equal(await p.rows.count(), 2); assert.equal(await sum.textContent(), "NT$15,700");
  await p.rows.nth(1).getByRole("button").first().click(); await p.panel.getByLabel(c.amount).fill("1"); await p.page.keyboard.press("Escape"); await p.panel.waitFor({ state: "detached" });
  assert.equal(await sum.textContent(), "NT$15,700"); await p.send();
  assert.deepEqual((await p.calls()).map(x => x.action), ["send"], "nothing was changed, so nothing is saved");
});

test("4.0 退租結算: 取消 also takes back what an upload had already saved", { timeout: 120_000 }, async t => {
  if (!need(t)) return; const p = await open(t, "4.0", { view: settled({ lines: [CLEAN] }) }), sum = p.page.getByTestId("settlement-head").locator(".b4-amt");
  const saved = () => p.page.evaluate(() => (window as unknown as { server: { lines: { category: string; amountMinor: string }[] } }).server.lines.map(l => `${l.category} ${l.amountMinor}`));
  const photograph = async () => { await p.panel.getByRole("button", { name: c.pick, exact: true }).click(); await p.panel.getByAltText("點交照片 1.jpg").click(); await p.panel.getByRole("button", { name: c.pickAdd.replace("{n}", "1") }).click(); await p.panel.getByAltText("點交照片 1.jpg").waitFor({ state: "detached" }); await p.panel.getByAltText("點交照片.jpg").first().waitFor(); };
  const add = async () => { await p.press(c.add); await p.panel.getByLabel(c.category).fill("門鎖更換"); await p.panel.getByLabel(c.amount).fill("900"); await photograph(); }, cancel = async () => { await p.panel.getByRole("button", { name: c.cancel, exact: true }).click(); await p.panel.waitFor({ state: "detached" }); };
  await add(); assert.deepEqual((await p.calls()).map(x => x.action), ["saveDraft", "picker", "attach"]); assert.equal(await sum.textContent(), "NT$17,500"); assert.deepEqual(await saved(), ["清潔 150000", "門鎖更換 90000"]);
  await cancel(); await p.page.waitForFunction(() => (window as unknown as W).calls.length === 4); await p.page.waitForFunction(() => document.querySelectorAll("[data-testid=r3mo-line]").length === 1); assert.deepEqual(await saved(), ["清潔 150000"]); assert.equal(await sum.textContent(), "NT$17,500");
  await add(); await p.panel.locator("button[type=submit]").click(); await p.panel.waitFor({ state: "detached" }); assert.equal(await sum.textContent(), "NT$16,600"); const before = (await p.calls()).length;
  await p.rows.nth(1).getByRole("button").first().click(); assert.equal(await p.panel.getByLabel(c.amount).inputValue(), "900"); await p.panel.getByLabel(c.amount).fill("5000"); await cancel(); assert.equal((await p.calls()).length, before, "typed and taken back: nothing to save");
  await p.rows.nth(1).getByRole("button").first().click(); await p.panel.getByLabel(c.amount).fill("5000"); await photograph(); assert.deepEqual(await saved(), ["清潔 150000", "門鎖更換 500000"]);
  await cancel(); await p.page.getByText(c.draftSaved, { exact: true }).waitFor(); assert.deepEqual(await saved(), ["清潔 150000", "門鎖更換 90000"]); assert.match((await p.rows.nth(1).textContent())!, /門鎖更換.*−NT\$900/);
});

test("4.0 退租結算: electricity typed by hand is saved, and can be sent at once", { timeout: 120_000 }, async t => {
  if (!need(t)) return; const p = await open(t, "4.0", { view: settled({ postLeaseElectricity: [power({ byHand: true, amountMinor: "120000" })] }) });
  await p.page.getByRole("button", { name: new RegExp(`^${c.electricityAddByHand}`) }).first().click(); await p.panel.getByLabel(c.amount).fill("800"); await p.done(); assert.equal(await p.page.getByText(c.electricityByHandAdded).count(), 1); await p.send();
  assert.deepEqual((await p.calls()).map(x => x.action), ["saveDraft", "send"]);
});

test("4.0 退租結算: the draft is saved but can't be read again: the page says so, and after 查看最新內容 it can be sent", { timeout: 120_000 }, async t => {
  if (!need(t)) return; const p = await open(t, "4.0", { view: settled({ postLeaseElectricity: [power({ byHand: true, amountMinor: "120000" })] }) }), unread = () => p.page.evaluate(() => { (window as unknown as { unread: boolean }).unread = true; });
  await p.page.getByRole("button", { name: new RegExp(`^${c.electricityAddByHand}`) }).first().click(); await p.panel.getByLabel(c.amount).fill("800"); await unread(); await p.done(); await p.page.getByText(c.readFailed).waitFor();
  assert.equal(await p.rows.count(), 1); assert.equal(await p.page.getByRole("button", { name: c.sendAction, exact: true }).isDisabled(), true);
  await unread(); await p.press(c.latest); await p.page.waitForFunction(() => !(window as unknown as { unread: boolean }).unread); await p.page.getByText(c.readFailed).waitFor(); await p.press(c.latest); await p.page.getByText(c.readFailed).waitFor({ state: "detached" }); await p.send();
  assert.deepEqual((await p.calls()).map(x => x.action), ["saveDraft", "send"]);
});

test("4.0 退租結算: a colleague saves between our save and our reading again: the page offers the newer content, then it can be sent", { timeout: 120_000 }, async t => {
  if (!need(t)) return; const p = await open(t, "4.0", { view: settled({ postLeaseElectricity: [power({ byHand: true, amountMinor: "120000" })] }) });
  await p.page.evaluate(() => { const w = window as unknown as { fetch: typeof fetch; server: { revision: string } }, real = w.fetch; let once = true; w.fetch = (u, i) => { if (i?.method !== "POST" && once) { once = false; w.server.revision = String(Number(w.server.revision) + 1); } return real(u, i); }; });
  await p.page.getByRole("button", { name: new RegExp(`^${c.electricityAddByHand}`) }).first().click(); await p.panel.getByLabel(c.amount).fill("800"); await p.done(); await p.page.getByText(c.readFailed).waitFor();
  await p.press(c.latest); await p.page.getByText(c.readFailed).waitFor({ state: "detached" }); assert.equal(await p.rows.count(), 1); await p.send();
  assert.deepEqual((await p.calls()).map(x => x.action), ["saveDraft", "send"]);
});

test("4.0 退租結算: after a new deduction the focus is on 新增扣款, and the question before sending names what was paid", { timeout: 120_000 }, async t => {
  if (!need(t)) return; const DOOR = line(4, "房門更換", 19000), p = await open(t, "4.0", { view: settled({ deposit: 17000, sent: [[DOOR]], draft: true, lines: [DOOR], paid: 3000 }) });
  const focused = () => p.page.waitForFunction(name => document.activeElement?.textContent === name, c.add);
  await p.press(c.add); await p.panel.getByRole("button", { name: c.cancel, exact: true }).click(); await focused(); await p.add("門鎖更換", "1000"); await focused();
  await p.press(c.sendAction); assert.match((await p.panel.textContent())!, /租客已補NT\$3,000/);
});

test("4.0 記錄已退: while its answer is missing the panel stays, and the same request goes again", { timeout: 120_000 }, async t => {
  if (!need(t)) return; const p = await open(t, "4.0", { view: settled({ sent: [[CLEAN]] }) });
  await p.press(c.refund); assert.equal(await p.panel.getByLabel(c.amount).inputValue(), "17500"); await p.panel.getByLabel(c.amount).fill("17501"); await p.panel.getByRole("button", { name: c.refund, exact: true }).click(); assert.equal(await p.panel.getByLabel(c.amount).getAttribute("aria-invalid"), "true"); await p.panel.getByLabel(c.amount).fill("17500"); await p.page.evaluate(() => { (window as unknown as W).next.push("lost", "lost"); }); // The page tries twice by itself.
  const go = p.panel.getByRole("button", { name: c.refund, exact: true }); await go.click(); await p.panel.getByRole("alert").waitFor();
  for (let n = 0; n < 3; n++) { await p.page.keyboard.press("Escape"); await p.page.waitForTimeout(60); } assert.equal(await p.panel.count(), 1); assert.equal(await p.panel.getByRole("button", { name: c.cancel, exact: true }).isDisabled(), true);
  await go.click(); await p.page.getByText(c.refundSaved).waitFor(); const sent = await p.calls(); assert.equal(sent.length, 3); for (const again of sent) assert.deepEqual(again, sent[0]);
  assert.equal(await p.page.getByRole("button", { name: c.refund, exact: true }).count(), 0, "nothing is left to pay back");
});

test("4.0 退租結算: a top-up is recorded and voided on the page, and what was typed for a correction can still be saved", { timeout: 120_000 }, async t => {
  if (!need(t)) return; const DOOR = line(4, "房門更換", 20000), view = settled({ deposit: 17000, sent: [[DOOR]] }), p = await open(t, "4.0", { view, topup: topups(view) });
  const head = p.page.getByTestId("settlement-head");
  assert.match((await head.textContent())!, /租客應補NT\$3,000應補 NT\$3,000，已補 NT\$0/);
  await p.page.getByTestId("topup-record").click(); await p.page.getByTestId("topup-amount").fill("3000"); await p.page.getByTestId("topup-date").fill("2026-12-22"); await p.page.getByTestId("topup-confirm").click();
  await head.getByText("租客已補", { exact: true }).waitFor(); await p.page.getByTestId("topup-entry").waitFor(); assert.equal(await p.page.getByTestId("topup-record").count(), 0);
  await p.press(c.correct); await p.page.getByRole("button", { name: c.cancelCorrection }).waitFor();
  await p.page.getByTestId("topup-void").click(); await p.page.getByTestId("topup-void-reason").fill("記錯租約"); await p.page.getByTestId("topup-void-confirm").click(); await p.page.getByTestId("topup-void-done").getByText(/./).waitFor();
  await p.page.waitForFunction(() => document.querySelector("[data-testid=settlement-head]")?.textContent?.includes("租客應補NT$3,000")); await p.change(0, { amount: "19000" }); await p.page.waitForFunction(() => document.querySelector("[data-testid=settlement-head]")?.textContent?.includes("租客應補NT$2,000"));
  const calls = await p.calls(), at = await p.page.evaluate(() => (window as unknown as W).server.revision), saved = calls.at(-1)!;
  assert.deepEqual(calls.map(x => x.action), ["topup", "edit", "void", "saveDraft"]); assert.equal(Number((saved.form ?? saved.lines![0].form).expectedRevision), Number(at) - 1, "saved on the revision that voiding left");
});

test("4.0 退租結算: once a settlement with money owed is sent, the page asks for what 記錄已收 needs", { timeout: 120_000 }, async t => {
  if (!need(t)) return; const p = await open(t, "4.0", { view: settled({ deposit: 1000, lines: [CLEAN] }) }); await p.send();
  await p.page.waitForFunction(() => (window as unknown as W).refreshed === 1); assert.equal(await p.page.getByTestId("r3mo-record-topup").getAttribute("href"), `/m/leases/${LEASE}/settlement`);
  await p.page.waitForTimeout(200); assert.equal(await p.page.evaluate(() => (window as unknown as W).refreshed), 1, "once, not again and again");
});

test("4.0 退租結算: voiding a top-up keeps an answer that isn't saved yet, and it can still be saved", { timeout: 120_000 }, async t => {
  if (!need(t)) return; const DOOR = line(4, "房門更換", 20000), view = settled({ deposit: 17000, sent: [[DOOR]], draft: true, lines: [DOOR], paid: 3000, ownerReport: report({ keeper: null, ask: "missing" }) }), p = await open(t, "4.0", { view, topup: topups(view, [{}]) });
  await p.page.getByRole("radio", { name: "公司保管" }).check(); await p.page.getByTestId("topup-void").click(); await p.page.getByTestId("topup-void-reason").fill("記錯租約"); await p.page.getByTestId("topup-void-confirm").click(); await p.page.getByTestId("topup-void-done").getByText(/./).waitFor();
  await p.page.waitForFunction(() => (window as unknown as W).server.revision === "8"); assert.equal(await p.page.getByRole("radio", { name: "公司保管" }).isChecked(), true); await p.save();
  const last = (await p.calls()).at(-1)!; assert.equal(last.form.op, "set_keeper"); assert.equal(last.form.expectedRevision, "8", "saved on the revision that voiding left");
});

test("4.0 退租結算: the page waits while it reads the figures again after a top-up was voided", { timeout: 120_000 }, async t => {
  if (!need(t)) return; const DOOR = line(4, "房門更換", 20000), start = async (more: object = {}) => { const view = settled({ deposit: 17000, sent: [[DOOR]], draft: true, lines: [DOOR], paid: 3000, ...more }); return open(t, "4.0", { view, topup: topups(view, [{}]) }); };
  const voided = async (p: Page) => { await p.page.getByTestId("topup-void").click(); await p.page.getByTestId("topup-void-reason").fill("記錯租約"); await p.page.getByTestId("topup-void-confirm").click(); };
  const p = await start(); await p.page.evaluate(() => { const w = window as unknown as { fetch: typeof fetch; answer: () => void }, real = w.fetch; w.fetch = async (u, i) => { if (i?.method !== "POST") await new Promise<void>(done => { w.answer = done; }); return real(u, i); }; });
  await voided(p); await p.page.waitForFunction(() => !!(window as unknown as { answer?: unknown }).answer); for (const name of [c.sendAction, c.add]) assert.equal(await p.page.getByRole("button", { name, exact: true }).isDisabled(), true, name); assert.equal(await p.rows.nth(0).getByRole("button").first().isDisabled(), true);
  await p.page.evaluate(() => (window as unknown as { answer: () => void }).answer()); await p.page.waitForFunction(() => [...document.querySelectorAll("button")].find(b => b.textContent === "送出給租客和屋主")?.disabled === false);
  // The read fails: the page stays, with a way to read again.
  const q = await start({ ownerReport: report({ keeper: null, ask: "missing" }) }); await q.page.getByRole("radio", { name: "屋主自行保管" }).check(); await q.page.evaluate(() => { (window as unknown as { unread: boolean }).unread = true; }); await voided(q);
  await q.page.getByText(c.readFailed).waitFor(); await q.press(c.latest); await q.page.getByText(c.readFailed).waitFor({ state: "detached" }); assert.equal(await q.page.getByRole("radio", { name: "屋主自行保管" }).isChecked(), true);
  // A colleague answered who holds the deposit meanwhile: the next save has to say so.
  const r = await start({ ownerReport: report({ keeper: null, ask: "missing" }) }); await r.page.getByRole("radio", { name: "屋主自行保管" }).check();
  await r.page.evaluate(() => { Object.assign((window as unknown as { server: { ownerReport: object } }).server.ownerReport, { keeper: "company", answer: "company" }); });
  await voided(r); await r.page.waitForFunction(() => (window as unknown as W).server.revision === "8"); await r.page.waitForFunction(() => [...document.querySelectorAll("button")].find(b => b.textContent === "先存草稿")?.disabled === false); await r.press(c.draft); await r.count(2);
  assert.equal((await r.calls()).at(-1)!.form.expectedRevision, "7", "the old revision, so the server refuses and the page says that a colleague changed it");
});

test("4.0 退租結算: a failed save and a colleague's change keep the panel with what was typed", { timeout: 120_000 }, async t => {
  if (!need(t)) return; const p = await open(t, "4.0", { view: settled({ lines: [CLEAN] }) }), next = (reply: unknown) => p.page.evaluate(r => { (window as unknown as W).next.push(r); }, reply), go = p.panel.locator("button[type=submit]");
  await p.press(c.add); await p.panel.getByLabel(c.category).fill("門鎖更換"); await p.panel.getByLabel(c.amount).fill("900"); await next("lost"); await go.click(); await p.panel.getByText(c.saveFailed).waitFor(); assert.equal(await p.panel.getByLabel(c.amount).inputValue(), "900");
  await go.click(); await p.panel.waitFor({ state: "detached" }); const [a, b] = await p.calls(); assert.deepEqual(b, a, "the same request again"); assert.equal(await p.rows.count(), 2);
  await p.rows.nth(1).getByRole("button").first().click(); await p.panel.getByLabel(c.amount).fill("950"); await next({ ok: false, reason: "stale", lastEditorName: "王怡文" }); await go.click(); const look = p.panel.getByRole("button", { name: c.latest }); await look.waitFor(); assert.equal(await go.isDisabled(), true);
  for (const name of [c.sendAction, c.draft]) assert.equal(await p.page.locator("button", { hasText: name }).last().isDisabled(), true, name); assert.equal(await p.page.getByText(c.saveFailed).count(), 0);
  await look.click(); await p.panel.waitFor({ state: "detached" }); assert.match((await p.rows.nth(1).textContent())!, /−NT\$950/); await p.send(); assert.deepEqual((await p.calls()).slice(-2).map(x => x.action), ["saveDraft", "send"]);
  const q = await open(t, "4.0", { view: settled({ lines: [CLEAN] }) }); await q.press(c.add); await q.panel.getByLabel(c.category).fill("門鎖更換"); await q.panel.getByLabel(c.amount).fill("900"); await q.page.evaluate(() => { (window as unknown as W).next.push({ ok: false, reason: "stale" }); }); await q.panel.locator("button[type=submit]").click(); await q.panel.getByRole("button", { name: c.latest }).waitFor();
  await q.panel.getByRole("button", { name: c.cancel, exact: true }).click(); await q.panel.waitFor({ state: "detached" }); assert.equal(await q.rows.count(), 1, "a deduction that was never saved goes with 取消");
});
