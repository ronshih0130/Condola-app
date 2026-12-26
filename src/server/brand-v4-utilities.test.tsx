import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { ElectricityFields } from "../components/v3/m/utilities/electricity-fields";
import { ElectricityFieldsV4 } from "../components/v4/electricity-fields";
import { TaipowerPanel } from "../components/v3/m/utilities/taipower-panel";
import { UtilitiesV4 } from "../components/v4/utilities";
import { againCopy } from "../i18n/lanes/brand-v3-electricity-again";
import { typedReading, typedReadingParams } from "../lib/typed-readings";
import * as money from "./money";
import type { ReadingView } from "./utility-last-reading";

// 電費登記 in Brand 4.0 (hub wave6 `po-*`): the page itself, with its data given here. What each figure is comes from 3.0's reads.
const id = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;
const UNIT = id(1), A = id(11), B = id(12), C = id(13), RUN = id(21);
const requireHere = createRequire(import.meta.url);
// Some shared components leave the import to Next.
(globalThis as { React?: typeof React }).React = React;
const text = (html: string) => html.replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");
type Line = { id: string; room_id: string | null; space_label: string; bearer: string; tenant: string | null; description: string; amount: string; method: string; [more: string]: unknown };
const line = (room: string, label: string, tenant: string | null, kwh: number, more: object = {}): Line => ({ id: `line-${label}-${tenant}`, room_id: room, space_label: label, bearer: tenant ? "tenant" : "owner", tenant, description: `電費 ${kwh} 度 × 5 元`, amount: String(kwh * 500), method: "submeter", previousKwh: 100, currentKwh: 100 + kwh, usage: String(kwh), ...more });
const LINES = [line(A, "4A", "測試甲", 420), line(B, "4B", null, 60), line(C, "4C", "測試乙", 480)];
type Given = { v4?: boolean; params?: Record<string, string | string[]>; staff?: "manager" | "accountant"; status?: string; lines?: Line[]; bill?: number | null; method?: string; open?: boolean; order?: ReadingView["order"]; adjustments?: object; locale?: "zh-TW" | "en"; /** A correction worked out and not confirmed: other readings and another price than the registration. */ review?: boolean; days?: [string, string]; total?: number | null; /** The bill as it was registered. */ registeredBill?: string };

async function page({ v4 = true, params = {}, staff = "manager", status, lines = LINES, bill = 600000, method = "submeter", open = false, order, adjustments, locale = "zh-TW", review = false, days = ["2026-12-01", "2026-12-31"], total = 1200, registeredBill = "600000" }: Given = {}) {
  const base = { unit_id: UNIT, property_id: UNIT, property_name: "測試公寓", unit_label: "4F", currency: "TWD", method, rate: "5.0000", lease_id: null };
  const spaces = [[A, "4A", "測試甲"], [B, "4B", null], [C, "4C", "測試乙"]].map(([space_id, space_label, tenant]) => ({ ...base, space_id, space_label, tenant }));
  const run = { id: RUN, unit_id: UNIT, property_id: UNIT, property_name: "測試公寓", unit_label: "4F", currency: "TWD", status, period_start: days[0], period_end: days[1], bill_amount_minor: registeredBill };
  const detail = status ? { run, rateMajor: 5, twoMeters: false, correctionSpaces: open ? spaces : [], correctionAvailable: open, correctionBillMajor: "6000", correctionTotalKwh: total, lines,
    adjustments: { publicKwhMilli: 240000, publicAmountMinor: 120000, billGapMinor: 0, billGapWarn: false, remainderMinor: 0, ...adjustments } } : null;
  const tenants = lines.filter(row => row.bearer === "tenant").reduce((sum, row) => sum + Number(row.amount), 0);
  const effect = status ? { payer: "company", billMinor: bill, tenantsMinor: tenants, currency: "TWD", billMonth: "2026-12", countsIn: bill === null ? null : "2026-12", recorded: null, earlierExpense: null, expenseId: null } : null;
  const reading: ReadingView = { last: Object.fromEntries([A, B, C].map(room => [room, { kwh: 100, month: "2026-11", sameTenant: true }])), billed: params.error === "errors.utilityBilled" ? { kind: "next", month: "2027-01", runId: null } : null, typed: Object.fromEntries([A, B, C].flatMap(room => { const row = typedReading(params.typed, room); return row ? [[room, row]] : []; })), rate: null, ...(order && { order }) } as ReadingView;
  const mocks: Record<string, unknown> = {
    "next/server": { connection: async () => {} }, "@/components/management-empty-state": { ManagementEmptyState: ({ page: name }: { page: string }) => <i>empty {name}</i> }, "@/server/consent-gate": { requireCurrentConsent: async () => null },
    "@/components/ui": { ErrorBanner: ({ error }: { error?: string }) => error ? <b>banner {error}</b> : null, PageHeader: ({ title }: { title: string }) => <h1>{title}</h1> },
    "@/components/utility-unit-select": { UtilityUnitSelect: () => <select name="unit" /> }, "@/components/v4/utilities": { UtilitiesV4 },
    "@/components/utility-confirm": { PendingSubmit: ({ label, testId }: { label: string; testId: string }) => <button data-testid={testId}>{label}</button>, UtilityConfirmForm: ({ label }: { label: string }) => <button data-testid="confirm">{label}</button> },
    "@/server/actions": { actionPrepareUtility: "/prepare", actionVoidUtility: "/void" }, "@/server/taipower-action": { actionRecordTaipowerBill: "/record" },
    "@/server/brand-v2": { brandV2EnabledForOrg: async () => true }, "@/server/brand-v3": { brandV3ReadForOrg: async () => true }, "@/server/brand-v4": { pageBrandV4: async () => v4 },
    "@/server/perms": { can: (_: unknown, key: string) => staff === "manager" || key === "pay.record" }, "@/server/session": { getSession: async () => ({ orgId: UNIT, locale }) },
    "@/server/statement-corrections": {}, "@/server/expense-correction-view": {}, "@/server/taipower-bill": { taipowerView: async () => ({ payer: "company", effect }) },
    "@/server/utility-posting": { listUtilityBoard: async () => ({ spaces, runs: [{ ...run, status: status ?? "posted" }], page: 1, runPage: 1, hasMore: false, runHasMore: false }), utilityRunDetail: async () => detail },
    "@/server/utility-correction": { openElectricity: async (_: unknown, _unit: string, month: string, typed?: { start: string; end: string }) => ({ id: null, period: typed ?? money.monthBounds(month) }), typedElectricity: async () => null, electricityReview: async () => review ? { id: RUN, again: "correct", voided: null, inputs: {}, effect, detail: { ...detail, rateMajor: 6 }, typed: { rateMajor: 6, billTotalMajor: 6500, totalKwh: 1300, twoMeters: false, readings: [A, B, C].map(spaceId => ({ spaceId, previousKwh: 111, currentKwh: 222 })) } } : null },
    "@/server/utility-taken-days": { takenDays: async () => null }, "@/server/utility-last-reading": { readingView: async () => reading },
  };
  const { outputText } = ts.transpileModule(readFileSync("src/app/m/rent/utilities/page.tsx", "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } });
  const exports: { default?: (props: unknown) => Promise<React.ReactElement> } = {};
  new Function("require", "exports", outputText)((name: string) => mocks[name] ?? requireHere(name), exports);
  return renderToStaticMarkup(<AppRouterContext.Provider value={{} as never}>{await exports.default!({ searchParams: Promise.resolve({ month: "2026-12", ...params }) })}</AppRouterContext.Provider>);
}
const HOME = { unit: UNIT }, REGISTERED = { unit: UNIT, run: RUN };
const total = (html: string, who: "tenants" | "owner") => html.match(new RegExp(`data-testid="utility-${who}-total">([^<]*)<`))?.[1] ?? null;
const part = (html: string, from: string, to?: string) => { const at = html.indexOf(from); assert.ok(at >= 0, from); return html.slice(at, to ? html.indexOf(to, at) : undefined); };

test("with brand_v4 off the page is 3.0's: the first home stands there without being asked for, and nothing of 4.0 is in it", async () => {
  for (const given of [{}, { params: HOME }, { params: REGISTERED, status: "posted" }, { params: REGISTERED, status: "draft" }, { params: HOME, staff: "accountant" as const }]) {
    const html = await page({ ...given, v4: false });
    assert.doesNotMatch(html, /b4-|utilities-v4/);
    assert.match(html, /class="card/);
    if (given.staff !== "accountant" && (!("status" in given) || given.status === "draft")) assert.match(html, /<form class="card pad"[^>]*data-testid="utility-form"/);
  }
  assert.match(await page({ v4: false }), /data-testid="utility-runs"|最近的分攤/);
});

test("without a look 3.0's fields draw as before; the 4.0 look sends the same names and values", () => {
  const props = { copy: againCopy("zh-TW"), kind: "rooms" as const, again: null, refused: false, sums: null, one: false, typed: {}, registered: null, days: { from: "2026-12-01", to: "2026-12-31", fromLabel: "起", toLabel: "訖", help: "", wrong: null },
    labels: { bill: "台電帳單金額", total: "總表度數", rooms: "各房度數", evenHelp: "", prev: "上期度數", curr: "本期度數" }, values: { bill: "6000", total: "1200", "prev:a": "100", "curr:a": "520", "rate:a": "5" }, spaces: [{ id: "a", name: "4A", label: "測試甲", kwh: "", last: null, rate: { href: "/m/units/room/a", unset: false, last: "6", missing: false } }] };
  const sent = (html: string) => [...html.matchAll(/<input[^>]*>/g)].map(([input]) => [input.match(/ name="([^"]*)"/)?.[1], input.match(/ value="([^"]*)"/)?.[1] ?? ""].join("=")).sort();
  const old = renderToStaticMarkup(<ElectricityFields {...props} locale="zh-TW" head={null} />), now = renderToStaticMarkup(<ElectricityFieldsV4 {...props} locale="zh-TW" title="" payer={null} price={null} filled="" refusal={null}>{null}</ElectricityFieldsV4>);
  assert.doesNotMatch(old, /b4-/);
  assert.match(old, /class="inp/);
  assert.deepEqual(sent(now), sent(old));
  assert.deepEqual(sent(old), ["billTotal=6000", "currKwh=520", "kwh=", "meters=1", "periodEnd=2026-12-31", "periodStart=2026-12-01", "prevKwh=100", "roomRate=5", "spaceId=a", "totalKwh=1200"]);
});

test("opened from the menu it asks which home and month, with what was registered last", async () => {
  const html = await page();
  assert.match(html, /data-testid="utility-month-form"/);
  assert.match(text(part(html, 'data-testid="utility-runs"')), /最近的分攤\|測試公寓，4F\|2026 年 12 月\|電費已登記/);
  assert.ok(html.includes(`run=${RUN}`));
  assert.doesNotMatch(html, /utility-form"|utility-review|查無/);
  assert.match(part(html, "b4-back"), /href="\/m\/rent"/);
});

test("a new month: who pays, the days, the bill, each room by its tenant, the price, and one 試算", async () => {
  const html = await page({ params: HOME }), said = text(html);
  assert.match(said, /物件名稱\|測試公寓，4F\|帳單月份\|2026 年 12 月/);
  const order = ["台電帳單由誰繳", "帳單起日", "帳單訖日", "台電帳單金額", "總表度數（可空白）", "各房度數", "4A", "測試甲", "上次登記：2026", "4B", "空房", "4C", "分攤方式", "修改物件電費設定", "試算", "空房、公共用電和帳單差額不向租客收。"].map(words => said.indexOf(words, said.indexOf("台電帳單由誰繳")));
  assert.deepEqual(order, [...order].sort((a, b) => a - b), JSON.stringify(order)); assert.ok(order[0] >= 0);
  assert.equal(html.match(/已帶入上次登記的本期度數/g)?.length, 1, "once above the rooms");
  assert.doesNotMatch(html, /這次要做什麼|data-testid="utility-review"/);
  assert.ok(html.includes(`name="unitId" value="${UNIT}"`));
  assert.equal(html.match(/name="roomRate" value="5"/g)?.length, 3, "MGT-241: the saved 5.0000 in each room's row"); assert.doesNotMatch(html, /name="rate"/);
  assert.equal(said.match(/每度 NT\$5\|修改/g)?.length, 3);
  // 平均分攤 asks for no price and no readings, and still sends the price the form needs.
  const even = await page({ params: HOME, method: "even" });
  assert.match(even, /<input type="hidden" name="rate" value="5"/);
  assert.doesNotMatch(even, /本期度數|每度電價（NT\$）|公共用電/);
});

test("the result: tenants with their sum, then what the owner carries; with a bill the two are always the whole bill", async () => {
  const html = await page({ params: REGISTERED, status: "draft" }), said = text(html);
  assert.equal(total(html, "tenants"), "NT$4,500"); assert.equal(total(html, "owner"), "NT$1,500");
  assert.match(said, /測試甲，4A\|420 度 × 5 元\|NT\$2,100/);
  assert.match(said, /空房，4B\|60 度 × 5 元\|NT\$300/);
  assert.match(said, /公共用電\|[^|]*240[^|]*\|NT\$1,200/);
  assert.match(part(html, 'data-testid="utility-bill-total"'), /NT\$6,000/);
  assert.match(part(html, 'data-testid="taipower', undefined), /租客應繳的電費/); assert.match(said, /租客應繳的電費\|NT\$4,500/, "the same sum as in the owner's report");
  const none = await page({ params: REGISTERED, status: "posted", bill: null });
  assert.equal(total(none, "tenants"), "NT$4,500"); assert.equal(total(none, "owner"), null);
  assert.doesNotMatch(none, /data-testid="utility-bill-total"/);
  const other = await page({ params: REGISTERED, status: "posted", bill: 610000 });
  const owner = (html: string) => text(part(html, 'data-testid="utility-owner"', 'data-testid="utility-bill-total"'));
  assert.equal(total(other, "owner"), "NT$1,600", "the bill's cost was changed on 支出: the same sum as in the owner's report");
  assert.match(owner(other), /公共用電\|[^|]*240[^|]*\|NT\$1,200\|帳單差額\|NT\$100/);
  // 總表度數 left empty: the server only knows the rooms, and the rest of the bill is still the owner's.
  const empty = await page({ params: REGISTERED, status: "draft", adjustments: { publicKwhMilli: 0, publicAmountMinor: 0 } });
  assert.equal(total(empty, "owner"), "NT$1,500"); assert.match(owner(empty), /空房，4B\|60 度 × 5 元\|NT\$300\|帳單差額\|未填總表度數，公共用電也計入此項\|NT\$1,200/);
  // The sentence about 總表度數 only where it can be true: not in a home let as a whole, nor when the bill was exactly the rooms and changed later.
  const whole = await page({ params: REGISTERED, status: "draft", lines: [{ ...line(A, "4F", "測試甲", 900), room_id: null }], adjustments: { publicKwhMilli: 0, publicAmountMinor: 0 } });
  assert.match(owner(whole), /帳單差額\|NT\$1,500/); assert.doesNotMatch(whole, /未填總表度數/);
  assert.doesNotMatch(await page({ params: REGISTERED, status: "posted", bill: 500000, registeredBill: "480000", adjustments: { publicKwhMilli: 0, publicAmountMinor: 0 } }), /未填總表度數/);
  // The tenants pay more than the bill: no sum beside 屋主負擔, whose rows would contradict it; the panel below says what the owner gains.
  const less = await page({ params: REGISTERED, status: "draft", bill: 400000, adjustments: { publicKwhMilli: 0, publicAmountMinor: 0, billGapMinor: -80000 } });
  assert.doesNotMatch(less, /data-testid="utility-owner-total"/); assert.match(text(less), /全部收到後，屋主多收\|NT\$500/); assert.match(owner(less), /屋主負擔\|空房，4B\|60 度 × 5 元\|NT\$300\|帳單差額\|[−–-]NT\$800/);
});

test("平均分攤 with a room that changed tenants: each part has its days, and the empty days are the owner's", async () => {
  const even = { method: "even", description: "電費（平均分攤）" };
  const html = await page({ params: REGISTERED, status: "draft", method: "even", bill: 300000, adjustments: { publicKwhMilli: 0, publicAmountMinor: 0 }, lines: [
    line(A, "4A", "測試甲", 0, { ...even, amount: "150000", part: { from: "2026-12-01", to: "2026-12-15", days: 15 }, noMoveOut: true }), line(A, "4A", null, 0, { ...even, amount: "150000", empty: [{ from: "2026-12-16", to: "2026-12-31", days: 16, amountMinor: 150000 }] })] });
  assert.match(text(html), /測試甲，4A\|12\/1 至 12\/15，共 15 天\|平均分攤\|[^|]*12\/15[^|]*\|NT\$1,500/);
  assert.match(text(part(html, 'data-testid="utility-owner"')), /空房，4A\|12\/16 至 12\/31，共 16 天\|NT\$1,500/);
  assert.equal(total(html, "owner"), "NT$1,500");
});

test("before 確認: 修改 and 作廢; the reason to void is asked in a panel of its own", async () => {
  const html = await page({ params: REGISTERED, status: "draft" });
  assert.match(html, /確認登記電費/); assert.match(html, /data-testid="utility-void-open"/); assert.match(html, /data-testid="utility-change"[^>]*>修改/);
  assert.doesNotMatch(html, /name="reason"/);
  const asked = await page({ params: { ...REGISTERED, open: "void" }, status: "draft" });
  assert.match(asked, new RegExp(`name="runId" value="${RUN}"[^]*name="reason"[^]*data-testid="utility-void"`));
  assert.match(asked, /<input[^>]*name="reason"[^>]*required=""|<input[^>]*required=""[^>]*name="reason"/, "without a reason the server refuses, and the panel would be closed by then");
  assert.doesNotMatch(await page({ params: { ...REGISTERED, open: "void" }, status: "posted" }), /name="reason"/, "what is registered isn't voided here");
});

test("a registered month: the result first, then the question, and the fields wait for an answer", async () => {
  const html = await page({ params: REGISTERED, status: "posted", open: true });
  assert.ok(html.indexOf('data-testid="utility-review"') < html.indexOf('data-testid="electricity-again"'));
  assert.match(html, /<div hidden="" data-testid="electricity-fields">/);
  assert.match(html, /data-testid="utility-preview"/); assert.doesNotMatch(html, /確認登記電費/);
  assert.ok(html.includes(`name="sourceRunId" value="${RUN}"`));
  // Sent without an answer: what was typed is on the page again, so the fields are too.
  const typed = await page({ params: { ...REGISTERED, error: "errors.utilityAgain", bill: "7000" }, status: "posted", open: true });
  assert.match(typed, /<div data-testid="electricity-fields">/); assert.match(typed, /請選擇這次要更正，還是加上另一個電表。/); assert.match(typed, /name="billTotal"[^>]*value="7000"/);
});

test("會計 sees the result and nothing to change; without one, that the month isn't registered", async () => {
  const html = await page({ params: REGISTERED, status: "posted", staff: "accountant" });
  assert.equal(total(html, "tenants"), "NT$4,500");
  assert.doesNotMatch(html, /這次要做什麼|data-testid="(?:utility-form|utility-preview|utility-confirm|utility-void-open|utility-change)"/);
  const none = await page({ params: HOME, staff: "accountant" });
  assert.match(none, /2026 年 12 月的電費尚未登記。/);
  assert.doesNotMatch(none, /data-testid="(?:utility-form|utility-preview|utility-review)"/);
});

test("a reading that was refused is explained under its room; one that names no room, above", async () => {
  const low = { ...HOME, error: "errors.utilityLower" };
  const typed = typedReadingParams([A, B, C].map(space => ({ space, prev: "100", curr: space === C ? "80" : "200" })));
  const html = await page({ params: { ...low, typed } });
  const room = part(html, 'aria-label="4C 上期度數"');
  assert.match(room, /本期度數低於上期度數/); assert.match(room, /aria-invalid="true" name="currKwh" value="80"/);
  assert.equal(html.match(/本期度數低於上期度數/g)?.length, 1); assert.doesNotMatch(html, /banner/);
  const above = await page({ params: low });
  assert.ok(above.indexOf("本期度數低於上期度數") < above.indexOf('data-testid="utility-form"'));
});

test("a refusal about several rooms stands under the first and names them all", async () => {
  const html = await page({ params: { ...REGISTERED, error: "errors.utilityOrder" }, status: "draft", order: { month: "2026-12", other: "2027-01", runId: RUN, spaces: [B, C], kind: "later" } });
  assert.match(part(html, 'aria-label="4B 上期度數"', 'aria-label="4C 上期度數"'), /測試公寓 · 4F · 4B · 4C/);
  assert.doesNotMatch(html, /b4-power-own/);
  const one = await page({ params: { ...REGISTERED, error: "errors.utilityOrder" }, status: "draft", order: { month: "2026-12", other: "2027-01", runId: RUN, spaces: [C], kind: "later" } });
  assert.match(part(one, 'aria-label="4C 上期度數"'), /b4-power-own/, "the row names it already");
});

test("a registration that is on a bill: the way to the next month, the result, and the form folded behind 修改 with what was typed", async () => {
  const html = await page({ params: { ...REGISTERED, error: "errors.utilityBilled", again: "correct", bill: "7000" }, status: "posted", open: true });
  const order = ["前往下個月的電費登記", 'data-testid="utility-review"', '<details class="b4-power-fold"', "這次要做什麼", 'value="7000"', 'data-testid="utility-preview"'].map(words => html.indexOf(words));
  assert.deepEqual(order, [...order].sort((a, b) => a - b)); assert.ok(order[0] > 0);
  assert.doesNotMatch(await page({ params: REGISTERED, status: "posted", open: true }), /b4-power-fold/);
  // The bill went out between 試算 and 確認: 修改 opens the form on the phone too, and there is one 修改.
  const late = await page({ params: { ...REGISTERED, review: RUN, error: "errors.utilityBilled" }, status: "posted", open: true, review: true });
  assert.ok(late.indexOf('data-testid="utility-review"') < late.indexOf("b4-power-fold")); assert.ok(late.includes("b4-power-fold"));
  assert.doesNotMatch(late.match(/<section[^>]*data-testid="utility-edit"[^>]*>/)![0], /b4-power-wide/); assert.doesNotMatch(late, /data-testid="utility-change"/);
});

test("屋主報表會怎麼變 without the 4.0 setting is 3.0's; with it 更正 stands in the row of the bill and the days come first, and the same is sent", () => {
  const draw = (inRow: boolean | undefined, bill: number | null) => renderToStaticMarkup(<TaipowerPanel locale="zh-TW" money={minor => String(minor)} canPost unitId={UNIT} runId={RUN} record={"/record" as never} typed={bill === null ? { amount: "", from: "2026-12-01", to: "2026-12-31" } : undefined}
    correct={bill === null ? null : { href: "/x", label: "更正" }} effect={{ payer: "company", billMinor: bill, tenantsMinor: 1, currency: "TWD", billMonth: "2026-12", countsIn: bill === null ? null : "2026-12", recorded: null, earlierExpense: null } as never} {...(inRow !== undefined && { inRow })} />);
  const names = (html: string) => [...html.matchAll(/ name="([^"]*)"/g)].map(([, name]) => name);
  assert.equal(draw(undefined, 6000), draw(false, 6000));
  assert.match(draw(undefined, 6000), /<dt>扣除台電帳單<\/dt><dd>-6000<\/dd>[^]*<p><a class="btn" data-testid="taipower-correct" href="\/x">更正<\/a><\/p>/);
  assert.match(draw(true, 6000), /<dt>扣除台電帳單<\/dt><dd><a class="b4-lk"[^>]*aria-label="更正 台電帳單"[^>]*>更正<\/a>-6000<\/dd>/);
  assert.equal(draw(true, 6000).match(/taipower-correct/g)?.length, 1);
  assert.deepEqual(names(draw(undefined, null)), ["unitId", "runId", "amount", "from", "to"]);
  assert.deepEqual(names(draw(true, null)), ["unitId", "runId", "from", "to", "amount"]);
});

test("a correction refused at 確認 keeps the figures and the price of the 試算, not the registered ones", async () => {
  const given = { params: { ...REGISTERED, review: RUN }, status: "posted", open: true, review: true };
  const figures = (html: string) => ["prevKwh", "currKwh", "billTotal", "totalKwh", "roomRate"].map(name => [...new Set([...html.matchAll(new RegExp(`name="${name}" value="([^"]*)"`, "g"))].map(([, value]) => value))].join());
  const tried = ["111", "222", "6500", "1300", "6"];
  assert.deepEqual(figures(await page(given)), tried);
  assert.deepEqual(figures(await page({ ...given, params: { ...given.params, error: "errors.utilityOrder" }, order: { month: "2026-12", other: "2027-01", runId: RUN, spaces: [C], kind: "later" } })), tried);
  // 試算 was refused: what was typed for it stays.
  assert.equal(figures(await page({ ...given, params: { ...given.params, error: "errors.amount", bill: "7000", kwh: "" } }))[2], "7000");
});

test("days that are no days leave the page standing, with the chosen month above the form", async () => {
  for (const locale of ["zh-TW", "en"] as const) {
    const html = await page({ locale, params: { ...HOME, error: "errors.date", from: "20261-12-01", to: "2026-12-31" } });
    assert.match(part(html, 'data-testid="utility-period"', "</dd>"), locale === "en" ? /December 2026|Dec 2026/ : /2026 年 12 月/);
    assert.match(html, /data-testid="bill-days-wrong"/); assert.match(html, /name="periodStart"[^>]*value="20261-12-01"|value="20261-12-01"[^>]*name="periodStart"/);
  }
});

test("two months on one bill: the days stand with the result where no line of the bill names them", async () => {
  const days: [string, string] = ["2026-11-01", "2026-12-31"];
  const none = await page({ params: REGISTERED, status: "posted", staff: "accountant", bill: null, days });
  assert.match(part(none, 'data-testid="utility-days"', "</p>"), /11\/1.*12\/31/);
  assert.doesNotMatch(await page({ params: REGISTERED, status: "posted", days }), /utility-days/, "the line of the bill has them");
  assert.doesNotMatch(await page({ params: REGISTERED, status: "posted", bill: null }), /utility-days/, "one calendar month");
});

test("平均分攤 offers 總表度數 to check the bill, and says that the shares don't use it", async () => {
  const given = { params: REGISTERED, status: "posted", open: true, method: "even" };
  for (const view of [await page(given), await page({ ...given, total: null })]) {
    assert.match(view, /總表度數（可空白）/); assert.match(view, /平均分攤只依帳單金額計算。每度電價是實際電價時，可填寫總表度數核對帳單。/); assert.doesNotMatch(view, /總表度數空白，則用各房加總/);
    assert.equal(view.match(/name="totalKwh"/g)?.length, 1); assert.doesNotMatch(view, /type="hidden" name="totalKwh"/);
  }
  assert.match(await page({ ...given, method: undefined }), /總表度數空白，則用各房加總/);
});
