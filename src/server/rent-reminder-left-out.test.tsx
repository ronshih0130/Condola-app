import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Mgt180BillsCard } from "../components/v3/m/leases/mgt180-view";
import type { Mgt180Bill } from "./mgt180-lease-page";
import type { RentReminderLeftOut } from "./rent-reminder-left-out";

// MGT-216-AC1: which bills carry the line. Who is named is tested on a database (rent-reminder-left-out.integration.test.tsx).
(globalThis as typeof globalThis & { React?: typeof React }).React = React;
const LEASE = "11111111-1111-4111-8111-111111111111";
const statuses = ["overdue", "partial", "due_today", "future", "reported", "paid", "stopped"] as const;
const bills = statuses.map((status, n): Mgt180Bill => ({ leaseId: LEASE, month: `2026-0${n + 1}`, place: "", tenantName: null, currency: "TWD", dueDate: `2026-0${n + 1}-05`,
  totalMinor: "100000", confirmedMinor: status === "paid" ? "100000" : status === "partial" ? "40000" : "0", remainingMinor: "60000", propertyToday: "2026-05-01", status, reportId: null }));
const left = (over: Partial<RentReminderLeftOut> = {}): RentReminderLeftOut => ({ notJoined: [], turnedOff: [], noEmail: [], fillHref: null, months: bills.map(bill => bill.month), ...over });
const card = (noReminder?: RentReminderLeftOut) => renderToStaticMarkup(<Mgt180BillsCard id={LEASE} bills={bills} payRecord signingComplete signingLink={false} noReminder={noReminder} />);
const rows = (html: string) => html.split('class="v3-lease-bill"').slice(1);

test("the line stands under every unpaid bill without a report, and under no other", () => {
  const two = card(left({ notJoined: ["王一", "陳二"] }));
  const under = rows(two).filter(row => row.includes("bill-no-reminder")).map(row => /data-status="([a-z_]+)"/.exec(row)![1]);
  assert.deepEqual(under.sort(), ["due_today", "future", "overdue", "partial"], "MGT216_UNPAID_BILLS");
  assert.match(two, />王一、陳二尚未加入租多啦，不會收到繳款提醒 Email。如需提醒，請直接聯絡。<\/span>/);
  assert.ok(card(left({ notJoined: ["$& A"] })).includes(">$&amp; A尚未加入租多啦"), "a name stands exactly as it is written");
  // MGT-216-AC5: only in the months with a bill for rent.
  assert.deepEqual(rows(card(left({ notJoined: ["王一"], months: ["2026-02", "2026-06"] }))).filter(row => row.includes("bill-no-reminder")).map(row => /data-month="([^"]+)"/.exec(row)![1]), ["2026-02"], "MGT216_RENT_MONTHS");
  assert.doesNotMatch(card(left({ fillHref: "/x" })), /bill-no-reminder/); assert.doesNotMatch(card(), /bill-no-reminder/);
});

test("MGT-216-AC1 to AC3: one line per reason, in the story's order; 補資料 stands with the missing Email", async () => {
  const all = left({ notJoined: ["王一"], noEmail: ["陳二", "林三"], turnedOff: ["張四"], fillHref: `/m/leases?lease=${LEASE}` });
  const first = rows(card(all)).find(row => row.includes("bill-no-reminder"))!.split('data-testid="bill-no-reminder"').slice(1).map(x => x.slice(x.indexOf(">") + 1).replace(/<\/span>[^]*/, ""));
  assert.equal(first[0], "王一尚未加入租多啦，不會收到繳款提醒 Email。如需提醒，請直接聯絡。");
  assert.match(first[1], new RegExp(`^陳二、林三沒有 Email，不會收到繳款提醒。如需提醒，請直接聯絡。 <a [^>]*href="/m/leases\\?lease=${LEASE}"[^>]*>補資料</a>$`));
  assert.deepEqual(first.slice(2), ["張四已關閉通知，不會收到繳款提醒。"]);
  assert.doesNotMatch(card({ ...all, fillHref: null }), /補資料/);
  const { rentReminderLines } = await import("../i18n/lanes/rent-reminder-left-out");
  const english = rentReminderLines(all, "en");
  assert.deepEqual(english.map(line => line.text), ["王一 hasn't joined Condola and won't get payment reminders by Email. If a reminder is needed, contact them directly.",
    "陳二 has no Email address and won't get payment reminders. If a reminder is needed, contact them directly.", "林三 has no Email address and won't get payment reminders. If a reminder is needed, contact them directly.",
    "張四 has turned off notifications and won't get payment reminders."]);
  assert.deepEqual(english.map(line => line.fill?.label), [undefined, undefined, "Add details", undefined]);
});

test("MGT-216-AC4: only the staff lease page reads who gets no reminder", () => {
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(f => f.isDirectory() ? files(`${dir}/${f.name}`) : /\.tsx?$/.test(f.name) && !/\.test\.tsx?$/.test(f.name) ? [`${dir}/${f.name}`] : []);
  const readers = files("src").filter(file => /tenantsWithoutRentReminder|app\.rent_reminder_mail_left_out/.test(readFileSync(file, "utf8"))).sort();
  assert.deepEqual(readers, ["src/app/m/leases/[id]/page.tsx", "src/components/v3/m/leases/mgt180-page.tsx", "src/server/mgt216-reviewed-edits.ts", "src/server/rent-reminder-left-out.ts"]);
  for (const file of readers) assert.doesNotMatch(readFileSync(file, "utf8"), /^["']use client["']/m, file);
});
