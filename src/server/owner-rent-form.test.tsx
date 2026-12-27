import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import ts from "typescript";
import type { OwnerRecordMoneyChoice, RecordMoneyChoice } from "./b074-record-money";
import { ownStatusCopy } from "../i18n/lanes/brand-v3-own-status";
import { payConfirmCopy } from "../i18n/lanes/brand-v3-pay-confirm";

const id = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const ordinary: RecordMoneyChoice = { leaseId: id(1), tenant: "甲", spaceLabel: "1F", propertyName: "公寓", currency: "TWD", balanceMinor: 6000000, paidMinor: 0 };
const direct: OwnerRecordMoneyChoice = { ...ordinary, leaseId: id(2), tenant: "乙", ownerName: "林先生", ownerContactId: id(3),
  payeeBankAccountId: id(4), beforeDepositMinor: 2000000, depositMinor: 4000000, custodian: "company", depositByHand: false, position: 0 };
const proxy = ownStatusCopy("zh-TW"), confirm = payConfirmCopy("zh-TW").proxyConfirm;
const router = { refresh() {} };
const html = (tree: React.ReactNode) => renderToStaticMarkup(<AppRouterContext.Provider value={router as never}>{tree}</AppRouterContext.Provider>);

// Exercise the page and both forms with local replies. Keep the form's hook slots across events, without mounting a browser.
function load<T>(file: string, stubs: Record<string, unknown>, post?: unknown): T {
  const real = createRequire(`${process.cwd()}/${file}`), exports = {};
  const code = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
  } }).outputText;
  new Function("require", "exports", "fetch", code)((name: string) => stubs[name] ?? real(name), exports, post);
  return exports as T;
}
type Element = React.ReactElement<Record<string, unknown>>;
function elements(tree: unknown): Element[] {
  if (Array.isArray(tree)) return tree.flatMap(elements);
  return React.isValidElement<Record<string, unknown>>(tree) ? [tree, ...elements(tree.props.children)] : [];
}
function invoke(el: Element, key: string, event?: unknown) {
  const action = el.props[key];
  assert.ok(typeof action === "function", key);
  return action(event);
}

function form(v4: boolean, choice: OwnerRecordMoneyChoice | RecordMoneyChoice = direct) {
  const slots: unknown[] = [], calls: Record<string, unknown>[] = [], answers: unknown[] = [];
  let cursor = 0;
  const state = (initial: unknown) => {
    const i = cursor++;
    if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial;
    return [slots[i], (next: unknown) => { slots[i] = typeof next === "function" ? next(slots[i]) : next; }];
  };
  const hooks = { ...React, useState: state, useRef: (value: unknown) => state({ current: value })[0], useEffect() {}, useId: () => "form" };
  const actions = { recordingQuestionAction: async () => ({ shown: "shown", rows: [], ask: "同一筆？" }) };
  const waiting = load("src/components/waiting-reports.tsx", { "@/server/recording-question-actions": actions });
  const stubs = { react: hooks, "next/navigation": { useRouter: () => router }, "../../../../server/recording-question-actions": actions,
    "../../../waiting-reports": waiting, "../waiting-reports": waiting };
  const post = async (url: string, { body }: { body: string }) => {
    calls.push({ url, ...JSON.parse(body) });
    const next = answers.shift() as { ok: boolean } | undefined;
    if (!next) throw Error("lost answer");
    return { status: next.ok ? 200 : 400, json: async () => next };
  };
  const old = load<typeof import("../components/v3/m/record-money/form")>("src/components/v3/m/record-money/form.tsx", stubs, post);
  const Form = v4 ? load<typeof import("../components/v4/record-money")>("src/components/v4/record-money.tsx",
    { ...stubs, "../v3/m/record-money/form": old }).RecordMoneyFormV4 : old.RecordMoneyForm;
  const render = () => {
    cursor = 0;
    return Form({ choices: [choice], today: "2026-01-06", cancelHref: "/m", endpoint: "/save" });
  };
  const find = (type: string, matches: (p: Element["props"]) => boolean = () => true) => {
    const el = elements(render()).find(e => e.type === type && matches(e.props));
    assert.ok(el, type);
    return el;
  };
  const change = (el: Element, value: string) => invoke(el, "onChange", { target: { value } });
  const button = (label: string) => {
    const review = elements(render()).find(e => e.type === old.OwnerReview);
    assert.ok(review);
    const tree = old.OwnerReview(review.props as React.ComponentProps<typeof old.OwnerReview>);
    const el = elements(tree).find(e => e.type === "button" && e.props.children === label);
    assert.ok(el, label);
    return el;
  };
  const answerOther = () => {
    const question = elements(render()).find(el => el.props.onOther);
    assert.ok(question);
    invoke(question, "onOther");
  };
  return {
    calls, answers, button, answerOther, show: () => html(render()), refresh: (next: OwnerRecordMoneyChoice) => { choice = next; },
    amount: (value: string) => change(find("input", p => p.type === "number"), value),
    day: (value: string) => change(find("input", p => p.type === "date"), value),
    note: (value: string) => change(find("textarea"), value),
    transfer: () => change(v4 ? find("select", p => p.value === "cash") : find("input", p => p.type === "radio" && !p.checked), "bank_transfer"),
    digits: (value: string) => change(find("input", p => p.inputMode === "numeric"), value),
    submit: () => invoke(find("form"), "onSubmit", { preventDefault() {} }),
    click: (label: string) => invoke(button(label), "onClick"),
  };
}

test("MGT-244-AC9: the 390px sheet styles pin the review actions", () => {
  const drawer = readFileSync("public/brand/v3/ops-drawer.css", "utf8");
  const sheet = readFileSync("public/brand/v4/components.css", "utf8");
  const staff = readFileSync("public/brand/v4/shell.css", "utf8");
  assert.match(drawer, /@media \(max-width:50em\)[\s\S]*?\.v3-ops-layer\s*\{[^}]*align-items:flex-end[\s\S]*?\.v3-ops-drawer-foot\s*\{[^}]*position:sticky;\s*bottom:0/);
  assert.match(sheet, /@media \(max-width:760px\)[^{]*\{[^{]*\.b4-dlg\s*\{[^}]*margin:auto 0 0/);
  assert.match(staff, /\.b4-record \.b4-pn \.b4-record-end\s*\{[^}]*position:sticky;\s*bottom:0/);
});

for (const v4 of [false, true]) {
  const design = v4 ? "4.0" : "3.0";
  test(`MGT-244-AC1/9 ${design}: owner alone is ready, both lists use the positions from the reader`, async () => {
    const capture = (props: { choices: RecordMoneyChoice[]; initialLeaseId: string }) => <p>{props.choices.map(row => row.tenant).join()} {props.initialLeaseId}</p>;
    const choices: RecordMoneyChoice[] = [], ownerChoices = [direct];
    const page = load<{ default: (p: object, session: object) => Promise<React.ReactNode> }>("src/app/m/payments/record/page.tsx", {
      "@/components/v3/m/record-money/form": { RecordMoneyForm: capture },
      "@/components/v4/record-money": { RecordMoneyFormV4: capture, RecordMoneyFrameV4: ({ state, children }: { state: string; children: React.ReactNode }) => <div data-state={state}>{children}</div> },
      "@/server/b074-record-money": { recordMoneyBackHref: () => "/m", recordMoneyChoices: async () => ({ state: "ready", choices, ownerChoices }) },
      "@/server/b074-quick-action-access": {}, "@/server/brand-v3": {}, "@/server/brand-v4": { pageBrandV4: async () => v4 },
      "@/server/paid-date": { companyToday: async () => "2026-01-06" }, "@/server/page-flag-gate": { withPageFlagGate: (_: unknown, fn: unknown) => fn },
      "@/server/repair-rules": { isUuid: () => true }, "@/server/open-topups": { openTopups: async () => ({ state: "ready", rows: [] }) },
      "@/components/v3/m/money/open-topups": {},
    });
    const show = async () => html(await page.default({ searchParams: Promise.resolve({ lease: direct.leaseId }) }, { locale: "zh-TW", orgId: id(8) }));
    const only = await show();
    assert.match(only, /data-state="ready"/);
    assert.ok(only.includes("乙 " + direct.leaseId));
    choices.push({ ...ordinary, ended: true });
    ownerChoices.push({ ...direct, leaseId: id(5), spaceLabel: "2F", tenant: "丙", position: 2 });
    assert.ok((await show()).includes("乙,甲,丙"));
  });

  test(`MGT-244-AC2/3/7 ${design}: validate, review, cancel, stale payee, lost answer and exact replay`, async () => {
    const f = form(v4);
    assert.match(f.show(), /此份租約的款項直接匯給屋主（林先生）。請填寫屋主實際收到的金額和日期。/);
    assert.match(f.show(), />下一步</);
    assert.doesNotMatch(f.show(), />儲存<|不通過/);
    f.amount("60001"); await f.submit(); assert.match(f.show(), /金額超過待收金額/);
    f.amount("20000"); f.day("2026-01-07"); await f.submit(); assert.match(f.show(), /收到日期不能晚於今天/);
    f.transfer(); f.day("2026-01-03"); f.note("一月"); f.amount("20000"); f.digits("1234");
    await f.submit(); assert.match(f.show(), /請輸入五位數/);
    f.digits(""); await f.submit();
    const view = f.show();
    assert.match(view, v4 ? /<dialog[^>]*class="b4-dlg"/ : /class="v3-ops-drawer" role="dialog"/);
    assert.match(view, v4 ? /class="b4-record-end"><button type="button" class="b4-btn pri"[^>]*>代為確認/ : /class="v3-ops-drawer-foot"><button[^>]*>代為確認/);
    assert.ok(view.includes(proxy.proxyTitle + "．乙") && view.includes(proxy.proxyNote));
    assert.doesNotMatch(view, /00000000-0000-4000-8000-00000000000[34]/);
    for (const text of ["屋主", "林先生", "金額", "NT$20,000", "收到日期", "2026-01-03", "方式", "轉帳", "帳號末五碼", "未提供", "備註", "一月"])
      assert.ok(view.includes(`>${text}</`), text);
    assert.match(view, /請先向屋主確認已收到此筆款項，再按「代為確認」。/);
    assert.doesNotMatch(view, /不通過/);
    let stopped = 0;
    for (const repeat of [true, false]) invoke(f.button(confirm), "onKeyDown", { repeat, preventDefault: () => { stopped++; } });
    assert.equal(stopped, 1, "only a held key is stopped");
    await f.click("取消"); assert.equal(f.calls.length, 0);
    assert.doesNotMatch(f.show(), /role="dialog"|<dialog/);
    f.digits("01234"); await f.submit(); assert.match(f.show(), />01234</);
    f.refresh({ ...direct, payeeBankAccountId: id(9) });
    f.answers.push({ ok: false, error: "errors.proxyCollectorChanged" });
    await f.click(confirm);
    assert.equal(f.calls[0].proxyPayeeBankAccountId, id(4));
    assert.match(f.show(), /此筆已有變動，請重新整理後查看。/);
    assert.equal(f.button(confirm).props.disabled, true);
    await f.click("取消"); await f.submit();
    const press = f.button(confirm);
    await Promise.all([invoke(press, "onClick"), invoke(press, "onClick")]);
    assert.equal(f.calls.length, 2);
    const attempt = f.calls[1];
    assert.deepEqual(attempt, { url: "/save", leaseId: direct.leaseId, paidOn: "2026-01-03", method: "bank_transfer", last5: "01234",
      amountMajor: 20000, reference: "一月", requestId: attempt.requestId, proxyOwnerConfirmed: true, proxyOwnerContactId: id(3), proxyPayeeBankAccountId: id(9) });
    assert.notEqual(attempt.requestId, f.calls[0].requestId);
    assert.match(f.show(), /<fieldset[^>]*disabled/);
    f.answers.push({ ok: false, error: "errors.generic" }, { ok: true, result: { reportMonth: "2026-02" } });
    await f.click("再試一次"); await f.click("再試一次");
    assert.deepEqual(f.calls.slice(2), [attempt, attempt]);
    assert.ok(f.show().includes(proxy.proxyDone.replace("{屋主}", "林先生")));
    assert.match(f.show(), /還差 NT\$40,000/); assert.match(f.show(), /計入 2 月的報表/);
  });

  test(`MGT-244-AC4 ${design}: only the part reaching a deposit, for either custodian`, async () => {
    for (const depositByHand of [false, true]) for (const custodian of ["company", "owner", null] as const) {
      const f = form(v4, { ...direct, custodian, depositByHand, balanceMinor: 7000000 });
      for (const [amount, part] of [["19999", ""], ["20000", ""], ["20001", "1"], ["60000", "40,000"], ["61000", "40,000"]]) {
        f.amount(amount); await f.submit();
        const view = f.show();
        if (!part || !custodian) assert.doesNotMatch(view, /押金/);
        else {
          const line = `此筆含押金 NT$${part}，` + (depositByHand ? "系統不會自動記錄。完成後，請到此份租約的「押金」查看，尚未記錄時，請按「記錄收到押金」。"
            : `將記為由${custodian === "owner" ? "屋主" : "公司"}保管。`);
          assert.equal(view.includes("將記為由"), !depositByHand);
          assert.ok(view.includes(line) && view.indexOf(line) < view.indexOf("請先向屋主"));
          assert.equal(view.includes("如押金也匯給屋主，請先只記錄租金，向屋主收回押金後，再記錄押金。"), custodian === "company");
        }
        await f.click("取消");
      }
      assert.equal(f.calls.length, 0);
    }
  });

  test(`MGT-244-AC1 ${design}: waiting and recorded questions, optional digits only for the owner`, async () => {
    const f = form(v4, { ...direct, reports: [{ id: id(7), tenant: "乙", amount: "NT$3,000", date: "2026-01-03", href: "/m" }] });
    assert.match(f.show(), /waiting-reports/); f.answerOther();
    f.amount("3000"); f.transfer();
    assert.doesNotMatch(f.show(), /<input[^>]*required[^>]*inputMode="numeric"/i);
    f.answers.push({ ok: false, error: "errors.paymentMaybeRecorded" }, { ok: true });
    await f.submit(); await f.click(confirm); assert.match(f.show(), /maybe-recorded/); f.answerOther();
    await f.submit(); await f.click(confirm);
    assert.deepEqual(f.calls[1].reportsShown, [id(7)]); assert.equal(f.calls[1].recordedShown, "shown");
    assert.equal(f.calls[1].last5, "");
    const company = form(v4, ordinary);
    company.amount("3000"); company.transfer();
    assert.match(company.show(), /<input[^>]*required[^>]*inputMode="numeric"/i);
    company.digits("12345"); company.answers.push({ ok: true });
    await company.submit(); assert.match(company.show(), /已記下此筆款項。/);
    assert.deepEqual(Object.keys(company.calls[0]).sort(), ["amountMajor", "last5", "leaseId", "method", "paidOn", "reference", "requestId", "url"]);
  });
}
