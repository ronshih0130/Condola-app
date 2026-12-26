import assert from "node:assert/strict";
import test from "node:test";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "./mounted-browser";

// MGT-176: a refused payee save on /m/settings says why beside its button and keeps what was typed or chosen. The real
// forms run in a local headless browser and the real server actions run here; only what the actions call is stubbed.
const SAVE = "帳戶資料不完整或格式不正確，請確認戶名、銀行代碼、分行代碼和帳號。";
const ASSIGN = "這個帳戶不適用於此租約的物件，請選擇其他帳戶。";
const FAILED = "發生錯誤";
const NUMBER = "12 34-5098x";

const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { LeasePayeeForm, PayeeAccountForm } from "./src/components/payee-forms";
  window.calls = [];
  window.save = form => new Promise((resolve, reject) => window.calls.push({ entries: Object.fromEntries(form), resolve, reject }));
  const old = { id: "a1", holder_name: "Old holder", bank_name: "Old bank", bank_code: "013", branch_code: "1234", account_number: "5550001111",
    account_last5: "01111", owner_contact_id: null, is_default_payee: true, details: {} };
  window.mount = (kind, locale = "zh-TW", country = "TW") => createRoot(document.getElementById("root")).render(kind === "lease"
    ? <LeasePayeeForm locale={locale} lease={{ id: "l1", label: "Synthetic", payee_bank_account_id: "a1" }} failed="${FAILED}" save={window.save}
        accounts={[{ id: "a1", label: "A" }, { id: "a2", label: "B" }]} />
    : <PayeeAccountForm locale={locale} country={country} account={kind === "edit" ? old : null} owners={[{ id: "o1", display_name: "Owner" }]} failed="${FAILED}" save={window.save} />);
`;
type Call = { entries: Record<string, string>; resolve: (value: unknown) => void; reject: (error: unknown) => void };
type W = { calls: Call[]; mount: (kind: string, locale?: string, country?: string) => void };

test("MGT-176 a refused payee save says why and keeps the form", { timeout: 180_000 }, async t => {
  if (!await mountedBrowserAvailable()) { t.skip("No local Chromium or Chrome for the mounted form test"); return; }
  const { build } = await import("esbuild");
  const bundle = await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, platform: "browser", plugins: [appReact], jsx: "automatic", define: { "process.env.NODE_ENV": '"test"' } });
  assert.doesNotMatch(bundle.outputFiles[0].text, /payee_gateway|SELECT /, "no server code in the browser bundle");
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const open = async (kind: string, locale?: string, country?: string) => {
    const page = await browser.newPage();
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }));
    await page.goto("http://127.0.0.1/m/settings");
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.evaluate(args => (window as unknown as W).mount(...args), [kind, locale, country] as [string, string?, string?]);
    await page.waitForSelector("form");
    const answer = async (count: number, error: string) => {
      await page.waitForFunction(n => (window as unknown as W).calls.length === n, count);
      assert.equal(await page.isDisabled("button"), true, "one send at a time");
      await page.evaluate(({ n, error }) => (window as unknown as W).calls[n - 1].resolve({ error }), { n: count, error });
      await page.waitForFunction(() => !document.querySelector("button")!.disabled);
      assert.equal(page.url(), "http://127.0.0.1/m/settings", "nothing goes into the address");
      return (await page.evaluate(n => (window as unknown as W).calls[n - 1].entries, count));
    };
    return { page, answer };
  };

  await t.test("a new account keeps every field, twice", async () => {
    const { page, answer } = await open("new");
    const typed = { holderName: "Synthetic holder", bankName: "Example", bankCode: "12", branchCode: "456", accountNumber: NUMBER };
    for (const [name, value] of Object.entries(typed)) await page.fill(`[name="${name}"]`, value);
    await page.selectOption('[name="ownerContactId"]', "o1");
    await page.check('[name="isDefault"]');
    for (const attempt of [1, 2]) {
      await page.click("button");
      assert.deepEqual(await answer(attempt, "invalid"), { ...typed, ownerContactId: "o1", isDefault: "on" });
      assert.equal(await page.textContent('[data-testid="payee-refused"]'), SAVE);
      assert.equal(await page.getAttribute('[data-testid="payee-refused"]', "role"), "alert");
      for (const [name, value] of Object.entries(typed)) assert.equal(await page.inputValue(`[name="${name}"]`), value, name);
      assert.equal(await page.inputValue('[name="ownerContactId"]'), "o1");
      assert.equal(await page.isChecked('[name="isDefault"]'), true);
    }
    await page.close();
  });

  await t.test("a saved account keeps the change, its id and a cleared box; another failure gets the general sentence", async () => {
    const { page, answer } = await open("edit");
    await page.fill('[name="bankCode"]', "0");
    await page.uncheck('[name="isDefault"]');
    await page.click("button");
    const sent = await answer(1, "failed");
    assert.equal(sent.id, "a1"); assert.equal(sent.isDefault, undefined);
    assert.equal(await page.textContent('[data-testid="payee-refused"]'), FAILED);
    assert.equal(await page.textContent("h4"), "Old holder");
    assert.equal(await page.inputValue('[name="bankCode"]'), "0");
    assert.equal(await page.inputValue('[name="accountNumber"]'), "5550001111");
    assert.equal(await page.isChecked('[name="isDefault"]'), false);
    // The connection drops: the same sentence, and the form is still there.
    await page.fill('[name="branchCode"]', "777");
    await page.click("button");
    await page.waitForFunction(() => (window as unknown as W).calls.length === 2);
    await page.evaluate(() => (window as unknown as W).calls[1].reject(new TypeError("Failed to fetch")));
    await page.waitForFunction(() => !document.querySelector("button")!.disabled);
    assert.equal(await page.textContent('[data-testid="payee-refused"]'), FAILED);
    assert.equal(await page.inputValue('[name="branchCode"]'), "777"); assert.equal(await page.inputValue('[name="bankCode"]'), "0");
    await page.close();
  });

  await t.test("outside Taiwan the bank fields are kept too", async () => {
    const { page, answer } = await open("new", "en", "US");
    for (const [name, value] of Object.entries({ holderName: "H", bankName: "B", swift: "S?", routing: "R", accountNumber: "1" })) await page.fill(`[name="${name}"]`, value);
    await page.click("button");
    await answer(1, "invalid");
    assert.equal(await page.textContent('[data-testid="payee-refused"]'), "Some account details are missing or not valid. Check the account holder, bank code, branch code and account number.");
    assert.equal(await page.inputValue('[name="swift"]'), "S?"); assert.equal(await page.inputValue('[name="routing"]'), "R");
    await page.close();
  });

  await t.test("the chosen account for a lease stays chosen", async () => {
    for (const [locale, sentence] of [["zh-TW", ASSIGN], ["en", "This account can't be used for this lease's property. Choose another account."]]) {
      const { page, answer } = await open("lease", locale);
      assert.equal(await page.inputValue('[name="accountId"]'), "a1");
      for (const [attempt, value] of [[1, "a2"], [2, ""]] as const) {
        await page.selectOption('[name="accountId"]', value);
        await page.click("button");
        assert.deepEqual(await answer(attempt, "invalid"), { leaseId: "l1", accountId: value });
        assert.equal(await page.textContent('[data-testid="payee-refused"]'), sentence);
        assert.equal(await page.inputValue('[name="accountId"]'), value);
      }
      await page.close();
    }
  });
});

test("MGT-176 the payee actions answer a refusal with its kind only, and still leave the page after a save", async () => {
  const { build } = await import("esbuild");
  const built = await build({
    entryPoints: ["src/server/payee-actions.ts"], bundle: true, write: false, platform: "node", format: "cjs",
    plugins: [{ name: "stubs", setup(b) {
      b.onResolve({ filter: /^(next\/navigation|next\/cache|\.\/payee|\.\/payee-consent)$/ }, args => ({ path: args.path, namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, args => ({ contents: `module.exports = stubs[${JSON.stringify(args.path)}];`, loader: "js" }));
    } }],
  });
  class PayeeInputRefused extends Error {}
  let outcome: unknown = null;
  const redirected = (path: string) => Object.assign(new Error("redirect"), { digest: `NEXT_REDIRECT;${path}` });
  const write = async () => { if (outcome) throw outcome; };
  const stubs = {
    "next/navigation": { redirect: (path: string) => { throw redirected(path); } }, "next/cache": { revalidatePath() {} },
    "./payee": { PayeeInputRefused, savePayee: write, setLeasePayee: write }, "./payee-consent": { authorizePayeeActionEntry: async () => ({}) },
  };
  const compiled = { exports: {} as Record<string, (form: FormData) => Promise<unknown>> };
  new Function("module", "exports", "stubs", built.outputFiles[0].text)(compiled, compiled.exports, stubs);
  const form = new FormData(); form.set("accountNumber", NUMBER); form.set("leaseId", "l1"); form.set("accountId", "a2");
  const logged: unknown[] = [];
  const kept = { log: console.log, error: console.error, warn: console.warn };
  console.log = console.error = console.warn = (...args) => { logged.push(args); };
  try {
    for (const name of ["actionSavePayee", "actionSetLeasePayee"]) {
      outcome = new PayeeInputRefused(NUMBER);
      assert.deepEqual(await compiled.exports[name](form), { error: "invalid" }, name);
      outcome = new Error(NUMBER);
      assert.deepEqual(await compiled.exports[name](form), { error: "failed" }, name);
      const signIn = redirected("/login"); outcome = signIn;
      await assert.rejects(compiled.exports[name](form), error => error === signIn);
      outcome = null;
      await assert.rejects(compiled.exports[name](form), error => (error as { digest?: string }).digest === "NEXT_REDIRECT;/m/settings?saved=1");
    }
  } finally { Object.assign(console, kept); }
  assert.deepEqual(logged, []);
});
