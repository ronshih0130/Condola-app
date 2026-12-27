// Brand 4.0 屋主報表 of the staff: one report and the transfers. Amounts, versions, refusals and requests are 3.0's. Synthetic data only.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { OwnerTransfersV4 } from "../components/v4/owner-transfers";
import { StaffReportUnreadV4, StaffReportV4 } from "../components/v4/staff-report";
import type { LedgerPanelView } from "./owner-net-ledger-presentation";
import { can, permForPath } from "./perms";
import type { Session } from "./types";

(globalThis as { React?: typeof React }).React = React;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, count = (text: string, part: string) => text.split(part).length - 1;
const session = { kind: "staff", role: "admin", orgId: id(1), liveOrgId: id(1), userId: id(2), sessionId: id(3), name: "測試", email: "", locale: "zh-TW", environment: "live", calendar: "gregorian", leaseId: null } as Session;
const html = (node: React.ReactNode) => renderToStaticMarkup(<AppRouterContext.Provider value={{ push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} } as never}>{node}</AppRouterContext.Provider>);
type Props = React.ComponentProps<typeof StaffReportV4>;
const row = { status: "issued", owner_name: "測試屋主", period_start: "2026-11-01", period_end: "2026-11-30", currency: "TWD", versionId: null, versionNo: 1, calculationPolicy: "calc-s3-v1", opening: "0", rent: "7200000", directRent: "0", prepayDraws: "0", other: "390000", fee: "720000",
  expenses: "760000", payouts: "0", closing: "6110000", deposit: null, feeKind: "percent", feePercentBp: "1000", feeLimited: false } as unknown as Props["row"];
const lines = [{ line_type: "rent", description: "測試公寓", amount: "7200000" }, { line_type: "management_fee", description: "", amount: "720000" }, { line_type: "expense", description: "更換水龍頭", amount: "760000", date: "2026-11-09" }] as Props["lines"];
const version = (versionNo: number, reason: string | null = null): LedgerPanelView["versions"][number] => ({ id: versionNo === 1 ? null : id(20 + versionNo), versionNo, createdAt: "2026-12-03 10:00", actor: "測試", reason, breakdown: null });
const ledger = (canRecord: boolean, ...versions: LedgerPanelView["versions"]): LedgerPanelView => ({ statementId: id(9), latest: null, latestVersionId: null, canRecord, deliveries: null, versions: versions.length ? versions : [version(1)] });
const page = (more: Partial<Props> = {}) => html(<StaffReportV4 session={session} id={id(9)} row={row} lines={lines} properties="測試公寓" left={null} ledger={ledger(true)} replies={null} {...more} />);

test("one report: whose, one amount, then the lines that add up to it, and the way to correct it", () => {
  const text = page(); assert.match(text, /測試屋主，11 月應匯<\/h1>.*NT\$61,100.*測試公寓，2026\/11\/1 至 2026\/11\/30/); assert.match(text, /href="\/m\/statements"[^>]*>.*屋主報表/);
  assert.match(text, /租金<\/dt><dd[^>]*>NT\$72,000/); assert.match(text, /代墊<\/dt><dd[^>]*>−NT\$7,600/); assert.match(text, /更換水龍頭/);
  assert.match(text, /id="correct"/); assert.match(text, /依目前的繳款和支出產生第 2 版，第 1 版保留。/); assert.match(text, /500 字以內，屋主會看到。/); assert.equal(count(text, "<dialog"), 1); assert.doesNotMatch(text, /<dialog[^>]* open/);
  assert.match(page({ ledger: ledger(true, version(1), version(2, "電費記錯對象")) }), /更正原因：電費記錯對象.*產生第 3 版，先前的版本保留。|產生第 3 版，先前的版本保留。.*更正原因：電費記錯對象/);
});
test("a corrected move-out settlement: staff read the owner's own sentences and the row that comes from it (MGT-236)", () => {
  const text = page({ row: { ...row, settledTaken: ["甲物件"], settledOpen: [{ property: "乙物件", rent: "300000", fee: true, taken: true }] }, lines: [{ line_type: "rent", description: "測試公寓", amount: "7200000", settled: "rent", month: "2026-11" }, ...lines.slice(1)] as Props["lines"] });
  assert.equal(count(text, 'data-testid="statement-settled-note"'), 2); assert.match(text, /甲物件的退租結算已更正/); assert.match(text, /租金尚有 NT\$3,000 未扣回/); assert.match(text, /11 月租金（退租結算）/);
  assert.doesNotMatch(page(), /statement-settled-note/);
});

test("who may not correct sees the versions, no button; an older calculation keeps its own table", () => {
  const read = page({ ledger: ledger(false) }); assert.match(read, /第 1 版/); assert.doesNotMatch(read, /report-correct-open|<dialog/);
  const old = page({ row: { ...row, calculationPolicy: null } as Props["row"] }); assert.match(old, /測試屋主，11 月月報<\/h1>/); assert.match(old, /data-testid="statement-document"/); assert.doesNotMatch(old, /report-amount/);
});
test("without the list of versions a corrected report keeps 3.0's mark; with it, the list says so", () => {
  const second = { ...row, versionNo: 2 } as Props["row"]; assert.match(page({ row: second, ledger: null }), /data-testid="statement-changed">已變更</); assert.doesNotMatch(page({ row: second }), /statement-changed/); assert.doesNotMatch(page({ ledger: null }), /statement-changed/);
});
test("a report that can't be read says so; only whoever may correct it gets the form", () => {
  const plain = html(<StaffReportUnreadV4 id={id(9)} locale="zh-TW" />); assert.match(plain, /role="alert"[^>]*><p>目前無法載入/); assert.doesNotMatch(plain, /report-correct|NT\$/);
  const may = html(<StaffReportUnreadV4 id={id(9)} locale="zh-TW" canRecord />); assert.match(may, /report-correct-open/); assert.match(may, /產生新版本，先前的版本保留。/); assert.doesNotMatch(may, /NT\$/);
});
test("what the report couldn't deduct links only where the reader may go", () => {
  const note = { sum: "尚有 NT\$600 未扣", why: "因為收到的錢不夠。", unpaid: null, lines: [{ before: "先看", link: "管理費", after: "。", expenseId: null }, { before: "先看", link: "水龍頭", after: "。", expenseId: id(30) }] }, left = { note, ownerId: id(4) };
  for (const role of ["admin", "manager", "accountant", "maintenance"] as const) { const as = { ...session, role } as Session, text = page({ session: as, left });
    assert.equal(text.includes("/billing#management-fee"), permForPath(`/m/owners/${id(4)}/billing`) === "props.edit" && can(as, "props.edit"), role); assert.equal(text.includes(`/m/expenses/${id(30)}`), can(as, "exp.add"), role); assert.match(text, /尚有 NT\$600 未扣/); }
  assert.match(page({ left: { says: "目前無法顯示未扣的金額，請稍後再試一次。" } }), /statement-left-over"><p>目前無法顯示未扣/);
});
test("transfers and the owner's answer: the question is in plain sight, and only 月結 roles get the link to the records", () => {
  const replies = { statementId: id(9), transfers: [{ id: id(40), kind: "payout", effectiveDate: "2026-12-22", amount: "NT$59,300" }], replies: { latestVersionId: null, latestVersionNo: 1, confirmedCurrent: false, canReply: false, stale: false, displayedVersionId: null, hadEarlierConfirm: false,
    items: [{ id: id(41), versionNo: 1, kind: "dispute", body: "電費多算了", createdAt: "2026-12-04 09:00", byOwner: true }] } } as unknown as NonNullable<Props["replies"]>;
  const text = page({ replies }); assert.match(text, /轉帳<\/b><span class="b4-m">2026\/12\/22/); assert.match(text, /須產生新版本，報表才會更新/); assert.match(text, /<ul[^>]*data-testid="owner-report-history">.*電費多算了/); assert.doesNotMatch(text, /確認此版本|<details class="b4-fold"/);
  for (const role of ["admin", "manager", "accountant", "maintenance"] as const) { const as = { ...session, role } as Session; assert.equal(page({ session: as, replies }).includes("/m/statements/transfers"), can(as, "month.close"), role); }
});
test("屋主轉帳紀錄: one owner per choice, and a reversal only for what isn't reversed", () => {
  const header = (n: number, more: object = {}) => ({ id: id(n), property_id: id(5), kind: "owner_payout", reverses_transaction_id: null, created_by: id(2), currency: "TWD", minor_unit: 2, effective_date: "2026-12-22", created_at: "2026-12-22 02:00:00+00", description: "11 月應匯", reason: null, ...more });
  const view = { options: [{ propertyId: id(5), ownerId: id(4), property: "測試公寓", owner: "測試屋主", currency: "TWD", minorUnit: 2, archiveState: "active", periods: [{ from: "2026-01-01", to: null }] }],
    records: [{ amountMinor: "5930000", ownerId: id(4), header: header(50) }, { amountMinor: "100000", ownerId: id(4), header: header(51) }, { amountMinor: "100000", ownerId: id(4), header: header(52, { kind: "reversal", reverses_transaction_id: id(51), reason: "金額寫錯" }) }] };
  const label = (amount: string) => ({ amount, createdAt: "2026-12-22 10:00", recorder: "會計測試" }), scope = { userId: id(2), orgId: id(1), liveOrgId: id(1), environment: "live" };
  const text = html(<OwnerTransfersV4 view={view as never} locale="zh-TW" scope="s" expectedScope={scope as never} labels={{ [id(50)]: label("NT$59,300"), [id(51)]: label("NT$1,000"), [id(52)]: label("NT$1,000") }} />);
  assert.match(text, /測試屋主（測試公寓）<\/option>/); assert.equal(count(text, "owner-transfer-record"), 3); assert.equal(count(text, ">沖銷紀錄</button>"), 1); assert.match(text, /已沖銷/); assert.match(text, /原因：金額寫錯/); assert.doesNotMatch(text, /已封存/);
  const sold = { ...view, options: view.options.map(option => ({ ...option, archiveState: "archived" })) }; assert.equal(count(html(<OwnerTransfersV4 view={sold as never} locale="zh-TW" scope="s" expectedScope={scope as never} labels={{}} />), "已封存"), 4, "in the choice and in each of the three records"); assert.doesNotMatch(text, /<dialog|00000000-0000-4000-8000-000000000050/);
});
test("without the switch the pages are today's: 4.0 only returns early, after consent and the report's own read", () => {
  const report = readFileSync("src/app/m/statements/[id]/page.tsx", "utf8"), transfers = readFileSync("src/app/m/statements/transfers/page.tsx", "utf8");
  assert.ok(report.indexOf("requireCurrentConsent(") < report.indexOf("await statementDetail(") && report.indexOf("await statementDetail(") < report.indexOf("await pageBrandV4")); assert.equal(count(report, "await pageBrandV4"), 1);
  assert.ok(transfers.indexOf("if (!view) notFound()") < transfers.indexOf("await pageBrandV4")); assert.equal(count(transfers, "await pageBrandV4"), 1);
});
