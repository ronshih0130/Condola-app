import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { bellKindTitle, NotificationListV3 } from "../components/v3/notifications/notifications";
import { MGT169_BELL_TITLE_PLACEHOLDER, rejectedReportBellReady, rejectedReportBellTitle } from "../i18n/lanes/brand-v3-mgt169";
import { rejectReport } from "./b169-reject";
import type { CenterPageV3 } from "./notification-center";
import type { Session } from "./types";

// MGT-169 J3 bell (TEN-53-AC7; Ron 2026-11-30 「B」, hub stories.md § MGT-169 build clarifications, "Bell for a rejected
// report"): unit and source pins. The database proof (every delivery flag ON, zero outbound, one bell row for the payer
// only) is src/server/mgt169-bell.integration.test.ts.
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ORG = id(3);
const manager: Session = { userId: id(1), sessionId: id(2), orgId: ORG, liveOrgId: ORG, environment: "live", kind: "staff", role: "manager",
  locale: "zh-TW", calendar: "gregorian", leaseId: null, name: "陳美玲", email: "" };
const yes = async () => true;

test("J3 bell (P52): no 3.0 bell title is approved yet, so the title is a null placeholder and the bell is not ready", () => {
  assert.deepEqual(MGT169_BELL_TITLE_PLACEHOLDER, { "zh-TW": null, en: null }, "do not invent a title; the Design Session supplies it");
  assert.equal(rejectedReportBellTitle("zh-TW"), null);
  assert.equal(rejectedReportBellTitle("en"), null);
  assert.equal(rejectedReportBellReady(), false);
  // Once a zh-TW title is approved the bell opens (the pilot is zh-TW; EN waits for its own review).
  assert.equal(rejectedReportBellReady({ "zh-TW": "TITLE", en: null }), true);
  assert.equal(rejectedReportBellReady({ "zh-TW": null, en: "TITLE" }), false);
});

test("J3 bell: the 3.0 不通過 asks the writer for the bell only when it is ready (default: placeholder → no bell)", async () => {
  const calls: unknown[][] = [];
  const reject = async (...args: unknown[]) => { calls.push(args); };
  assert.deepEqual(await rejectReport(manager, { paymentId: id(7), reason: "原因" }, { available: yes, reject: reject as never }), { ok: true });
  assert.deepEqual(calls.at(-1)?.slice(1), [id(7), "原因", { quiet: true, bell: false }]);
  assert.deepEqual(await rejectReport(manager, { paymentId: id(7), reason: "原因" }, { available: yes, reject: reject as never, bell: true }), { ok: true });
  assert.deepEqual(calls.at(-1)?.slice(1), [id(7), "原因", { quiet: true, bell: true }], "the bell is always the quiet writer, never the legacy one");
  // payment_results_v2 ON (or a failed lookup): refused before the writer, bell or not.
  const before = calls.length;
  assert.deepEqual(await rejectReport(manager, { paymentId: id(7), reason: "原因" }, { available: async () => false, reject: reject as never, bell: true }), { ok: false, reason: "failed" });
  assert.equal(calls.length, before);
});

test("J3 bell: the 3.0 list keeps today's label while the title is the placeholder, and uses the approved title once set", () => {
  assert.equal(bellKindTitle("payment_rejected", "zh-TW"), "付款回報已退回", "unchanged until the Design Session answers");
  assert.equal(bellKindTitle("payment_rejected", "en"), "Payment report returned");
  assert.equal(bellKindTitle("payment_rejected", "zh-TW", { "zh-TW": "TITLE", en: null }), "TITLE");
  assert.equal(bellKindTitle("payment_rejected", "en", { "zh-TW": "TITLE", en: null }), "Payment report returned", "EN falls back until its own review");
  assert.equal(bellKindTitle("payment_confirmed", "zh-TW", { "zh-TW": "TITLE", en: null }), "付款紀錄已確認", "other kinds never change");
  const page: CenterPageV3 = { continuation: null, items: [{ recipient_id: id(9), kind: "payment_rejected", occurred_at: "2090-04-03T01:00:00Z", read_at: null,
    place: "Synthetic", unit_label: null, org_timezone: "Asia/Taipei" }] };
  const html = renderToStaticMarkup(<NotificationListV3 page={page} locale="zh-TW" party="t" action="/x" now={new Date("2090-04-03T02:00:00Z")} empty={null} />);
  assert.match(html, /<span class="noti-title">付款回報已退回<\/span>/);
});

test("J3 bell (P56, source pin): the bell adds only the B-028 center ticket; the producer and every outbound writer stay out of the quiet path", () => {
  const writer = readFileSync("src/server/domain.ts", "utf8");
  const body = writer.slice(writer.indexOf("export async function rejectPayment"), writer.indexOf("// Property and owner spreadsheets"));
  assert.match(body, /const center=options\.quiet && !options\.bell \? null : await beginPaymentCenter\(/);
  assert.match(body, /if \(!options\.quiet\) await producePaymentResultEvent\(client,session,paymentId\);/, "quiet never produces a notification event, bell or not");
  assert.doesNotMatch(body, /options\.bell[^;]*producePaymentResultEvent/);
  // The center ticket's own writes: the occurrence, the center event, its recipients and the usage meter. Nothing
  // an email, LINE, SMS or push worker reads (those read app.b028_notification_*, app.b028_delivery_*, app.b033_*,
  // app.b037_*, app.b038_*, app.b039_*, app.b120_* and public.notifications / deliveries / email_log).
  const center = readFileSync("src/server/payment-center-events.ts", "utf8");
  const ticket = center.slice(center.indexOf("export async function beginPaymentCenter"), center.indexOf("export async function producePaymentResultEvent"));
  const inserts = [...ticket.matchAll(/INSERT INTO ([a-z0-9_.]+)/g)].map(m => m[1]).sort();
  assert.deepEqual(inserts, ["app.b017_occurrences", "app.b028_center_events", "app.b028_center_recipients"]);
  assert.doesNotMatch(ticket, /produceNotificationEvent|enqueueDelivery|sendMail|\.push\(|fetch\(/);
});
