import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import ts from "typescript";
import { PayConfirmDrawer } from "../components/v3/m/money/confirm-panel";
import type { Locale } from "../i18n";
import { recordMoneyCopy } from "../i18n/lanes/brand-v3-record-money";
import { depositShownValue, ownerDepositPart, type OwnerDepositPart } from "../lib/owner-deposit-part";
import type { PayConfirmPanel } from "./b057-pay-confirm";
import type { Session } from "./types";

// MGT-120: the dialog in which staff confirm a tenant's report for the owner says what happens to a deposit in the sum (MGT-244, sentences 3 to 6).
const id = "00000000-0000-4000-8000-000000000001";
const session = (locale: Locale): Session => ({ userId: id, sessionId: id, orgId: id, liveOrgId: id, environment: "live", kind: "staff", role: "manager",
  locale, calendar: "gregorian", leaseId: null, name: "陳先生", email: "" });
type Ready = Extract<PayConfirmPanel, { state: "ready" }>;
const ready = (extra: Partial<Ready> = {}): Ready => ({ state: "ready", id, status: "submitted", amountMinor: "6000000", currency: "TWD", paidOn: "2026-12-08",
  last5: "54321", note: null, place: "民生 3F", tenant: "王小明", proxyOwner: "林淑芬", proxyOwnerContactId: id, ...extra });
const back = "/m/payments?month=2026-12&tab=all";
const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} };
const drawer = (panel: Ready, reject = false, locale: Locale = "zh-TW") => renderToStaticMarkup(<AppRouterContext.Provider value={router as never}>
  <PayConfirmDrawer session={session(locale)} panel={panel} closeHref={back} retryHref={back} returnTo={back} action={async () => {}}
    reject={reject ? { doneHref: back } : undefined} /></AppRouterContext.Provider>);
const said = (html: string) => {
  const note = html.match(/<div class="[^"]*" data-testid="proxy-deposit">(.*?)<\/div>/)?.[1];
  return note === undefined ? null : [...note.matchAll(/<p>(.*?)<\/p>/g)].map(m => m[1].replaceAll("&#x27;", "'"));
};
const part = (custodian: "owner" | "company", byHand = false): OwnerDepositPart => ({ amountMinor: 4000000, paysBill: true, custodian, byHand });
const some = (custodian: "owner" | "company", byHand = false): OwnerDepositPart => ({ amountMinor: 1000000, paysBill: false, custodian, byHand });
const byHand = "此筆含押金 NT$40,000，系統不會自動記錄。完成後，請到此份租約的「押金」查看，尚未記錄時，請按「記錄收到押金」。";
const depositBack = "押金已隨此筆匯給屋主，請先向屋主收回，再按「代為確認」。";

test("what is said for each holder, above the buttons, with and without 「不通過」", () => {
  const cases: [OwnerDepositPart, string[]][] = [
    [part("owner"), ["此筆含押金 NT$40,000，將記為由屋主保管。"]],
    [part("company"), ["此筆含押金 NT$40,000，將記為由公司保管。", depositBack]],
    [part("owner", true), [byHand]],
    [part("company", true), [byHand, depositBack]],
    [some("owner"), ["此筆含押金 NT$10,000。此份帳單繳清後，押金將記為由屋主保管。"]],
    [some("company"), ["此筆含押金 NT$10,000。此份帳單繳清後，押金將記為由公司保管。", depositBack]],
    [some("company", true), [byHand.replace("40,000", "10,000"), depositBack]],
  ];
  for (const reject of [false, true]) for (const [proxyDeposit, lines] of cases) {
    const html = drawer(ready({ proxyDeposit }), reject);
    assert.deepEqual(said(html), lines);
    const at = html.indexOf('data-testid="proxy-deposit"');
    assert.ok(html.indexOf("</dl>") < at && at < html.indexOf("<form"), "below the rows, above the buttons");
    assert.equal(html.includes('data-testid="reject-report"'), reject);
    for (const line of lines) assert.doesNotMatch(line, /不通過/);
    assert.match(html, /data-testid="confirm-payment">代為確認<\/button>/);
    assert.equal(html.match(/name="depositShown" value="([^"]*)"/)?.[1], depositShownValue(proxyDeposit), "saving compares what was shown");
  }
});

test("the first three sentences are the ones of 「記錄收到的錢」", () => {
  const text = (line: string) => line.replace("{amount}", "NT$40,000");
  assert.deepEqual(said(drawer(ready({ proxyDeposit: part("owner") }))), [text(recordMoneyCopy.ownerDeposit)]);
  assert.equal(said(drawer(ready({ proxyDeposit: part("company") })))?.[0], text(recordMoneyCopy.companyDeposit));
  assert.deepEqual(said(drawer(ready({ proxyDeposit: part("owner", true) }))), [text(recordMoneyCopy.depositByHand)]);
});

test("English", () => {
  assert.deepEqual(said(drawer(ready({ proxyDeposit: part("owner") }), true, "en")), ["This includes a security deposit of NT$40,000. It will be recorded as held by the owner."]);
  assert.deepEqual(said(drawer(ready({ proxyDeposit: part("company") }), true, "en")), ["This includes a security deposit of NT$40,000. It will be recorded as held by the company.",
    "The security deposit went to the owner with this payment. Get it back from them before you confirm."]);
  assert.equal(said(drawer(ready({ proxyDeposit: some("company") }), true, "en"))?.[0], "This includes NT$10,000 of the security deposit. Once the bill is paid in full, the security deposit will be recorded as held by the company.");
  assert.deepEqual(said(drawer(ready({ proxyDeposit: some("owner") }), true, "en")), ["This includes NT$10,000 of the security deposit. Once the bill is paid in full, the security deposit will be recorded as held by the owner."]);
  assert.match(said(drawer(ready({ proxyDeposit: part("owner", true) }), true, "en"))![0], /^This includes a security deposit of NT\$40,000, which isn't recorded automatically\./);
});

test("nothing is said without a deposit, for the company's own account, or once the report is decided", () => {
  for (const reject of [false, true]) {
    assert.equal(said(drawer(ready(), reject)), null);
    assert.match(drawer(ready(), reject), /name="depositShown" value="none"/, "saying nothing is compared as well");
    assert.doesNotMatch(drawer(ready({ proxyOwner: undefined }), reject), /depositShown/);
    assert.equal(said(drawer(ready({ proxyOwner: undefined, proxyDeposit: part("company") }), reject)), null);
    for (const status of ["confirmed", "rejected", "replaced", "withdrawn"] as const) assert.equal(said(drawer(ready({ status, proxyDeposit: part("company") }), reject)), null, status);
  }
});

test("the part of a payment that reaches the deposit", () => {
  const facts = { beforeDepositMinor: 2000000, depositMinor: 4000000, custodian: "company", depositByHand: false } as const;
  for (const [minor, amount] of [[1999900, null], [2000000, null], [2000100, 100], [5999900, 3999900], [6000000, 4000000], [6100000, 4000000]] as const) {
    const got = ownerDepositPart(facts, minor);
    assert.equal(got?.amountMinor ?? null, amount); assert.equal(got?.paysBill ?? false, minor >= 6000000);
  }
  const values = [null, part("owner"), part("company"), part("company", true), some("company"), some("owner")].map(depositShownValue);
  assert.equal(new Set(values).size, values.length);
  assert.equal(ownerDepositPart({ ...facts, custodian: null }, 6000000), null);
  assert.equal(ownerDepositPart({ ...facts, beforeDepositMinor: null }, 6000000), null);
});

// The dialog's own steps, with its hook slots kept across clicks.
type El = React.ReactElement<Record<string, unknown>>;
const elements = (tree: unknown): El[] => Array.isArray(tree) ? tree.flatMap(elements)
  : React.isValidElement<Record<string, unknown>>(tree) ? [tree, ...elements(tree.props.children)] : [];
function steps(recorded: boolean) {
  const file = "src/components/v3/m/money/reject-panel.tsx", real = createRequire(`${process.cwd()}/${file}`), slots: unknown[] = [];
  let cursor = 0;
  const state = (initial: unknown) => {
    const i = cursor++;
    if (!(i in slots)) slots[i] = initial;
    return [slots[i], (next: unknown) => { slots[i] = next; }];
  };
  const hooks = { ...React, useState: state, useRef: (value: unknown) => state({ current: value })[0], useEffect() {}, useId: () => `id${cursor}`, useContext: () => () => {} };
  const stubs: Record<string, unknown> = { react: hooks, "next/navigation": { useRouter: () => router },
    "../../../../server/b169-actions": { rejectReportAction: async () => ({ ok: true }), samePaymentAction: async () => ({ ok: true }) } };
  const out = {} as typeof import("../components/v3/m/money/reject-panel");
  const code = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText;
  new Function("require", "exports", code)((name: string) => stubs[name] ?? real(name), out);
  const show = () => { cursor = 0; return elements(out.PayConfirmChoice({ locale: "zh-TW", title: "代屋主確認收款", details: <p>rows</p>, paymentId: id, returnTo: back, closeHref: back, doneHref: back,
    raceLine: "", confirmLabel: "代為確認", cancelLabel: "取消", confirmAction: async () => {}, confirmPlan: "none", confirmNote: <p data-testid="note">押金</p>, proxy: true,
    ...(recorded ? { recorded: { texts: { ask: "同一筆？", note: "", shown: "x", rows: [] } as never, doneHref: back } } : {}) })); };
  const has = (name: string) => show().some(el => el.props["data-testid"] === name);
  const click = (name: string) => { const el = show().find(e => e.props["data-testid"] === name); assert.ok(el, name); (el.props.onClick as () => void)(); };
  return { has, click };
}
test("the note stands only where the report can be confirmed, not at 「不通過」", () => {
  const plain = steps(false);
  assert.ok(plain.has("note")); plain.click("reject-report");
  assert.ok(plain.has("confirm-reject")); assert.ok(!plain.has("note"));
  plain.click("reject-cancel"); assert.ok(plain.has("note"));
  const asked = steps(true);
  assert.ok(!asked.has("note"), "the question about the same payment comes first");
  asked.click("recorded-same"); assert.ok(!asked.has("note"));
  asked.click("same-back"); asked.click("recorded-other"); assert.ok(asked.has("note"));
});
