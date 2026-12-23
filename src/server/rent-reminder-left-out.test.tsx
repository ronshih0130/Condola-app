import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Mgt180BillsCard } from "../components/v3/m/leases/mgt180-view";
import type { Mgt180Bill } from "./mgt180-lease-page";

// MGT-216-AC1: which bills carry the line. Who is named is tested on a database (rent-reminder-left-out.integration.test.tsx).
(globalThis as typeof globalThis & { React?: typeof React }).React = React;
const LEASE = "11111111-1111-4111-8111-111111111111";
const statuses = ["overdue", "partial", "due_today", "future", "reported", "paid", "stopped"] as const;
const bills = statuses.map((status, n): Mgt180Bill => ({ leaseId: LEASE, month: `2026-0${n + 1}`, place: "", tenantName: null, currency: "TWD", dueDate: `2026-0${n + 1}-05`,
  totalMinor: "100000", confirmedMinor: status === "paid" ? "100000" : status === "partial" ? "40000" : "0", remainingMinor: "60000", propertyToday: "2026-05-01", status, reportId: null }));
const card = (noReminder?: string[]) => renderToStaticMarkup(<Mgt180BillsCard id={LEASE} bills={bills} payRecord signingComplete signingLink={false} noReminder={noReminder} />);

test("the line stands under every unpaid bill without a report, and under no other", () => {
  const under = card(["王一", "陳二"]).split('class="v3-lease-bill"').slice(1).filter(row => row.includes("bill-no-reminder")).map(row => /data-status="([a-z_]+)"/.exec(row)![1]);
  assert.deepEqual(under.sort(), ["due_today", "future", "overdue", "partial"], "MGT216_UNPAID_BILLS");
  assert.match(card(["王一", "陳二"]), />王一、陳二尚未加入租多啦，不會收到繳款提醒 Email。如需提醒，請直接聯絡。<\/span>/);
  assert.doesNotMatch(card([]), /bill-no-reminder/); assert.doesNotMatch(card(), /bill-no-reminder/);
});
test("the adopted sentences, with a name exactly as it is written", async () => {
  const { rentReminderLeftOut } = await import("../i18n/lanes/rent-reminder-left-out");
  assert.equal(rentReminderLeftOut(["$& A"], "en"), "$& A hasn't joined Condola and won't get payment reminders by Email. If a reminder is needed, contact them directly.");
});
