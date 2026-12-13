import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { bellKindTitle, NotificationContextLine, NotificationListV3 } from "../components/v3/notifications/notifications";
import { NotificationCenter } from "../components/notification-center";
import { eventCopy } from "../i18n/lanes/brand-v3-email";
import { centerCopy } from "../i18n/lanes/notification-center";
import { MGT169_BELL_TITLE, rejectedReportBellReady, rejectedReportBellTitle } from "../i18n/lanes/brand-v3-mgt169";
import { rejectReport } from "./b169-reject";
import { B120_CENTER_KINDS, ESIGN_CENTER_KINDS, type CenterPageV3 } from "./notification-center";
import type { Session } from "./types";

// MGT-169 J3 bell (TEN-53-AC7; Ron 2026-11-30 「B」, hub stories.md § MGT-169 build clarifications, "Bell for a rejected
// report"): unit and source pins. The database proof (every delivery flag ON, zero outbound, one bell row for the payer
// only) is src/server/mgt169-bell.integration.test.ts.
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ORG = id(3);
const manager: Session = { userId: id(1), sessionId: id(2), orgId: ORG, liveOrgId: ORG, environment: "live", kind: "staff", role: "manager",
  locale: "zh-TW", calendar: "gregorian", leaseId: null, name: "陳美玲", email: "" };
const yes = async () => true;

test("J3 bell (P52): the approved 3.0 title is 「繳款回報未通過」 (Ron 2026-11-30 「A 「繳款回報未通過」 (Recommended)」), so the bell is ready", () => {
  // Spec-Change: hub #283 (Ron 「Payment received／Payment not confirmed (Recommended)」)
  assert.deepEqual(MGT169_BELL_TITLE, { "zh-TW": "繳款回報未通過", en: "Payment not confirmed" });
  assert.equal(rejectedReportBellTitle("zh-TW"), "繳款回報未通過");
  assert.equal(rejectedReportBellTitle("en"), "Payment not confirmed");
  assert.equal(rejectedReportBellReady(), true);
  // The bell follows the zh-TW title (the pilot is zh-TW): withdrawn, it closes again; EN alone never opens it.
  assert.equal(rejectedReportBellReady({ "zh-TW": null, en: "Payment not confirmed" }), false);
});

test("J3 bell: the 3.0 不通過 asks the quiet writer for the bell by default; refused paths never reach the writer", async () => {
  const calls: unknown[][] = [];
  const reject = async (...args: unknown[]) => { calls.push(args); };
  assert.deepEqual(await rejectReport(manager, { paymentId: id(7), reason: "原因" }, { available: yes, reject: reject as never }), { ok: true });
  assert.deepEqual(calls.at(-1)?.slice(1), [id(7), "原因", { quiet: true, bell: true }], "the bell is always the quiet writer, never the legacy one");
  assert.deepEqual(await rejectReport(manager, { paymentId: id(7), reason: "原因" }, { available: yes, reject: reject as never, bell: false }), { ok: true });
  assert.deepEqual(calls.at(-1)?.slice(1), [id(7), "原因", { quiet: true, bell: false }]);
  // A failed availability lookup: refused before the writer, bell or not.
  const before = calls.length;
  assert.deepEqual(await rejectReport(manager, { paymentId: id(7), reason: "原因" }, { available: async () => false, reject: reject as never }), { ok: false, reason: "failed" });
  assert.equal(calls.length, before);
});

test("J3 bell: 「繳款回報未通過」 shows for the rejected-report kind on 3.0; the pre-3.0 list keeps 「付款回報已退回」", () => {
  assert.equal(bellKindTitle("payment_rejected", "zh-TW"), "繳款回報未通過");
  // Spec-Change: hub #283 (Ron 「Payment received／Payment not confirmed (Recommended)」)
  assert.equal(bellKindTitle("payment_rejected", "en"), "Payment not confirmed");
  // Spec-Change: hub #283 (Ron 「Payment received／Payment not confirmed (Recommended)」)
  for (const kind of ["rent_due", "rent_overdue", "rent_manual", "payment_reversed", "vendor_job_assigned", ...ESIGN_CENTER_KINDS, ...B120_CENTER_KINDS] as const)
    for (const locale of ["zh-TW", "en"] as const)
      assert.equal(bellKindTitle(kind, locale), centerCopy(locale).kinds[kind], `${kind} keeps its ${locale} label`);
  // The pre-3.0 kind label itself is unchanged.
  assert.equal(centerCopy("zh-TW").kinds.payment_rejected, "付款回報已退回");
  assert.equal(centerCopy("en").kinds.payment_rejected, "Payment report returned");
  const item = { recipient_id: id(9), kind: "payment_rejected" as const, occurred_at: "2090-04-03T01:00:00Z", read_at: null };
  const now = new Date("2090-04-03T02:00:00Z");
  // 3.0 list (N-TEN): the approved title with the 「{物件}・{多久前}」 sub-line.
  const page: CenterPageV3 = { continuation: null, items: [{ ...item, place: "Synthetic", unit_label: null, org_timezone: "Asia/Taipei" }] };
  const v3 = renderToStaticMarkup(<NotificationListV3 page={page} locale="zh-TW" party="t" action="/x" now={now} empty={null} />);
  assert.match(v3, /<span class="noti-title">繳款回報未通過<\/span><span class="noti-sub">Synthetic・1 小時前<\/span>/);
  assert.doesNotMatch(v3, /付款回報已退回/);
  const v3En = renderToStaticMarkup(<NotificationListV3 page={page} locale="en" party="t" action="/x" now={now} empty={null} />);
  assert.match(v3En, /<span class="noti-title">Payment not confirmed<\/span>/);
  assert.doesNotMatch(v3En, /Payment report returned/);
  // 3.0 繳款 landing line (PLT-43-AC8) after opening the row.
  const line = renderToStaticMarkup(<NotificationContextLine context={{ kind: "payment_rejected", at: item.occurred_at, zone: "Asia/Taipei" }} locale="zh-TW" now={now} />);
  assert.match(line, /通知：繳款回報未通過・/);
  // Pre-3.0 center page: unchanged (a read row, so no mark form needs a router).
  const legacy = renderToStaticMarkup(<NotificationCenter page={{ items: [{ ...item, read_at: item.occurred_at }], continuation: null }} locale="zh-TW" kind="human" />);
  assert.match(legacy, /<p>付款回報已退回<\/p>/);
  assert.doesNotMatch(legacy, /繳款回報未通過/);
  const legacyEn = renderToStaticMarkup(<NotificationCenter page={{ items: [{ ...item, read_at: item.occurred_at }], continuation: null }} locale="en" kind="human" />);
  assert.match(legacyEn, /<p>Payment report returned<\/p>/);
  assert.doesNotMatch(legacyEn, /Payment not confirmed/);
});

test("TEN-53-AC7 J3 slice 3: the confirmed report uses the Round 26 title and Ron's approved English on 3.0 only (hub #283)", () => {
  assert.equal(bellKindTitle("payment_confirmed", "zh-TW"), "繳款回報已確認");
  assert.equal(bellKindTitle("payment_confirmed", "zh-TW"), eventCopy.payment_confirmed.subject);
  assert.equal(bellKindTitle("payment_confirmed", "en"), "Payment received");
  const item = { recipient_id: id(10), kind: "payment_confirmed" as const, occurred_at: "2090-04-03T01:00:00Z", read_at: null };
  const now = new Date("2090-04-03T02:00:00Z");
  const page: CenterPageV3 = { continuation: null, items: [{ ...item, place: "Synthetic", unit_label: null, org_timezone: "Asia/Taipei" }] };
  for (const [locale, approved, old] of [
    ["zh-TW", "繳款回報已確認", "付款紀錄已確認"],
    ["en", "Payment received", "Payment record confirmed"],
  ] as const) {
    const v3 = renderToStaticMarkup(<NotificationListV3 page={page} locale={locale} party="t" action="/x" now={now} empty={null} />);
    assert.ok(v3.includes(`<span class="noti-title">${approved}</span><span class="noti-sub">Synthetic・`));
    assert.ok(!v3.includes(old));
    const line = renderToStaticMarkup(<NotificationContextLine context={{ kind: item.kind, at: item.occurred_at, zone: "Asia/Taipei" }} locale={locale} now={now} />);
    assert.ok(line.includes(approved));
    assert.ok(!line.includes(old));
    assert.equal(centerCopy(locale).kinds.payment_confirmed, old);
    const legacy = renderToStaticMarkup(<NotificationCenter page={{ items: [{ ...item, read_at: item.occurred_at }], continuation: null }} locale={locale} kind="human" />);
    assert.ok(legacy.includes(`<p>${old}</p>`));
    assert.ok(!legacy.includes(approved));
  }
});

test("J3 bell (P56, source pin): the bell adds only the B-028 center ticket; the producer and every outbound writer stay out of the quiet path", () => {
  const writer = readFileSync("src/server/domain.ts", "utf8");
  const body = writer.slice(writer.indexOf("export async function rejectPayment"), writer.indexOf("export async function rejectOwnerPayment"));
  assert.match(body, /const center=options\.quiet && !options\.bell \? null : await beginPaymentCenter\(/);
  assert.match(body, /if \(!options\.quiet\) await producePaymentResultEvent\(client,session,paymentId\);/, "quiet never produces a notification event, bell or not");
  assert.doesNotMatch(body, /options\.bell[^;]*producePaymentResultEvent/);
  // Spec-Change: OWN-38-AC9, hub c6e07c92. The submitted-only fixed-row
  // mutation is now one helper shared with O-PAY, not a second implementation.
  const mutation = writer.slice(writer.indexOf("async function mutateQuietPaymentRejection"), writer.indexOf("export async function rejectPayment"));
  assert.match(body,/await mutateQuietPaymentRejection\(/);
  assert.match(mutation,/reportRowSql\(leaseEnd\)/);
  assert.match(mutation,/status='rejected',rejected_reason=\$2,rejected_row_invoice_id=\$4[\s\S]*status='submitted'/);
  assert.doesNotMatch(mutation,/producePaymentResultEvent|emitPaymentResult|allocat|ledger/i);
  const owner = writer.slice(writer.indexOf("export async function rejectOwnerPayment"),writer.indexOf("// Property and owner spreadsheets"));
  assert.match(owner,/await beginPaymentCenter\(client,session,\{leaseId,paymentId,action:"reject"\}\)/);
  assert.match(owner,/await mutateQuietPaymentRejection\(/);
  assert.match(owner,/await emitQuietPaymentRejection\(/);
  assert.doesNotMatch(owner,/\brejectPayment\(|\bproducePaymentResultEvent\(|\bemitPaymentResult\(/);
  // The center ticket's own writes: the occurrence, the center event, its recipients and the usage meter. Nothing
  // an email, LINE, SMS or push worker reads (those read app.b028_notification_*, app.b028_delivery_*, app.b033_*,
  // app.b037_*, app.b038_*, app.b039_*, app.b120_* and public.notifications / deliveries / email_log).
  const center = readFileSync("src/server/payment-center-events.ts", "utf8");
  const ticket = center.slice(center.indexOf("export async function beginPaymentCenter"), center.indexOf("export async function producePaymentResultEvent"));
  const inserts = [...ticket.matchAll(/INSERT INTO ([a-z0-9_.]+)/g)].map(m => m[1]).sort();
  assert.deepEqual(inserts, ["app.b017_occurrences", "app.b028_center_events", "app.b028_center_recipients"]);
  assert.doesNotMatch(ticket, /produceNotificationEvent|enqueueDelivery|sendMail|\.push\(|fetch\(/);
});
