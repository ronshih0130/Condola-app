// Brand 4.0 屋主報表 of the staff: the list and the preview. Rows, amounts, warnings and refusals are 3.0's. Synthetic data only.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { ReportPreviewFailedV4, ReportPreviewV4 } from "../components/v4/report-preview";
import { StaffReportsFailedV4, StaffReportsV4 } from "../components/v4/staff-reports";
import { can } from "./perms";
import type { Session } from "./types";

(globalThis as { React?: typeof React }).React = React;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, count = (text: string, part: string) => text.split(part).length - 1, big = (n: number) => BigInt(n), roles = ["admin", "manager", "accountant"] as const;
const session = { kind: "staff", role: "admin", orgId: id(1), liveOrgId: id(1), userId: id(2), sessionId: id(3), name: "測試", email: "", locale: "zh-TW", environment: "live", calendar: "gregorian", leaseId: null } as Session;
const html = (node: React.ReactNode) => renderToStaticMarkup(<AppRouterContext.Provider value={{ push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} } as never}>{node}</AppRouterContext.Provider>);
/** The phone's list: the table and the list hold the same rows. */
const phone = (text: string) => text.slice(text.indexOf("v3-narrow-only"));

type List = React.ComponentProps<typeof StaffReportsV4>;
const report = (n: number, more: object = {}) => ({ id: id(20 + n), versionId: null, versionNo: 1, status: "issued", owner_id: id(10 + n), owner_name: `測試屋主${n}`, period_start: "2026-11-01", currency: "TWD", properties: `測試公寓${n}`, fee_rule: "10%", generated: true,
  opening: "0", rent: "7200000", other: "390000", fee: "720000", expenses: "760000", payouts: "0", closing: "6110000", ...more });
const pending = (n: number, more: object = {}) => report(n, { id: null, versionNo: undefined, status: undefined, generated: false, rent: null, other: null, fee: null, expenses: null, opening: null, payouts: null, closing: null, ...more });
const left = (n: number, sum: string) => ({ statementId: id(20 + n), ownerId: id(10 + n), currency: "TWD", left: sum });
const list = (more: Partial<List> = {}) => html(<StaffReportsV4 session={session} month="2026-11" today="2026-12-05" show="all" rows={[report(1), report(2, { closing: "-460000", versionNo: 2, versionId: id(40) }), pending(3)] as List["rows"]} blocked={[]} left={[left(1, "0"), left(2, "0")]}
  marks={{ settle: [], open: {} } as List["marks"]} unreported={0} transfers {...more} />);

test("the list says how many are made and how many are missing, the missing ones first, each with one way on", () => {
  const text = list(), rows = phone(text).split('data-testid="report-row"').slice(1);
  assert.match(text, /11 月屋主報表：3 份，2 份已產生，1 份尚未製作。<\/h1>/); assert.equal(rows.length, 3);
  assert.match(rows[0], /測試屋主3.*測試公寓3.*尚未製作.*—/); assert.ok(rows[0].includes(`/m/statements/preview?owner=${id(13)}&amp;month=2026-11`));
  assert.match(rows[1], /測試屋主1.*已產生.*NT\$61,100/); assert.ok(rows[1].includes(`href="/m/statements/${id(21)}"`)); assert.doesNotMatch(rows[1], /已變更|本期淨額為負/);
  assert.match(rows[2], /已變更.*−NT\$4,600.*本期淨額為負/); assert.match(rows[2], new RegExp(`data-version-id="${id(40)}"`));
  assert.match(rows[0], /data-testid="report-fee-rule">管理費：/, "the rule is on the phone too");
  assert.doesNotMatch(rows[0], /report-fee-unset/); assert.equal(count(phone(list({ rows: [report(1, { fee_rule: null }), pending(3, { fee_rule: null })] as List["rows"] })), 'data-testid="report-fee-unset">管理費尚未設定<'), 1, "only where a report is still to be made");
  assert.match(list({ rows: [report(1)] as List["rows"] }), /11 月屋主報表已產生：1 份。<\/h1>/); assert.doesNotMatch(text, /<form|新增支出/);
});
test("the month and the filter stay together; no month after the present one", () => {
  const text = list({ show: "missing" }); assert.equal(count(phone(text), 'data-testid="report-row"'), 1); assert.match(text, /aria-current="page" data-testid="reports-missing"|data-testid="reports-missing"[^>]*aria-current="page"/);
  assert.match(text, /href="\/m\/statements\?month=2026-10&amp;show=missing"/); assert.match(text, /href="\/m\/statements\?month=2026-12&amp;show=missing"/); assert.doesNotMatch(list({ month: "2026-12" }), /month=2027-01/);
  assert.match(list({ show: "missing", rows: [report(1)] as List["rows"] }), /data-testid="reports-none">目前沒有資料。/);
});
test("a row says what 3.0's says: why nobody can make it, what wasn't deducted, what can't be read", () => {
  const stopped = phone(list({ rows: [pending(3)] as List["rows"], blocked: [{ ownerId: id(13), currency: "TWD", before: "2026-10" }] }));
  assert.match(stopped, /10 月報表目前無法更正，因此 11 月報表也無法製作。/); assert.doesNotMatch(stopped, /\/preview\?/);
  assert.match(phone(list({ left: [left(1, "60000"), left(2, "0")] })), /data-testid="statement-open">[^<]*NT\$600/); assert.equal(count(phone(list({ left: "unreadable" })), 'data-testid="statement-open"'), 2);
  const broken = phone(list({ rows: [{ id: id(21), unavailable: true, owner_id: id(11), owner_name: "測試屋主1", period_start: "2026-11-01", currency: "TWD" }] as unknown as List["rows"] }));
  assert.match(broken, /role="alert">目前無法載入/); assert.doesNotMatch(broken, /NT\$/); assert.ok(broken.includes(`/m/statements/${id(21)}`));
});
test("money that staff settle themselves, with the links that the role may open", () => {
  const marks = { settle: [{ expenseId: id(30), owner: "測試屋主1", property: "測試公寓1", currency: "TWD", amount: "-120000" }], open: {}, rent: [{ settlementId: id(31), leaseId: id(32), ownerId: id(12), owner: "測試屋主2", property: "測試公寓2", currency: "TWD", netMinor: "270000" }] } as unknown as List["marks"];
  const text = list({ marks, unreported: 2 }); assert.match(text, /待退還 NT\$1,200/); assert.match(text, /待向屋主收取 NT\$2,700/); assert.match(text, /有 2 筆款項或支出尚未列入任何屋主報表/);
  for (const role of roles) { const as = { ...session, role } as Session, own = list({ session: as, marks }); assert.equal(own.includes(`/m/expenses/${id(30)}`), can(as, "exp.add"), role); assert.equal(own.includes(id(32)), can(as, "pay.record"), role); assert.equal(own.includes('data-testid="open-expenses"'), can(as, "exp.add"), role); }
  assert.match(list({ marks: "unreadable" }), /role="alert">目前無法載入/); assert.doesNotMatch(list({ transfers: false }), /statements\/transfers/);
  const none = list({ rows: [], empty: { primary: null, links: [], showAdminHint: false } as never }); assert.match(none, /這個月尚無報表<\/h1>/); assert.doesNotMatch(none, /b4-flt|0 份/);
  const failed = html(<StaffReportsFailedV4 session={session} month="2026-11" />); assert.match(failed, /目前無法載入.*month=2026-11/); assert.doesNotMatch(failed, /NT\$|份/);
});

type Page = React.ComponentProps<typeof ReportPreviewV4>;
const line = (n: number, charge_type: string, amount_minor: string) => ({ id: id(60 + n), charge_type, description: charge_type, quantity: "1", unit_amount_minor: amount_minor, amount_minor, service_period: "[2026-11-01,2026-12-01)" });
const preview = { currency: "TWD", start: "2026-11-01", end: "2026-11-30", calculationPolicy: "calc-s3-v1", opening: big(0), rent: big(7200000), other: big(390000), directRent: big(0), fee: big(720000), payouts: big(0), closing: big(6110000), expenseTotal: big(760000), netInput: { prepayDraws: "0" },
  rule: { name: "10%", kind: "percent", percent_bp: 1000 }, feeOffset: { assessed: big(720000), applied: big(720000), open: big(0) }, left: null, homes: { bill: { place: "測試公寓 3C", month: "2026-11" } },
  propertyAmounts: [{ propertyId: id(5), name: "測試公寓", rent: big(7200000), directRent: big(0), utility: big(390000), other: big(0) }], expenses: [{ id: id(30), property_id: id(5), description: "更換水龍頭", category: "repair", receipt_file_id: null, incurred_on: "2026-11-09", applied: big(760000) }],
  payments: [{ id: id(50), is_deposit: false, paid_on: "2026-11-05", unallocated: big(15000), allocations: [{ id: id(51), invoice_id: "bill", amount_minor: "2000000", prior_minor: "0", residual: big(0), attributed: { rent: big(980000), utility: big(0), deposit: big(1960000), other: big(0) }, lines: [line(1, "rent", "3600000")] }] }] } as unknown as NonNullable<Page["preview"]>;
const draft = (more: Partial<Page> = {}) => html(<ReportPreviewV4 session={session} row={pending(1) as Page["row"]} month="2026-11" today="2026-12-05" preview={preview} left={null} earlier={null} unset={false} changed={false} generate={<button data-testid="preview-generate">產生報表</button>} {...more} />);

test("the preview: the owner's rows and one amount, then what only the staff check, then the button", () => {
  const text = draft(), [seen, apart] = text.split('data-testid="report-staff-only"');
  assert.match(text, /測試屋主1，11 月應匯<\/h1>.*NT\$61,100.*預覽，尚未產生/); assert.match(text, /2026\/11\/1 至 2026\/11\/30/); assert.match(seen, /租金<\/dt><dd[^>]*>NT\$72,000/); assert.match(seen, /代墊<\/dt><dd[^>]*>−NT\$7,600/); assert.match(seen, /更換水龍頭/);
  assert.doesNotMatch(seen, /不列入結算的押金|未歸屬/); assert.match(apart, /^ open=""><summary>核對資料，屋主不會看到<svg/, "open, as NT$150 belong to nobody yet"); assert.match(draft({ preview: { ...preview, payments: preview.payments.map(p => ({ ...p, unallocated: big(0) })) } as Page["preview"] }), /data-testid="report-staff-only"><summary>/); assert.match(apart, /不列入結算的押金<\/dt><dd[^>]*>NT\$19,600/); assert.match(apart, /未歸屬的金額<\/dt><dd[^>]*>NT\$150</); assert.match(apart, /測試公寓 3C・11 月租金.*NT\$20,000.*帳單 NT\$36,000/);
  assert.match(apart, /preview-generate.*產生後，有查看權限的屋主可在 App 看到報表。/);
});
test("what has to be done first stands at the top; who may not make a report gets no button", () => {
  const earlier = draft({ earlier: { month: "2026-10", unreadable: null } as never }); assert.match(earlier, /earlier-report-missing/); assert.match(earlier, /11 月月報<\/h1>/); assert.doesNotMatch(earlier, /應匯|期初/, "the month before isn't in the balance yet"); assert.match(earlier, /管理費<small>|管理費<\/dt>/); assert.match(earlier, new RegExp(`preview\\?owner=${id(11)}&amp;month=2026-10`)); assert.doesNotMatch(earlier, /preview-generate/);
  const fix = draft({ preview: null, earlier: { month: "2026-10", unreadable: { statementId: id(22), fixable: true } } as never }); assert.match(fix, new RegExp(`/m/statements/${id(22)}#correct`)); assert.doesNotMatch(fix, /NT\$|preview-generate/);
  const never = draft({ preview: null, earlier: { month: "2026-10", unreadable: { statementId: id(22), fixable: false } } as never }); assert.match(never, /請聯絡租多啦/); assert.doesNotMatch(never, /#correct/);
  assert.match(draft({ unset: true }), new RegExp(`owners/${id(11)}/billing\\?report=2026-11#management-fee`)); const asked = draft({ unset: true, session: { ...session, role: "accountant" } as Session }); assert.match(asked, /請由管理員設定管理費。/); assert.doesNotMatch(asked, /management-fee|preview-generate/);
  for (const text of [earlier, fix, never, asked]) assert.ok(text.indexOf('role="status"') < text.indexOf("<dl"), "before the figures");
  // Without a fee the preview is calculated with none: its sum would be too high, so no sum is said.
  const feeless = { unset: true, preview: { ...preview, rule: null, fee: big(0), closing: big(6830000) } as unknown as Page["preview"] };
  for (const more of [{}, { earlier: { month: "2026-10", unreadable: null } as never }]) { const text = draft({ ...feeless, ...more }); assert.match(text, /測試屋主1，11 月月報<\/h1><p class="b4-m">預覽，尚未產生/); assert.match(text, /租金<\/dt><dd[^>]*>NT\$72,000/); assert.doesNotMatch(text, /NT\$68,300|應匯|NT\$0/); }
  const carried = { ...preview, opening: "50000" } as Page["preview"], note = { sum: "尚有 NT$600 未扣", lines: [], why: "租金不足", unpaid: null };
  assert.match(draft({ preview: carried, left: note }), /期初[^<]*<\/dt><dd[^>]*>NT\$500<.*尚有 NT\$600 未扣/);
  for (const more of [{ unset: true }, { earlier: { month: "2026-10", unreadable: null } as never }, { unset: true, earlier: { month: "2026-10", unreadable: null } as never }]) { const text = draft({ preview: carried, left: note, ...more }); assert.doesNotMatch(text, /應匯|未扣/); assert.equal(/期初/.test(text), !more.earlier); }
  assert.match(draft({ unset: true, preview: { ...feeless.preview, fee: big(-30000), feeReturned: "30000" } as unknown as Page["preview"] }), /NT\$300</, "a fee that is paid back stays");
  for (const role of [...roles, "maintenance"] as const) { const as = { ...session, role } as Session; const own = draft({ session: as }); assert.equal(own.includes("preview-generate"), can(as, "stmt.generate"), role); assert.equal(own.includes('data-testid="report-make-needs">需要以下角色：'), !can(as, "stmt.generate"), role); }
  assert.match(draft({ changed: true }), /role="alert">資料已變更，請重新檢視試算後再產生。/); assert.match(draft({ preview: null }), /這個月的報表還沒產生/); assert.doesNotMatch(html(<ReportPreviewFailedV4 session={session} href="/m/statements/preview?owner=x&month=2026-11" />), /NT\$|preview-generate/);
});
test("a manager is told about the missing report too, and whose turn it is, without a way they may not go", () => {
  const as = { ...session, role: "manager" } as Session, needs = "需要以下角色：管理員、會計", missing = { month: "2026-10", unreadable: null } as never;
  const told = draft({ session: as, earlier: missing }); assert.match(told, /10 月報表尚未製作，請先產生 10 月的報表。/); assert.equal(count(told, needs), 1); assert.match(told, /11 月月報<\/h1>/); assert.doesNotMatch(told, /應匯|b4-btn|preview-generate/);
  for (const fixable of [true, false]) { const text = draft({ session: as, preview: null, earlier: { month: "2026-10", unreadable: { statementId: id(22), fixable } } as never }); assert.equal(count(text, needs), fixable ? 1 : 0); assert.doesNotMatch(text, /b4-btn|#correct/); }
  assert.match(draft(), /服務期間：<span class="num">2026\/11\/1 至 2026\/11\/30</);
  // 3.0 tells only people who may make a report about a missing one; that stays.
  assert.match(readFileSync("src/app/m/statements/preview/page.tsx", "utf8"), /const earlier = can\(session, "stmt\.generate"\) \|\| await v4\(\) \? await previewEarlierReport\(session, owner, month\) : null;/);
});
test("a corrected move-out settlement: the owner's sentence, then the staff's own", () => {
  const open = [{ property: "甲物件", rent: "300000", net: "270000", fee: true, taken: true }, { property: "乙物件", rent: "100000", net: "90000", fee: true, taken: false }], text = draft({ preview: { ...preview, settledOpen: open } as Page["preview"] });
  assert.equal(count(text, 'data-testid="statement-settled-note"'), 1); assert.equal(count(text, 'data-testid="settled-open-staff"'), 2); assert.match(text, /減去管理費後為 NT\$2,700/);
});
test("without the switch both pages are today's: 4.0 only returns early, after consent and the pages' own reads", () => {
  const page = readFileSync("src/app/m/statements/page.tsx", "utf8"), one = readFileSync("src/app/m/statements/preview/page.tsx", "utf8");
  assert.ok(page.indexOf("requireCurrentConsent(") < page.indexOf("]).catch(() => null)") && page.indexOf("]).catch(() => null)") < page.indexOf("await pageBrandV4")); assert.equal(count(page, "await pageBrandV4"), 1);
  assert.ok(one.indexOf('redirect("/m/statements")') < one.indexOf("await pageBrandV4")); assert.ok(one.indexOf("if (row.id) redirect(") < one.indexOf("v3 && await v4()")); assert.equal(count(one, "await pageBrandV4"), 1);
});
