import assert from "node:assert/strict";
import test from "node:test";
import { makeT } from "../i18n";
import { paymentRequestCopy } from "../i18n/lanes/reminders";
import { appReact, launchMountedBrowser } from "./mounted-browser";

/** The approved words for a save whose result isn't known. */
const UNKNOWN = paymentRequestCopy["zh-TW"].unknown;
type Harness = { calls: { url: string; method: string; headers: Record<string, string>; body: Record<string, unknown> }[]; result: unknown; httpStatus?: number; next?: unknown[]; refreshes: number; uuidCount: number };

// The flows route answers 200 {ok:true,result}, 400/403 {ok:false,error}; window.httpStatus overrides (a 5xx, a proxy).
// MGT-200: the note under the date asks its own route; that request is kept apart from the saves.
const FETCH_STUB = `window.asked=[];window.fetch=async(url,options)=>{if(url==='/api/payments/report-month'){const body=JSON.parse(options.body);window.asked.push(body);
    const key=(body.leaseId??body.propertyId)+body.day,month=window.months?.[key];if(month==='wait')await new Promise(done=>{window.answer=done});if(month==='fail')throw Error('offline');
    return {ok:month!=='refused',json:async()=>({late:month?{month:month==='wait'?'2027-02':month,start:window.starts?.[key]??null}:null})}}
  window.calls.push({url,...options,body:JSON.parse(options.body)});if(window.result==='throw')throw Error('offline');
  const r=window.result;const status=window.httpStatus??(r&&r.ok===true?200:r&&r.error==='errors.forbidden'?403:400);
  return {status,json:async()=>{if(r==='badjson')throw SyntaxError('not json');return r}}};`;

async function mount(t: { after: (fn: () => unknown) => void }, contents: string) {
  const { build } = await import("esbuild");
  const bundle = await build({
    stdin: { contents, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, platform: "browser", jsx: "automatic",
    plugins: [appReact, { name: "router", setup(b) {
      b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: "nav", namespace: "stub" }));
      b.onResolve({ filter: /recording-question-actions$/ }, () => ({ path: "question", namespace: "stub" })); // MGT-226-AC10: a server action, asked only after a refusal.
      b.onResolve({ filter: /components\/link$/ }, () => ({ path: "link", namespace: "stub" }));
      b.onLoad({ filter: /^link$/, namespace: "stub" }, () => ({ resolveDir: process.cwd(), contents: "import {createElement} from 'react'; export default props=>createElement('a',{...props,'data-client-link':''});" }));
      b.onLoad({ filter: /^question$/, namespace: "stub" }, () => ({ contents: "export const recordingQuestionAction=async()=>null,sameAsRecordedAction=async()=>({ok:true});" }));
      b.onLoad({ filter: /^nav$/, namespace: "stub" }, () => ({ contents: "export const useRouter=()=>({refresh:()=>{window.refreshes++;window.onRefresh?.()}});" }));
    } }],
  });
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
  await page.route("**/*", route => route.request().url() === "http://127.0.0.1/"
    ? route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }) : route.fulfill({ contentType: "text/css", body: "" }));
  await page.goto("http://127.0.0.1/");
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  return page;
}

test("MGT-143 mounted record money: methods, idempotency, retry, partial/full success and error copy", { timeout: 120000 }, async t => {
  const page = await mount(t, `import React from 'react'; import {createRoot} from 'react-dom/client';
      import {RecordMoneyForm} from './src/components/v3/m/record-money/form';
      window.calls=[];window.refreshes=0;window.uuidCount=0;
      window.result={ok:false,error:'errors.amountTooHigh'};
      crypto.randomUUID=()=> '00000000-0000-4000-8000-'+String(++window.uuidCount).padStart(12,'0');
      ${FETCH_STUB}
      const choices=[{leaseId:'a',tenant:'甲',spaceLabel:'101',propertyName:'測試物件',currency:'TWD',balanceMinor:200000,paidMinor:30000},{leaseId:'b',tenant:'乙',spaceLabel:'102',propertyName:'測試物件',currency:'USD',balanceMinor:123450,paidMinor:0}];
      createRoot(document.getElementById('root')).render(<RecordMoneyForm choices={choices} today="2026-12-05" initialLeaseId="a" cancelHref="/m" endpoint="/api/flows/recordPayment"/>);`);
  const cash = page.getByRole("radio", { name: "現金" }), transfer = page.getByRole("radio", { name: "轉帳" });
  const last5 = page.getByLabel("帳號末五碼"), lease = page.getByLabel("租客"), amount = page.getByLabel("金額（必填）"), date = page.getByLabel("收到日期（必填）"), reference = page.getByLabel("備註（選填）");
  const submit = page.getByRole("button", { name: "儲存" }), retry = page.getByRole("button", { name: "再試一次" }), alert = page.getByRole("alert");
  const calls = () => page.evaluate(() => (window as unknown as Harness).calls);
  const result = (value: unknown) => page.evaluate(v => { (window as unknown as Harness).result = v; }, value);
  await cash.waitFor();
  assert.equal(await page.getByRole("radio").first().isChecked(), true);
  assert.equal(await cash.isChecked(), true);
  assert.equal(await last5.count(), 0);
  assert.equal(await date.inputValue(), "2026-12-05");
  await transfer.check(); assert.equal(await last5.getAttribute("required"), "");
  await lease.selectOption("b"); assert.equal(await last5.count(), 0);
  assert.equal(await page.getByText("待收 US$1,234.50").isVisible(), true);
  await lease.selectOption("a"); await cash.check(); assert.equal(await last5.count(), 0);
  assert.equal(await page.getByText("待收 NT$2,000").isVisible(), true);
  await amount.fill("500"); await date.fill("2026-12-04"); await reference.fill("note");
  await submit.click(); await alert.waitFor();
  assert.equal(await alert.textContent(), "金額超過待收金額。");
  const first = (await calls())[0];
  assert.equal(first.url, "/api/flows/recordPayment");
  assert.equal(first.method, "POST");
  assert.deepEqual(first.headers, { "content-type": "application/json" });
  assert.match(String(first.body.requestId), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual(first.body, { leaseId: "a", amountMajor: 500, paidOn: "2026-12-04", method: "cash", last5: "", reference: "note", requestId: first.body.requestId });
  for (const [value, line] of [
    [{ ok: false, error: "errors.last5" }, "請輸入五位數的帳號末五碼。"],
    [{ ok: false, error: "errors.amount" }, "請輸入金額和收到日期。"],
    [{ ok: false, error: "errors.forbidden" }, "你沒有權限記錄收到的錢。"],
    [{ ok: false, error: "errors.proxyOwnerConfirmRequired" }, "沒有存成功，請再試一次。已填的內容都還在。"],
    ["throw", UNKNOWN],
  ] as const) {
    const before = (await calls()).at(-1)!.body.requestId;
    await result(value); await retry.click(); await alert.waitFor();
    assert.equal(await alert.textContent(), line);
    const sent = (await calls()).at(-1)!.body;
    assert.deepEqual({ ...sent, requestId: "" }, { ...first.body, requestId: "" }, "every input is kept");
    // The previous answer was a refusal ({ok:false}: nothing recorded), so this try is a new request.
    assert.notEqual(sent.requestId, before);
    assert.equal(await amount.inputValue(), "500"); assert.equal(await date.inputValue(), "2026-12-04"); assert.equal(await reference.inputValue(), "note"); assert.equal(await cash.isChecked(), true);
  }
  // Uncertain failure (the previous call threw): the inputs freeze and 「再試一次」 replays the SAME payload and id, so a
  // save that landed is answered by the B-010 replay instead of recording twice (Codex astra review MAJOR 1/2).
  const uncertain = (await calls()).at(-1)!.body;
  assert.equal(await amount.isDisabled(), true, "frozen while the outcome is unknown");
  assert.equal(await lease.isDisabled(), true);
  await retry.click(); await alert.waitFor();
  assert.deepEqual((await calls()).at(-1)!.body, uncertain, "exact replay");
  // A generic refusal of the replay (e.g. a transient failure before the replay lookup) proves nothing: still frozen,
  // and the next 「再試一次」 replays the same payload and id again (Codex astra review r2).
  const sent = (await calls()).length;
  await result({ ok: false, error: "errors.generic" }); await retry.click();
  await page.waitForFunction(n => (window as unknown as Harness).calls.length === n + 1, sent);
  await page.getByRole("button", { name: "再試一次" }).waitFor();
  assert.deepEqual((await calls()).at(-1)!.body, uncertain);
  assert.equal(await amount.isDisabled(), true, "still frozen after a refusal that proves nothing");
  await result({ ok: false, error: "errors.forbidden" }); await retry.click(); await page.getByText("你沒有權限記錄收到的錢。").waitFor();
  assert.deepEqual((await calls()).at(-1)!.body, uncertain);
  assert.equal(await amount.isDisabled(), true);
  // A refusal raised after the replay lookup (amountTooHigh) proves the attempt never landed: released, new request next.
  await result({ ok: false, error: "errors.amountTooHigh" }); await retry.click();
  await page.getByText("金額超過待收金額。").waitFor();
  assert.deepEqual((await calls()).at(-1)!.body, uncertain);
  assert.equal(await amount.isDisabled(), false, "released after a definite answer");
  await amount.fill("600"); await submit.click(); await alert.waitFor();
  assert.notEqual((await calls()).at(-1)!.body.requestId, uncertain.requestId);
  assert.equal((await calls()).at(-1)!.body.amountMajor, 600);
  await amount.fill("500");
  await lease.selectOption("b");
  await lease.selectOption("a");
  await result({ ok: true });
  await submit.click();
  await page.getByText("部分已繳", { exact: true }).waitFor();
  assert.equal(await page.getByText("已記下此筆款項。").isVisible(), true, "the save is confirmed on the partial done state too");
  assert.equal(await page.locator('[data-manager-status="部分已繳"]').count(), 1);
  assert.equal(await page.getByText("已繳 NT$800・還差 NT$1,500").isVisible(), true);
  const second = (await calls()).at(-1)?.body.requestId;
  assert.notEqual(second, first.body.requestId);
  await page.getByRole("button", { name: "再記一筆" }).click();
  assert.equal(await amount.inputValue(), "");
  assert.equal(await reference.inputValue(), "");
  assert.equal(await cash.isChecked(), true);
  await amount.fill("2000"); await submit.click();
  await page.getByText("已記下此筆款項。").waitFor();
  assert.notEqual((await calls()).at(-1)?.body.requestId, second);
  assert.equal(await page.getByRole("link", { name: "返回" }).getAttribute("href"), "/m");
  assert.equal(await page.evaluate(() => (window as unknown as Harness).refreshes), 2);
  // USD cents (astra MINOR 3): 1234.5 is sent as is; the done state uses minor units.
  await page.getByRole("button", { name: "再記一筆" }).click();
  await lease.selectOption("b"); await amount.fill("1234.5"); await submit.click();
  await page.getByText("已記下此筆款項。").waitFor();
  assert.equal((await calls()).at(-1)?.body.amountMajor, 1234.5);
});

test("Gemini review: an unreadable or 5xx answer is uncertain; the done view and 再記一筆 survive the refreshed list; option labels", { timeout: 120000 }, async t => {
  // The page re-renders the SAME form with the refreshed choices (router.refresh → window.next), as the server page does.
  const page = await mount(t, `import React,{useState} from 'react'; import {createRoot} from 'react-dom/client';
    import {RecordMoneyForm} from './src/components/v3/m/record-money/form';
    window.calls=[];window.refreshes=0;window.uuidCount=0;window.result={ok:true};
    crypto.randomUUID=()=> '00000000-0000-4000-8000-'+String(++window.uuidCount).padStart(12,'0');
    ${FETCH_STUB}
    const a={leaseId:'a',tenant:'$&甲',spaceLabel:'101',propertyName:'測試物件',currency:'TWD',balanceMinor:100000,paidMinor:0};
    const b={leaseId:'b',tenant:'',spaceLabel:'102',propertyName:'測試物件',currency:'USD',balanceMinor:123450,paidMinor:0};
    function App(){const [choices,setChoices]=useState([a,b]);window.onRefresh=()=>setChoices(window.next??choices);
      return <RecordMoneyForm choices={choices} today="2026-12-05" initialLeaseId="a" cancelHref="/m/payments" endpoint="/api/flows/recordPayment"/>}
    createRoot(document.getElementById('root')).render(<App/>);`);
  const w = (fn: (h: Harness) => void) => page.evaluate(`(${fn.toString()})(window)`);
  const lease = page.getByLabel("租客"), amount = page.getByLabel("金額（必填）");
  const submit = page.getByRole("button", { name: "儲存" }), retry = page.getByRole("button", { name: "再試一次" });
  const calls = () => page.evaluate(() => (window as unknown as Harness).calls);
  await lease.waitFor();
  // NIT 6: a `$&` in a name is literal; a lease with no tenant name has no leading 「・」.
  assert.deepEqual(await lease.locator("option").allTextContents(), ["$&甲・101・測試物件", "102・測試物件"]);

  // MINOR 3: a 502, a null body and a non-JSON body each prove nothing → frozen, exact replay of the same id.
  await amount.fill("1000");
  await w(h => { h.httpStatus = 502; h.result = { ok: false, error: "errors.generic" }; });
  await submit.click(); await retry.waitFor();
  const attempt = (await calls()).at(-1)!.body;
  assert.equal(await amount.isDisabled(), true, "a 5xx is uncertain");
  for (const [status, result] of [[200, null], [200, "badjson"], [200, { ok: "yes" }]] as const) {
    const n = (await calls()).length;
    await page.evaluate(([s, r]) => { (window as unknown as Harness).httpStatus = s as number; (window as unknown as Harness).result = r; }, [status, result]);
    await retry.click();
    await page.waitForFunction(k => (window as unknown as Harness).calls.length === k + 1, n);
    await retry.waitFor();
    assert.deepEqual((await calls()).at(-1)!.body, attempt, `exact replay after ${JSON.stringify(result)}`);
    assert.equal(await amount.isDisabled(), true);
  }

  // MAJOR 2: paying lease a in full removes it from the refreshed list; 再記一筆 moves to the remaining lease.
  await w(h => { h.httpStatus = undefined; h.result = { ok: true }; h.next = [{ leaseId: "b", tenant: "", spaceLabel: "102", propertyName: "測試物件", currency: "USD", balanceMinor: 123450, paidMinor: 0 }]; });
  await retry.click();
  await page.getByText("已記下此筆款項。").waitFor();
  assert.deepEqual((await calls()).at(-1)!.body, attempt, "the replay that finally answers is the same attempt");
  await page.getByRole("button", { name: "再記一筆" }).click();
  assert.equal(await lease.inputValue(), "b");
  assert.equal(await page.getByText("待收 US$1,234.50").isVisible(), true);
  await amount.fill("1234.5");
  assert.equal(await submit.isDisabled(), false, "儲存 is not stuck on the vanished lease");

  // MAJOR 1: paying off the LAST owing lease empties the list; the confirmation and 「返回」 stay.
  await w(h => { h.next = []; });
  await submit.click();
  await page.getByText("已記下此筆款項。").waitFor();
  assert.equal((await calls()).at(-1)!.body.leaseId, "b");
  assert.equal(await page.getByRole("link", { name: "返回" }).getAttribute("href"), "/m/payments");
  assert.equal(await page.evaluate(() => (window as unknown as Harness).refreshes), 2);
  await page.getByRole("button", { name: "再記一筆" }).click();
  assert.equal(await page.getByTestId("record-money-empty").textContent(), "目前沒有待收的租約。");
});

test("MGT-200-AC1: the note under 收到日期 follows the lease and the date, never blocks, and the saved month is the real one", { timeout: 120000 }, async t => {
  const page = await mount(t, `import React from 'react'; import {createRoot} from 'react-dom/client';
    import {RecordMoneyForm} from './src/components/v3/m/record-money/form';
    window.calls=[];window.refreshes=0;window.months={'a2026-11-30':'2026-12','a2026-10-31':'wait','a2026-09-30':'fail','a2026-08-31':'refused'};window.result={ok:true,result:{reportMonth:'2027-01'}};
    ${FETCH_STUB}
    const choices=[{leaseId:'a',tenant:'甲',spaceLabel:'101',propertyName:'測試物件',currency:'TWD',balanceMinor:200000,paidMinor:0},{leaseId:'b',tenant:'乙',spaceLabel:'102',propertyName:'測試物件',currency:'TWD',balanceMinor:200000,paidMinor:0}];
    createRoot(document.getElementById('root')).render(<RecordMoneyForm choices={choices} today="2026-12-05" initialLeaseId="a" cancelHref="/m" endpoint="/api/flows/recordPayment"/>);`);
  const date = page.getByLabel("收到日期（必填）"), lease = page.getByLabel("租客"), note = page.getByTestId("payment-month-note");
  const asked = (n: number) => page.waitForFunction(k => (window as unknown as { asked: unknown[] }).asked.length === k, n);
  await date.waitFor(); await asked(1);
  assert.equal(await note.count(), 0, "an open month says nothing");
  await date.fill("2026-11-30"); await note.waitFor();
  assert.equal(await note.textContent(), "11 月的屋主報表不會再變動。請照實填寫日期，此筆款項會計入 12 月的報表。");
  assert.equal(await page.getByRole("alert").count(), 0, "a note, not an error");
  // Another lease, a slow answer that arrives after the date changed, no connection and a refusal: nothing is said.
  await lease.selectOption("b"); await asked(3); assert.equal(await note.count(), 0);
  await lease.selectOption("a"); await note.waitFor();
  await date.fill("2026-10-31"); await asked(5); assert.equal(await note.count(), 0);
  for (const [day, n] of [["2026-09-30", 6], ["2026-08-31", 7]] as const) { await date.fill(day); await asked(n); }
  await page.evaluate(() => (window as unknown as { answer: () => void }).answer());
  await page.waitForTimeout(50); assert.equal(await note.count(), 0);
  await date.fill("2026-11-30"); await note.waitFor();
  await page.getByLabel("金額（必填）").fill("2000"); await page.getByRole("button", { name: "儲存" }).click();
  // December was issued in the meantime: the saved payment counts in January, and both months show their year.
  assert.equal(await page.getByTestId("payment-month-saved").textContent(), "2026 年 11 月的屋主報表不會再變動，此筆款項因此計入 2027 年 1 月的報表。");
});

test("MGT-200-AC7: before the owner's first report the note names that report, for a payment and for an expense", { timeout: 120000 }, async t => {
  const page = await mount(t, `import React from 'react'; import {createRoot} from 'react-dom/client';
    import {RecordMoneyForm} from './src/components/v3/m/record-money/form'; import {ExpenseForm} from './src/components/expense-form';
    window.calls=[];window.refreshes=0;window.months={'a2026-11-28':'2026-12','p2026-11-28':'2027-01'};window.starts={'a2026-11-28':'2026-12','p2026-11-28':'2026-12'};
    window.result={ok:true,result:{reportMonth:'2026-12',reportStart:'2026-12'}};
    ${FETCH_STUB}
    const choices=[{leaseId:'a',tenant:'甲',spaceLabel:'101',propertyName:'測試物件',currency:'TWD',balanceMinor:200000,paidMinor:0}];
    const defaults={propertyId:'p',unitId:'',category:'repair',amount:'',incurredOn:'2026-12-22',vendorName:'',note:''};
    createRoot(document.getElementById('root')).render(<><section id="money"><RecordMoneyForm choices={choices} today="2026-12-22" initialLeaseId="a" cancelHref="/m" endpoint="/api/flows/recordPayment"/></section>
      <section id="expense"><ExpenseForm action={()=>{}} properties={[{id:'p',name:'測試物件'}]} units={[]} vendors={[]} categories={[]} defaults={defaults} lockFinancial={false} submitLabel="儲存支出" locale="zh-TW"/></section></>);`);
  const money = page.locator("#money"), expense = page.locator("#expense");
  await money.getByLabel("收到日期（必填）").fill("2026-11-28");
  assert.equal(await money.getByTestId("payment-month-note").textContent(), "此屋主的報表從 12 月開始。請照實填寫日期，此筆款項會計入 12 月的報表。");
  assert.equal(await expense.getByTestId("payment-month-note").count(), 0);
  await expense.getByTestId("expense-date").fill("2026-11-28");
  assert.equal(await expense.getByTestId("payment-month-note").textContent(), "此屋主的報表從 2026 年 12 月開始，且 2026 年 12 月的報表不會再變動。請照實填寫日期，此筆支出會計入 2027 年 1 月的報表。");
  await money.getByLabel("金額（必填）").fill("2000"); await money.getByRole("button", { name: "儲存" }).click();
  assert.equal(await page.getByTestId("payment-month-saved").textContent(), "此屋主的報表從 12 月開始，此筆款項因此計入 12 月的報表。");
});

test("MGT-198-AC7: the same Taipower bill once more: the warning comes before saving, another one is saved once, and without an answer nothing is saved, in both designs", { timeout: 240000 }, async t => { for (const [file, form] of [["expense-form", "ExpenseForm"], ["v4/expense-form", "ExpenseFormV4"]]) {
  const open = () => mount(t, `import React from 'react'; import {createRoot} from 'react-dom/client';
    import {${form}} from './src/components/${file}';
    window.saved=[];window.checks=[];
    const defaults={propertyId:'p',unitId:'',category:'utility',amount:'',incurredOn:'2026-12-22',vendorName:'',note:''};
    const ask=async f=>{window.checks.push(f.get('note'));if(f.get('note')==='慢')await new Promise(done=>{window.answer=done});if(f.get('note')==='offline')throw new Error('offline');return f.get('note').includes('台電')?'WARNING':null;};
    createRoot(document.getElementById('root')).render(<${form} action={f=>{window.saved.push(f.get('note'))}} check={{ask,leave:<a href="/m/expenses">不記入</a>}} properties={[{id:'p',name:'測試物件'}]} units={[]} vendors={[]} categories={[{value:'utility',label:'水電'}]} defaults={defaults} lockFinancial={false} submitLabel="儲存支出" locale="zh-TW"/>);`);
  const page = await open(), save = page.getByTestId("expense-save"), warning = page.getByTestId("same-bill");
  const saved = (of = page) => of.evaluate(() => (window as unknown as { saved: string[] }).saved);
  const write = async (note: string) => { await page.getByTestId("expense-amount").fill("6400"); await page.getByTestId("expense-note").fill(note); };
  await write("台電 11-12 月"); await save.click(); await warning.waitFor();
  assert.match((await warning.textContent())!, /WARNING.*不記入.*這是另一筆，仍要記入/);
  assert.deepEqual(await saved(), []);
  assert.equal(await save.isVisible(), false, "one way to save it, and it says what it does");
  await page.getByTestId("expense-note").fill("台電"); assert.equal(await warning.count(), 0, "changed: asked again");
  await save.click(); await warning.waitFor(); await page.getByTestId("same-bill-keep").click();
  await page.waitForFunction(() => (window as unknown as { saved: string[] }).saved.length === 1);
  assert.deepEqual(await saved(), ["台電"]);
  // Changed while the answer is on its way: asked again about what is there now.
  const slow = await open(); await slow.getByTestId("expense-amount").fill("6400"); await slow.getByTestId("expense-note").fill("慢"); await slow.getByTestId("expense-save").click();
  await slow.waitForFunction(() => "answer" in window); await slow.getByTestId("expense-note").fill("台電"); await slow.evaluate(() => (window as unknown as { answer: () => void }).answer());
  await slow.getByTestId("same-bill").waitFor(); assert.deepEqual([await saved(slow), await slow.evaluate(() => (window as unknown as { checks: string[] }).checks)], [[], ["慢", "台電"]]);
  assert.equal(await slow.evaluate(() => document.activeElement?.textContent), "WARNING");
  for (const note of ["清潔", "offline"]) {
    const fresh = await open(), answered = note === "清潔";
    await fresh.getByTestId("expense-amount").fill("6400"); await fresh.getByTestId("expense-note").fill(note); await fresh.getByTestId("expense-save").click();
    const problem = fresh.getByTestId("expense-problem"); await problem.waitFor(); // Also after the saving: the action here gives no answer.
    if (!answered) assert.equal(await problem.textContent(), makeT("zh-TW")("i_generic"));
    assert.deepEqual([await saved(fresh), await fresh.getByTestId("same-bill").count(), await fresh.getByTestId("expense-note").inputValue()], [answered ? [note] : [], 0, note]);
  }
  if (form === "ExpenseForm") continue;
  // 4.0 says at the field what the server would refuse, before asking or saving, and nothing typed is lost.
  const wrong = await open(), amount = wrong.getByTestId("expense-amount"), said = wrong.getByTestId("expense-amount-error");
  await wrong.getByTestId("expense-note").fill("清潔");
  for (const value of ["0", "10,000,001", "1.234"]) {
    await amount.fill(value); await wrong.getByTestId("expense-save").click(); await said.waitFor();
    assert.equal(await said.textContent(), "請輸入大於 0、且不超過 10,000,000 的金額。");
    assert.equal(await amount.evaluate(e => document.activeElement === e && document.getElementById(e.getAttribute("aria-describedby")!)!.dataset.testid), "expense-amount-error");
    assert.deepEqual([await saved(wrong), await wrong.evaluate(() => (window as unknown as { checks: string[] }).checks), await wrong.getByTestId("expense-note").inputValue()], [[], [], "清潔"]);
  }
  await amount.fill("1,200"); assert.equal(await said.count(), 0); await wrong.getByTestId("expense-save").click();
  await wrong.waitForFunction(() => (window as unknown as { saved: string[] }).saved.length === 1);
} });

test("修改支出: the form sends the figures it was opened with, and shows the present ones once they are others", { timeout: 120000 }, async t => {
  const page = await mount(t, `import React from 'react'; import {createRoot} from 'react-dom/client';
    import {ExpenseForm} from './src/components/expense-form';
    window.saved=[];
    const root=createRoot(document.getElementById('root'));
    window.show=(amount,note)=>root.render(<ExpenseForm action={f=>{window.saved.push([f.get('seen'),f.get('amount'),f.get('note')])}} properties={[{id:'p',name:'測試物件'}]} units={[]} vendors={[]} categories={[{value:'repair',label:'維修'}]} lockFinancial={false} submitLabel="儲存" locale="zh-TW"
      defaults={{id:'e',propertyId:'p',unitId:'',category:'repair',amount,incurredOn:'2026-12-22',vendorName:'',note}}/>);
    window.show('1000','A');`);
  const show = (amount: string, note: string) => page.evaluate(([a, n]) => (window as unknown as { show: (a: string, n: string) => void }).show(a, n), [amount, note]);
  const saved = async (count: number) => { await page.waitForFunction(n => (window as unknown as { saved: unknown[] }).saved.length === n, count); return page.evaluate(() => (window as unknown as { saved: unknown[] }).saved.at(-1)); };
  const amount = page.getByTestId("expense-amount"), note = page.getByTestId("expense-note");
  await amount.fill("1200"); await note.fill("B");
  await show("1000", "A"); assert.deepEqual([await amount.inputValue(), await note.inputValue()], ["1200", "B"], "nothing changed: what was typed stays");
  await page.getByTestId("expense-save").click(); assert.deepEqual(await saved(1), ["p||repair|100000|2026-12-22", "1200", "B"]);
  await show("1500", "A"); await page.waitForFunction(() => document.querySelector<HTMLInputElement>("[data-testid=expense-amount]")!.value === "1500");
  await page.getByTestId("expense-save").click(); assert.deepEqual(await saved(2), ["p||repair|150000|2026-12-22", "1500", "A"]);
});

for (const [design, from, name] of [["3.0", "./src/components/v3/m/record-money/form", "RecordMoneyForm"], ["4.0", "./src/components/v4/record-money", "RecordMoneyFormV4"]]) {
  test(`MGT-169-AC6: ${design} says that nobody is set to keep the deposit, in the words of the page with the payments, and the form stays open`, { timeout: 120000 }, async t => {
    const page = await mount(t, `import React from 'react'; import {createRoot} from 'react-dom/client';
      import {${name} as Form} from '${from}';
      window.calls=[];window.refreshes=0;window.result={ok:false,error:'errors.firstBillCustodianMissing'};
      ${FETCH_STUB}
      createRoot(document.getElementById('root')).render(<Form choices={[{leaseId:'a',tenant:'甲',spaceLabel:'101',propertyName:'測試物件',currency:'TWD',balanceMinor:2400000,paidMinor:1200000}]} today="2026-12-05" initialLeaseId="a" cancelHref="/m" endpoint="/api/flows/recordPayment"/>);`);
    const amount = page.getByLabel("金額（必填）"), save = page.getByRole("button", { name: "儲存" }), alert = page.getByRole("alert");
    const calls = () => page.evaluate(() => (window as unknown as Harness).calls);
    await amount.fill("24000"); await save.click(); await alert.waitFor();
    assert.equal(await alert.textContent(), makeT("zh-TW")("i_first_bill_custodian_missing"));
    assert.deepEqual([await amount.inputValue(), await amount.isDisabled(), await save.count()], ["24000", false, 1]);
    // No answer, then this refusal for exactly the same request: nothing was recorded, so the fields open again.
    const answer = (value: unknown) => page.evaluate(v => { (window as unknown as Harness).result = v; }, value);
    await answer("throw"); await save.click(); await page.getByText(UNKNOWN).waitFor(); assert.equal(await amount.isDisabled(), true);
    await answer({ ok: false, error: "errors.firstBillCustodianMissing" }); await page.getByRole("button", { name: "再試一次" }).click();
    await page.getByText(makeT("zh-TW")("i_first_bill_custodian_missing")).waitFor(); assert.equal(await amount.isDisabled(), false);
    // After an admin has set it: the same amount, as a new request.
    await answer({ ok: true }); await save.click(); await page.getByText("已記下此筆款項。").waitFor();
    const [refused, lost, again, saved] = await calls();
    assert.deepEqual(again.body, lost.body); assert.equal(saved.body.amountMajor, 24000);
    assert.equal(new Set([refused, lost, saved].map(call => call.body.requestId)).size, 3);
  });
}

for (const [design, from, name] of [["3.0", "./src/components/v3/m/record-money/form", "RecordMoneyForm"], ["4.0", "./src/components/v4/record-money", "RecordMoneyFormV4"]]) {
  test(`${design}: while it isn't known whether the payment was saved, the same request is sent again, what was typed stays, and the page says so`, { timeout: 120000 }, async t => {
    const page = await mount(t, `import React from 'react'; import {createRoot} from 'react-dom/client';
      import {${name} as Form} from '${from}';
      window.calls=[];window.refreshes=0;
      ${FETCH_STUB}
      createRoot(document.getElementById('root')).render(<Form choices={[{leaseId:'a',tenant:'甲',spaceLabel:'101',propertyName:'測試物件',currency:'TWD',balanceMinor:9000000,paidMinor:0}]} today="2026-12-05" initialLeaseId="a" cancelHref="/m" endpoint="/api/flows/recordPayment"/>);`);
    const amount = page.getByLabel("金額（必填）"), day = page.locator("input[type=date]"), note = page.getByLabel("備註（選填）"), save = page.getByRole("button", { name: "儲存" }), retry = page.getByRole("button", { name: "再試一次" });
    const calls = () => page.evaluate(() => (window as unknown as Harness).calls);
    const press = async (button: typeof save, status: number | undefined, value: unknown) => {
      const before = (await calls()).length;
      await page.evaluate(([s, r]) => { const w = window as unknown as Harness; w.httpStatus = s as number | undefined; w.result = r; }, [status, value]);
      await button.click(); await page.waitForFunction(n => (window as unknown as Harness).calls.length === n + 1, before);
      return (await calls()).at(-1)!.body;
    };
    const generic = { ok: false, error: "errors.generic" };
    let last: unknown;
    // The first answer: the route's general error (also when COMMIT was done and its answer got lost), a 5xx, none, another shape, a key that isn't ours.
    for (const [status, value] of [[400, generic], [502, generic], [undefined, "throw"], [400, null], [400, "badjson"], [400, { error: "errors.amount" }], [400, { ok: false, error: "unknown" }], [422, { ok: false, error: "errors.amount" }]] as const) {
      const hint = JSON.stringify([status, value]);
      await amount.fill("300"); await day.fill("2026-12-03"); await note.fill("note");
      const first = await press(save, status, value); await page.getByText(UNKNOWN).waitFor();
      assert.notEqual(first.requestId, last, hint); last = first.requestId;
      // Which payment it was: its amount and its date, as typed, to be read and not to be changed.
      assert.deepEqual([await amount.inputValue(), await day.inputValue(), await note.inputValue()], ["300", "2026-12-03", "note"], hint);
      for (const field of [amount, day]) assert.deepEqual([await field.isVisible(), await field.isDisabled()], [true, true], hint);
      assert.equal(await page.getByRole("alert").count(), 1, hint);
      // Again without knowing, then a refusal that says nothing about the first try and has no sentence of its own here.
      for (const more of [generic, { ok: false, error: "errors.monthClosed" }]) {
        assert.deepEqual(await press(retry, 400, more), first, hint); await page.getByText(UNKNOWN).waitFor(); await retry.waitFor();
        assert.equal(await amount.isDisabled(), true, hint);
      }
      // The answer comes: this one payment is there.
      assert.deepEqual(await press(retry, undefined, { ok: true }), first, hint);
      await page.getByText("已記下此筆款項。").waitFor(); await page.getByRole("button", { name: "再記一筆" }).click();
    }
    // A clear refusal: nothing was saved, the fields stay open with what was typed, and the corrected try is a new request.
    await amount.fill("99999"); const refused = await press(save, 400, { ok: false, error: "errors.amountTooHigh" }); await page.getByText("金額超過待收金額。").waitFor();
    assert.deepEqual([await amount.inputValue(), await amount.isDisabled()], ["99999", false]);
    await amount.fill("300"); assert.notEqual((await press(save, undefined, { ok: true })).requestId, refused.requestId); await page.getByText("已記下此筆款項。").waitFor();
    // 「取消」 instead of another try: the page it came from is loaded from the server, not shown as the browser kept it, so a payment that was saved after all is in its list.
    await page.getByRole("button", { name: "再記一筆" }).click(); await amount.fill("300"); await press(save, 400, generic); await page.getByText(UNKNOWN).waitFor();
    const cancel = page.getByRole("link", { name: "取消" }); assert.equal(await cancel.getAttribute("data-client-link"), null);
    const [asked] = await Promise.all([page.waitForRequest("http://127.0.0.1/m", { timeout: 10_000 }), cancel.click()]);
    assert.deepEqual([asked.isNavigationRequest(), asked.resourceType()], [true, "document"]);
  });
}
