import assert from "node:assert/strict";
import test from "node:test";
import { makeT } from "../i18n";
import { paymentRequestCopy } from "../i18n/lanes/reminders";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "./mounted-browser";

// 「新增支出」 in the browser, both designs: what the form does with every kind of answer to saving, and when its question before saving has no answer. Made-up data.
type Answer = "offline" | "saved" | { error: string } | null | undefined;
type Asked = "offline" | string | null | { failed: true } | undefined;
type Harness = { sent: Record<string, string>[]; checks: number; answer: Answer; asked: Asked; hold?: boolean; go?: () => void; fresh: () => void };
const t = makeT("zh-TW"), UNKNOWN = paymentRequestCopy["zh-TW"].unknown, AGAIN = t("i_generic");
const TYPED = { propertyId: "p", unitId: "u", category: "cleaning", amount: "1200", incurredOn: "2026-12-20", vendorName: "示範廠商", note: "示範備註" };

/** A save opens the expense: the server action redirects, which reaches the browser as an error that Next's own boundary takes. Here a boundary says 「saved」. */
const harness = (file: string, name: string) => `import React from 'react'; import {createRoot} from 'react-dom/client';
  import {${name} as Form} from './src/components/${file}';
  Object.assign(window,{sent:[],checks:0,answer:'saved',asked:null});
  class Boundary extends React.Component{state={to:''};static getDerivedStateFromError(e){return {to:String(e.digest??e.message)}}render(){return this.state.to?<p data-testid="left">{this.state.to}</p>:this.props.children}}
  const action=async form=>{window.sent.push(Object.fromEntries(form));if(window.hold)await new Promise(done=>{window.go=done});
    if(window.answer==='offline')throw new Error('offline');
    if(window.answer==='saved')throw Object.assign(new Error('NEXT_REDIRECT'),{digest:'NEXT_REDIRECT;push;/m/expenses/e?saved=1;307;'});return window.answer};
  const ask=async()=>{window.checks++;if(window.asked==='offline')throw new Error('offline');return window.asked};
  const root=createRoot(document.getElementById('root'));let n=0;
  window.fresh=()=>root.render(<Boundary key={++n}><Form action={action} check={{ask,leave:<a href="/m/expenses">不記入</a>}} properties={[{id:'p',name:'示範公寓'},{id:'q',name:'示範大樓'}]} units={[{id:'u',propertyId:'p',label:'101'}]} vendors={[]}
    categories={[{value:'repair',label:'修繕'},{value:'cleaning',label:'清潔'}]} defaults={{propertyId:'',unitId:'',category:'repair',amount:'',incurredOn:'2026-12-22',vendorName:'',note:''}} lockFinancial={false} submitLabel="新增支出" locale="zh-TW"/></Boundary>);
  window.fresh();`;

async function mount(after: (fn: () => unknown) => void, file: string, name: string) {
  const { build } = await import("esbuild");
  const bundle = await build({ stdin: { contents: harness(file, name), resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser", jsx: "automatic", plugins: [appReact] });
  const browser = await launchMountedBrowser(); after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 900 } }); page.setDefaultTimeout(10_000);
  await page.route("**/*", route => route.fulfill(route.request().url() === "http://127.0.0.1/" ? { contentType: "text/html", body: '<div id="root"></div>' } : { contentType: "application/json", body: "{}" }));
  await page.goto("http://127.0.0.1/");
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const field = (id: string) => page.getByTestId(`expense-${id}`), save = field("save");
  const set = (more: Partial<Harness>) => page.evaluate(values => { Object.assign(window, values); }, more);
  const all = () => page.evaluate(() => (window as unknown as Harness).sent);
  const fields = { propertyId: field("property"), unitId: field("unit"), category: field("category"), amount: field("amount"), incurredOn: field("date"), vendorName: field("vendor"), note: field("note") };
  return {
    page, save, set, all, amount: fields.amount,
    checks: () => page.evaluate(() => (window as unknown as Harness).checks),
    async type() {
      await fields.propertyId.selectOption(TYPED.propertyId); await fields.unitId.selectOption(TYPED.unitId); await fields.category.selectOption(TYPED.category);
      for (const name of ["amount", "incurredOn", "vendorName", "note"] as const) await fields[name].fill(TYPED[name]);
    },
    async shown() { return Object.fromEntries(await Promise.all(Object.entries(fields).map(async ([key, at]) => [key, await at.inputValue()]))); },
    async locked() { return [...new Set(await Promise.all(Object.values(fields).map(at => at.isDisabled())))]; },
    /** Presses 「新增支出」, with this answer, and gives what was sent. */
    async press(answer: Answer) {
      const before = (await all()).length;
      await page.evaluate(value => { (window as unknown as Harness).answer = value; }, answer);
      await save.click(); await page.waitForFunction(n => (window as unknown as Harness).sent.length === n + 1, before);
      return (await all()).at(-1)!;
    },
    left: () => page.getByTestId("left").waitFor(),
    fresh: () => page.evaluate(() => (window as unknown as Harness).fresh()),
  };
}

for (const [design, file, name] of [["3.0", "expense-form", "ExpenseForm"], ["4.0", "v4/expense-form", "ExpenseFormV4"]]) {
  test(`${design}: while it isn't known whether the expense was saved, the same request is sent again, what was typed stays, and the page says so`, { timeout: 120_000 }, async t => {
    if (!await mountedBrowserAvailable()) return t.skip("no browser");
    const f = await mount(fn => t.after(fn), file, name), ids = new Set<string>();
    // The general error (also when COMMIT was done and its answer got lost), no answer, and answers that aren't ours.
    for (const answer of [{ error: "errors.generic" }, "offline", undefined, null, { error: "unknown" }] as Answer[]) {
      const hint = JSON.stringify(answer) ?? "undefined";
      await f.fresh(); await f.type();
      const checks = await f.checks(), first = await f.press(answer);
      await f.page.getByText(UNKNOWN).waitFor();
      assert.match(first.requestId, /^[0-9a-f-]{36}$/); ids.add(first.requestId);
      assert.deepEqual(first, { ...TYPED, requestId: first.requestId }, hint);
      assert.deepEqual([await f.shown(), await f.locked()], [TYPED, [true]], hint);
      // Still not known; then a refusal that says nothing about the first press.
      const retry = { ...first, again: "1" }; // The same, and it says that it is a retry.
      assert.deepEqual(await f.press({ error: "errors.generic" }), retry, hint); await f.page.getByText(UNKNOWN).waitFor();
      assert.deepEqual(await f.press({ error: "errors.forbidden" }), retry, hint); await f.page.getByRole("alert").waitFor();
      assert.deepEqual([await f.shown(), await f.locked()], [TYPED, [true]], hint);
      // Now it's known: the expense opens. The question before saving was asked once, for the first press only.
      assert.deepEqual(await f.press("saved"), retry, hint); await f.left();
      assert.equal(await f.checks(), checks + 1, hint);
    }
    assert.equal(ids.size, 5, "another expense is another request");
  });

  test(`${design}: a clear refusal keeps what was typed and says why, and the corrected expense is a new request`, { timeout: 120_000 }, async t => {
    if (!await mountedBrowserAvailable()) return t.skip("no browser");
    const f = await mount(fn => t.after(fn), file, name), closed = makeT("zh-TW")("i_month_locked");
    await f.type();
    const refused = await f.press({ error: "errors.monthClosed" }); await f.page.getByText(closed).waitFor();
    assert.deepEqual([await f.shown(), await f.locked()], [TYPED, [false]]);
    await f.amount.fill("1300");
    const second = await f.press({ error: "errors.generic" }); await f.page.getByText(UNKNOWN).waitFor();
    assert.equal(second.amount, "1300"); assert.notEqual(second.requestId, refused.requestId);
    // The same refusal to exactly the same request: the server looked for that expense first, so the first press saved nothing either.
    assert.deepEqual(await f.press({ error: "errors.monthClosed" }), { ...second, again: "1" }); await f.page.getByText(closed).waitFor();
    assert.deepEqual(await f.locked(), [false]);
    const third = await f.press("saved"); await f.left(); assert.notEqual(third.requestId, second.requestId); assert.equal(third.again, undefined, "a new request, no retry");
  });

  test(`${design}: a refusal of what was typed opens the fields again, also after an answer that got lost`, { timeout: 120_000 }, async t => {
    if (!await mountedBrowserAvailable()) return t.skip("no browser");
    const f = await mount(fn => t.after(fn), file, name);
    for (const [error, says] of [["errors.expenseAmount", "i_expense_amount"], ["errors.required", "i_required"], ["errors.notFound", "i_not_found"]] as const) {
      await f.fresh(); await f.type();
      const first = await f.press("offline"); await f.page.getByText(UNKNOWN).waitFor(); assert.deepEqual(await f.locked(), [true], error);
      await f.press({ error }); await f.page.getByText(makeT("zh-TW")(says)).waitFor();
      assert.deepEqual([await f.shown(), await f.locked()], [TYPED, [false]], error);
      await f.amount.fill("1300"); const next = await f.press("saved"); await f.left();
      assert.deepEqual([next.amount, next.again], ["1300", undefined], error); assert.notEqual(next.requestId, first.requestId, error);
    }
  });

  test(`${design}: without an answer to the question whether it was just recorded nothing is saved, what was typed stays, and the page says to try again`, { timeout: 120_000 }, async t => {
    if (!await mountedBrowserAvailable()) return t.skip("no browser");
    const f = await mount(fn => t.after(fn), file, name);
    await f.type();
    for (const asked of [{ failed: true }, "offline", undefined] as Asked[]) {
      const before = await f.checks();
      await f.page.evaluate(value => { (window as unknown as Harness).asked = value; }, asked);
      await f.save.click(); await f.page.waitForFunction(n => (window as unknown as Harness).checks === n + 1, before);
      await f.page.getByRole("alert").getByText(AGAIN).waitFor();
      assert.deepEqual([(await f.all()).length, await f.shown(), await f.locked()], [0, TYPED, [false]], JSON.stringify(asked));
    }
    // Answered now, and two quick presses are one expense.
    await f.set({ asked: null, answer: "saved" });
    await f.save.evaluate(button => { (button as HTMLButtonElement).click(); (button as HTMLButtonElement).click(); });
    await f.left(); assert.equal((await f.all()).length, 1);
  });

  test(`${design}: while it is being saved nothing can be changed and nothing is sent twice`, { timeout: 120_000 }, async t => {
    if (!await mountedBrowserAvailable()) return t.skip("no browser");
    const f = await mount(fn => t.after(fn), file, name);
    await f.type(); await f.set({ hold: true });
    await f.press("saved");
    assert.deepEqual([await f.locked(), await f.save.isDisabled()], [[true], true]);
    await f.page.evaluate(() => (window as unknown as Harness).go!()); await f.left();
    assert.equal((await f.all()).length, 1);
  });
}
