import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { mgt202 } from "../../../../i18n/lanes/brand-v3-mgt202";
import { fullBillView, parseFullBillRow } from "../../../../server/j32-full-bill-preview";
import type { Mgt180Lease } from "../../../../server/mgt180-lease-page";
import type { CenterPageV3 } from "../../../../server/notification-center";
import { NotificationListV3 } from "../../notifications/notifications";
import { BillsV4 } from "../../../v4/bills";
import { FullBillsPage, fullBillFailureMessage } from "../money/full-bills";
import { mgt180LineOne, mgt180MoveOutHref } from "./mgt180-rules";
import { Mgt180Header, Mgt180TermsCard } from "./mgt180-view";

// MGT-202: what the lease page, the bill list and the tenant's notifications show. The form itself is in move-out-form-mounted.
const LEASE = "11111111-1111-4111-8111-111111111111", room = { label: "A 房", href: "/m/units/room/r" }, open = `/m/leases/${LEASE}?edit=moveout#lease-terms`;
const strip = (html: string) => html.replace(/<[^>]+>/g, "");
const lease = (over: Partial<Mgt180Lease>) => ({ id: LEASE, status: "active", esign: "imported", currency: "TWD", rentMinor: "1200000", depositMinor: "2400000", rentFrequency: "monthly", dueDay: 5,
  startDate: "2026-01-01", endDate: "2026-12-01", movedOutOn: null, terminatedOn: null, propertyToday: "2026-12-22", ...over }) as Mgt180Lease;
const row = (over: Partial<Mgt180Lease>) => renderToStaticMarkup(<Mgt180TermsCard id={LEASE} lease={lease(over)} lessor="安和管理" room={room} edit={false} locked depositTab={false} />);

test("MGT-202-AC1: the row says none or the day, and only someone who may save gets the link", () => {
  assert.equal(mgt180MoveOutHref(LEASE), open);
  assert.doesNotMatch(row({}), /搬離日/, "switch off");
  assert.match(strip(row({ moveOut: { act: true } })), /搬離日尚未登記\s*登記搬離日/);
  assert.match(row({ moveOut: { act: true } }), new RegExp(`href="${open.replace("?", "\\?")}"`));
  assert.match(strip(row({ moveOut: { act: true }, movedOutOn: "2026-12-10" })), /搬離日2026-12-10\s*更正/);
  const readOnly = row({ moveOut: { act: false } });
  assert.match(strip(readOnly), /搬離日尚未登記/);
  assert.doesNotMatch(readOnly, /edit=moveout/);
});

test("MGT-202-AC1: the first line of a lease past its end date carries the link", () => {
  const line = mgt180LineOne({ lease: lease({}), tenants: [{ name: "陳小姐" }], signingLead: null, notJoined: [] });
  const header = (link?: { href: string; text: string }) => renderToStaticMarkup(<Mgt180Header id={LEASE} crumb="租約 › 合成物件・陳小姐" title="合成物件 A 房" line={line} lineLink={link} urgent={null}
    tenant={{ name: "陳小姐", href: "/m/tenants/t" }} room={room} menu={[]} tabs={["summary"]} current="summary" />);
  assert.match(strip(header({ href: open, text: mgt202.record })), /陳小姐住A 房，租約已於 2026-12-01 到期。 登記搬離日/);
  assert.doesNotMatch(header(), /登記搬離日/);
});

test("MGT-202-AC1: the bill list says the move-out date isn't recorded and links to the form for whoever may record it", () => {
  const part = (kind: string) => ({ kind, state: kind === "rent" ? "ready" : "not_applicable", amountMinor: kind === "rent" ? "1200000" : null, reasonCode: null, periodStart: null, periodEnd: null, calculation: null });
  const raw = (over: Record<string, unknown>) => parseFullBillRow({ leaseId: LEASE, place: "合成物件 A 房", tenant: "陳小姐", state: "ready", reason: null, currency: "TWD", periodStart: "2026-12-01", periodEnd: "2026-12-31",
    firstBill: false, moveInDate: null, moveOutDate: null, pastEndDate: false, parts: ["rent", "electricity", "deposit", "other"].map(part), totalMinor: "1200000", digest: "a".repeat(64), ...over });
  const view = fullBillView({ state: "ready", month: "2026-12", rows: [raw({ pastEndDate: true }), raw({ leaseId: LEASE.replace("1", "2"), state: "unsupported", reason: "move_out_unconfirmed", parts: [], totalMinor: null, digest: null }),
    raw({ leaseId: LEASE.replace("1", "3") })] });
  view.rows.find(r => r.pastEndDate)!.endDate = "2026-12-01";
  const html = renderToStaticMarkup(<FullBillsPage view={view} locale="zh-TW" moveOut={{ act: true }} />);
  assert.match(strip(html), /12\/1 到期・尚未登記搬離日/);
  assert.match(strip(html), /預定搬離日已過，尚未登記搬離日。請先在租約登記。/);
  assert.equal(html.match(/data-testid="bills-record-move-out"/g)?.length, 2);
  assert.ok(html.includes(`href="${open}"`));
  const without = renderToStaticMarkup(<FullBillsPage view={view} locale="zh-TW" moveOut={{ act: false }} />);
  assert.match(strip(without), /尚未登記搬離日/);
  assert.doesNotMatch(without, /edit=moveout/);
  const en = strip(renderToStaticMarkup(<FullBillsPage view={view} locale="en" moveOut={{ act: true }} />));
  assert.match(en, /Record move-out date/);
  assert.match(en, /Ended .{3,8} · Move-out date not recorded/);
  assert.match(en, /The planned move-out date has passed and no move-out date is recorded\. Please record it on the lease first\./);
  // Switch off: nobody can record a day on the lease, so the words stay as they were.
  const off = strip(renderToStaticMarkup(<FullBillsPage view={view} locale="zh-TW" />));
  assert.match(off, /12\/1 到期・尚未記錄退租/);
  assert.match(off, /預定退租日已過，尚未確認退租。請先在租約確認。/);
  assert.doesNotMatch(off, /搬離日/);
});

test("MGT-169 item 9: the next lease of the same home has started, so the row says why there is no bill; the last sentence and the link only for whoever may record the day", () => {
  const view = (home: "room" | "unit") => {
    const v = fullBillView({ state: "ready", month: "2027-01", rows: [parseFullBillRow({ leaseId: LEASE, place: "合成物件 A 房", tenant: "陳小姐", state: "unsupported", reason: `next_lease_${home}`, currency: "TWD", periodStart: "2027-01-01", periodEnd: "2027-01-31",
      firstBill: false, moveInDate: null, moveOutDate: null, pastEndDate: true, parts: [], totalMinor: null, digest: null })] });
    v.rows[0].endDate = "2026-12-31";
    return v;
  };
  const say = { room: "此租約已於 12/31 到期，同一房間的下一份租約也已開始，因此不開立帳單。", unit: "此租約已於 12/31 到期，同一單位的下一份租約也已開始，因此不開立帳單。" }, last = "如租客已搬離，請登記搬離日。";
  for (const home of ["room", "unit"] as const) for (const List of [FullBillsPage, BillsV4]) {
    const show = (moveOut?: { act: boolean }, locale: "zh-TW" | "en" = "zh-TW") => renderToStaticMarkup(<List view={view(home)} locale={locale} moveOut={moveOut} />), act = show({ act: true });
    assert.ok(strip(act).includes(say[home] + last), home); assert.ok(act.includes(`href="${open}"`));
    assert.doesNotMatch(strip(act), /尚未登記搬離日/, "said once");
    for (const without of [show({ act: false }), show()]) { assert.ok(strip(without).includes(say[home])); assert.ok(!strip(without).includes(last)); assert.doesNotMatch(without, /edit=moveout/); assert.doesNotMatch(strip(without), /尚未記錄退租/); }
    assert.match(strip(show({ act: true }, "en")), new RegExp(`This lease ended on 12/31 and the next lease for the same ${home} has started, so no bill is made\\. If the tenant has left, record the move-out date\\.`));
  }
  // The plan changed under an open page: the failure line has no date at hand.
  assert.equal(fullBillFailureMessage("next_lease_room", "zh-TW"), "此租約已到期，同一房間的下一份租約也已開始，因此不開立帳單。");
});

test("MGT-169 item 9: the row also names the electricity that is on no bill, months that join up as one span, and says nothing when there is none; what to do only for whoever may record the day, and only where the settlement will list it", () => {
  const month = (start: string, end: string, state = "pending_confirmation", code = "electricity_after_lease_end") => ({ kind: "electricity", state, amountMinor: null, reasonCode: state === "pending_confirmation" ? code : state, periodStart: start, periodEnd: end, calculation: null });
  const show = (List: typeof FullBillsPage | typeof BillsV4, parts: unknown[], locale: "zh-TW" | "en" = "zh-TW", act = true) => {
    const v = fullBillView({ state: "ready", month: "2027-02", rows: [parseFullBillRow({ leaseId: LEASE, place: "合成物件 A 房", tenant: "陳小姐", state: "unsupported", reason: "next_lease_room", currency: "TWD", periodStart: "2027-02-01", periodEnd: "2027-02-28",
      firstBill: false, moveInDate: null, moveOutDate: null, pastEndDate: true, parts, totalMinor: null, digest: null })] });
    v.rows[0].endDate = "2026-12-31"; return strip(renderToStaticMarkup(<List view={v} locale={locale} moveOut={{ act }} />));
  };
  for (const List of [FullBillsPage, BillsV4]) {
    for (const [parts, days] of [[[month("2026-12-01", "2026-12-31")], "12/1–12/31"], [[month("2027-01-01", "2027-01-15"), month("2026-12-01", "2026-12-31")], "12/1–1/15"],
      [[month("2026-10-01", "2026-10-31"), month("2026-12-01", "2026-12-31")], "10/1–10/31、12/1–12/31"]] as const)
      assert.ok(show(List, [...parts]).includes(`如租客已搬離，請登記搬離日。尚有 ${days} 的電費未列帳。登記搬離日後，請在退租結算處理。`), days);
    // Somebody who can't record the day, or electricity the settlement won't list: only that it waits.
    const changed = month("2026-12-01", "2026-12-31", "pending_confirmation", "electricity_changed");
    for (const text of [show(List, [month("2026-12-01", "2026-12-31")], "zh-TW", false), show(List, [changed]), show(List, [month("2026-11-01", "2026-11-30"), changed])]) {
      assert.match(text, /尚有 1[12]\/1–12\/31 的電費未列帳。/); assert.doesNotMatch(text, /退租結算/);
    }
    for (const parts of [[], [month("2026-12-01", "2026-12-31", "deducted_from_deposit")]]) assert.doesNotMatch(show(List, parts), /未列帳/);
    assert.ok(show(List, [month("2026-12-01", "2026-12-31")], "en").includes("Once the move-out date is recorded, handle it in the move-out settlement."));
  }
});

test("MGT-202-AC6: the tenant's list shows the day as the title and the sentence under it", () => {
  const page: CenterPageV3 = { continuation: null, items: [{ recipient_id: LEASE, kind: "move_out_date_changed", occurred_at: "2026-12-22T01:00:00Z", read_at: null, place: "合成物件", unit_label: null, org_timezone: "Asia/Taipei",
    title: "搬離日：2026-12-10", lines: ["安和管理已登記你在合成物件的搬離日。如日期有誤，請聯絡安和管理。"] }] };
  const html = renderToStaticMarkup(<NotificationListV3 page={page} locale="zh-TW" party="t" action="/x" now={new Date("2026-12-22T02:00:00Z")} empty={null} />);
  assert.match(html, /noti-title">搬離日：2026-12-10<\/span><span class="noti-line">安和管理已登記你在合成物件的搬離日。如日期有誤，請聯絡安和管理。<\/span>/);
});
