// MGT-200 and MGT-218-AC5: a repair's cost keeps the day the repair was completed, by the draft and by 「確認費用」. Real writers on a disposable
// clone, up to the owner's report and 收支報表 of both months. A report or a completion of last month is written today and then moved back.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { incomeExpenseExportData } from "./b3-income-report";
import { staffReopenRepair, completeVendorCase } from "./b097-vendor-close";
import { confirmCost } from "./confirm-cost-fixture";
import { query, tx } from "./db";
import { generateStatement } from "./domain";
import { approveExpense, createExpense } from "./expenses";
import { ORG_ID, USERS } from "./ids";
import { lockOwnerMonths } from "./owner-open-month";
import { saveRepairRecord } from "./repairs";
import { calculateStatement } from "./statement-calculation";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";
import { submitVendorReport } from "./vendor-repair";
import { hashVendorToken, newVendorToken } from "./vendor-repair-rules";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const originalUrl = process.env.DATABASE_URL!;
const staff: Session = { userId: USERS.admin, sessionId: randomUUID(), email: "admin@example.invalid", name: "Synthetic", kind: "staff", role: "admin", orgId: ORG_ID,
  liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
/** Last month's 28th, both months, today and three days on, in Taipei. */
let done: string, last: string, now: string, today: string, ahead: string;
const one = async (sql: string, values: unknown[] = []) => (await query<{ v: string }>(sql, values)).rows[0]?.v;
const insert = async (sql: string, values: unknown[]) => (await one(`${sql} RETURNING id::text AS v`, values))!;
const brand = (v3: boolean) => query("UPDATE organizations SET feature_flags=feature_flags || jsonb_build_object('brand_v3',$2::boolean) WHERE id=$1", [ORG_ID, v3]);

test.before(async () => {
  clone = await cloneTestDatabase(); process.env.DATABASE_URL = clone.url;
  await query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [staff.sessionId, staff.userId, randomUUID()]);
  await query(`UPDATE organizations SET plan_tier='beta',feature_flags=feature_flags||'{"vendor_dispatch":true,"vendor_link":true,"brand_v2":true,"brand_v3":true,"vendor_job_v3":true,"repair_approvals":false}'::jsonb WHERE id=$1`, [ORG_ID]);
  for (const key of ["vendor_link", "vendor_job_v3"]) await query(`INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)))
    ON CONFLICT (key) DO UPDATE SET value=excluded.value`, [key, ORG_ID]);
  await query("DELETE FROM month_closes WHERE org_id=$1", [ORG_ID]);
  [done, last, now, today, ahead] = Object.values((await query<Record<string, string>>(`SELECT to_char(m-interval '1 month','YYYY-MM')||'-28' AS a, to_char(m-interval '1 month','YYYY-MM') AS b,
    to_char(m,'YYYY-MM') AS c, d::text AS d, (d+3)::text AS e FROM (SELECT t::date AS d, date_trunc('month',t) AS m FROM (SELECT clock_timestamp() AT TIME ZONE 'Asia/Taipei' AS t) x) y`)).rows[0]);
});
test.after(async () => { try { await clone?.cleanup(); } finally { process.env.DATABASE_URL = originalUrl; } });

type Repair = { property: string; owner: string; ticket: string };
async function repair(): Promise<Repair> {
  const property = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei')", [ORG_ID, `Synthetic ${randomUUID()}`]);
  const owner = await insert("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Synthetic owner',true)", [ORG_ID]);
  await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, property, owner]);
  const ticket = await insert(`INSERT INTO maintenance_tickets(org_id,ticket_number,property_id,category,priority,status,title,currency)
    VALUES($1,(SELECT coalesce(max(ticket_number),0)+1 FROM maintenance_tickets WHERE org_id=$1),$2,'other','normal','assigned','Synthetic repair','TWD')`, [ORG_ID, property]);
  return { property, owner, ticket };
}
/** A vendor reported NT$1,800 today, or on `on` half an hour after midnight in Taipei, when the day in UTC is still the one before. */
async function reported(on?: string, planned?: string) {
  const f = await repair(), token = newVendorToken();
  const vendor = await insert("INSERT INTO contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade) VALUES($1,true,'Synthetic vendor','+886900000218','plumbing')", [ORG_ID]);
  await query("UPDATE maintenance_tickets SET assigned_vendor_contact_id=$2, scheduled_on=$3::date WHERE id=$1", [f.ticket, vendor, planned ?? null]);
  const job = await insert(`INSERT INTO repair_vendor_jobs(org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,scope,sharing_approved_at,shared_description,vendor_contact_id)
    VALUES($1,$2,'Synthetic vendor','+886900000218','daytime',$3,now()+interval '1 day','case_collaboration',now(),'Synthetic repair',$4)`, [ORG_ID, f.ticket, hashVendorToken(token), vendor]);
  await query("INSERT INTO app.b105_vendor_job_decisions(vendor_job_id,org_id,ticket_id,decision,request_id) VALUES($1,$2,$3,'accepted',$4)", [job, ORG_ID, f.ticket, randomUUID()]);
  const file = randomUUID();
  await query("INSERT INTO files(id,org_id,storage_bucket,storage_path,file_name,mime_type,size_bytes) VALUES($1,$2,'ticket-photos-private',$3,'after.jpg','image/jpeg',100)", [file, ORG_ID, `org/${ORG_ID}/tickets/${f.ticket}/${file}.jpg`]);
  await query("INSERT INTO ticket_attachments(org_id,ticket_id,file_id,is_internal,vendor_job_id,phase) VALUES($1,$2,$3,false,$4,'after')", [ORG_ID, f.ticket, file, job]);
  await submitVendorReport(token, { done: true, cost: "1800" });
  if (on) {
    await query("UPDATE maintenance_tickets SET completed_on=greatest($2::date, scheduled_on) WHERE id=$1", [f.ticket, on]);
    await query("UPDATE repair_vendor_jobs SET reported_at=($2||' 00:30')::timestamp AT TIME ZONE 'Asia/Taipei' WHERE id=$1", [job, on]);
  }
  return { ...f, job, token };
}
const save = (f: Repair, costBearer: string, dates: { completedOn?: string; scheduledOn?: string; status?: string }, finalCost = "1800", postExpense = true) =>
  saveRepairRecord(staff, f.ticket, { status: dates.status ?? "resolved", note: "", internal: false, estimated: "", finalCost, costBearer, scheduledOn: dates.scheduledOn ?? "", completedOn: dates.completedOn ?? "", postExpense });
/** [its day, the later month it counts in] */
const dated = async (f: Repair) => {
  const { rows } = await query<{ id: string; day: string; month: string | null }>("SELECT id::text, incurred_on::text AS day, to_char(report_month,'YYYY-MM') AS month FROM expenses WHERE org_id=$1 AND ticket_id=$2 AND status<>'void'", [ORG_ID, f.ticket]);
  assert.equal(rows.length, 1, "one expense");
  return { id: rows[0].id, on: [rows[0].day, rows[0].month] };
};
const completed = (f: Repair) => one("SELECT completed_on::text AS v FROM maintenance_tickets WHERE id=$1", [f.ticket]);
/** Expenses in minor units: the owner's report of last month and this one, then 收支報表 of the same two. */
async function counts(f: Repair) {
  const found: number[] = [];
  for (const month of [last, now]) {
    const own = await tx(staff.userId, client => calculateStatement(client, ORG_ID, f.owner, month), { orgId: ORG_ID, environment: "live" });
    found.push(own.expenses.reduce((n, e) => n + Number(e.amount_minor), 0));
  }
  for (const month of [last, now]) found.push((await incomeExpenseExportData(staff, { mode: "month", month, property: f.property })).totals.reduce((n, t) => n + Number(t.expenseMinor), 0));
  return found;
}
async function lastMonthClosed(run: () => Promise<void>) {
  await query("INSERT INTO month_closes(org_id,period_month,closed_by) VALUES($1,$2,$3)", [ORG_ID, `${last}-01`, USERS.admin]);
  try { await run(); } finally { await query("DELETE FROM month_closes WHERE org_id=$1", [ORG_ID]); }
}
async function lastReportIssued(f: Repair) {
  // Without the owner's fee a 3.0 report isn't issued; the month works the same in both.
  await brand(false);
  try { await generateStatement(staff, { ownerContactId: f.owner, month: last }); } finally { await brand(true); }
}

test("draft: completed last month, entered today: the expense and both reports are last month's, as with the expense form", async () => {
  for (const payer of ["owner", "manager"]) {
    const f = await repair(), owners = payer === "owner" ? 180000 : 0;
    await save(f, payer, { completedOn: done });
    const { id, on } = await dated(f);
    assert.deepEqual(on, [done, null], payer);
    await approveExpense(staff, id, { seenPayer: payer });
    assert.deepEqual([(await dated(f)).on, await counts(f)], [[done, null], [owners, 0, 180000, 0]], payer);
  }
  const typed = await repair();
  await createExpense(staff, { propertyId: typed.property, category: "repair", incurredOn: done, amountText: "1800", requestId: randomUUID() });
  assert.deepEqual(await counts(typed), [180000, 0, 180000, 0]);
});

test("draft: last month is closed: the first open day, as before", () => lastMonthClosed(async () => {
  const f = await repair();
  await save(f, "owner", { completedOn: done });
  const { id, on } = await dated(f);
  assert.deepEqual(on, [today, null]);
  await approveExpense(staff, id, { seenPayer: "owner" });
  assert.deepEqual(await counts(f), [0, 180000, 0, 180000]);
}));

test("draft: a colleague closes last month at the same moment: the draft waits and takes the first open day", async () => {
  const f = await repair(); let saved: Promise<unknown> | undefined;
  try {
    await tx(staff.userId, async client => {
      await lockOwnerMonths(client, ORG_ID);
      await client.query("INSERT INTO month_closes(org_id,period_month,closed_by) VALUES($1,$2,$3)", [ORG_ID, `${last}-01`, USERS.admin]);
      saved = save(f, "owner", { completedOn: done });
      await new Promise(resolve => setTimeout(resolve, 500));
    }, { orgId: ORG_ID, environment: "live" });
    await saved;
    assert.deepEqual((await dated(f)).on, [today, null]);
  } finally { await query("DELETE FROM month_closes WHERE org_id=$1", [ORG_ID]); }
});

test("draft: last month's report is issued: it keeps its day and counts in this month's", async () => {
  const f = await repair();
  await lastReportIssued(f);
  await save(f, "owner", { completedOn: done });
  const { id, on } = await dated(f);
  assert.deepEqual(on, [done, null]);
  await approveExpense(staff, id, { seenPayer: "owner" });
  assert.deepEqual([(await dated(f)).on, await counts(f)], [[done, now], [0, 180000, 0, 180000]]);
});

test("draft: without a completed day as before, and never a day ahead", async () => {
  for (const [dates, name] of [[{ status: "in_progress" }, "no day"], [{ status: "in_progress", scheduledOn: done }, "planned last month"], [{ status: "in_progress", scheduledOn: ahead }, "planned ahead"],
    [{ completedOn: ahead }, "completed on a day ahead"], [{ completedOn: today }, "completed today"]] as const) {
    const f = await repair();
    await save(f, "owner", dates);
    assert.deepEqual((await dated(f)).on, [today, null], name);
  }
});

test("確認費用: the vendor reported last month: the cost keeps that day, in last month's reports", async () => {
  for (const payer of ["owner", "manager"]) {
    const f = await reported(done), owners = payer === "owner" ? 180000 : 0;
    await confirmCost(staff, f.ticket, f.job, payer);
    assert.deepEqual([(await dated(f)).on, await completed(f), await counts(f)], [[done, null], done, [owners, 0, 180000, 0]], payer);
  }
});

test("確認費用: last month's report is issued: only the owner's cost counts in this month's", async () => {
  for (const payer of ["owner", "manager"]) {
    const f = await reported(done);
    await lastReportIssued(f);
    await confirmCost(staff, f.ticket, f.job, payer);
    assert.deepEqual([(await dated(f)).on, await counts(f)], payer === "owner" ? [[done, now], [0, 180000, 0, 180000]] : [[done, null], [0, 0, 180000, 0]], payer);
  }
});

test("確認費用: last month is closed: its real day, in the first open month, whoever pays", () => lastMonthClosed(async () => {
  for (const payer of ["owner", "manager"]) {
    const f = await reported(done);
    await confirmCost(staff, f.ticket, f.job, payer);
    assert.deepEqual([(await dated(f)).on, await counts(f)], [[done, now], [0, payer === "owner" ? 180000 : 0, 0, 180000]], payer);
  }
}));

test("確認費用: the agreed day is ahead: the repair keeps it, the cost is today's", async () => {
  const f = await reported(undefined, ahead);
  assert.equal(await completed(f), ahead);
  await confirmCost(staff, f.ticket, f.job);
  assert.deepEqual([(await dated(f)).on, await completed(f), await counts(f)], [[today, null], ahead, [0, 180000, 0, 180000]]);
});

test("確認費用: reported before the appointment: the day of the report, though the repair says the appointment", async () => {
  const appointment = `${now}-01`, f = await reported(done, appointment);
  assert.equal(await completed(f), appointment);
  await confirmCost(staff, f.ticket, f.job);
  assert.deepEqual([(await dated(f)).on, await completed(f), await counts(f)], [[done, null], appointment, [180000, 0, 180000, 0]]);
});

test("確認費用: staff corrected the completed day to an earlier one: that day", async () => {
  const f = await reported();
  await save(f, "undecided", { completedOn: done }, "1800", false);
  await confirmCost(staff, f.ticket, f.job);
  assert.deepEqual([(await dated(f)).on, await completed(f), await counts(f)], [[done, null], done, [180000, 0, 180000, 0]]);
});

test("確認費用: a repair taken up again has no completed day: the day of the report, and the repair stays as it is", async () => {
  const f = await reported(done);
  assert.equal((await completeVendorCase(f.token, { requestId: randomUUID(), note: null })).status, "recorded");
  assert.equal((await staffReopenRepair(staff, { ticketId: f.ticket, requestId: randomUUID(), reason: "Synthetic: still leaking" })).status, "reopened");
  assert.equal(await completed(f), null);
  await confirmCost(staff, f.ticket, f.job);
  assert.deepEqual([(await dated(f)).on, await completed(f)], [[done, null], null]);
});

test("what is booked stays: another completed day on the repair moves no expense", async () => {
  const f = await reported(done);
  await confirmCost(staff, f.ticket, f.job);
  await save(f, "owner", { completedOn: today, status: "closed" }, "1800", false);
  assert.deepEqual([await completed(f), (await dated(f)).on, await counts(f)], [today, [done, null], [180000, 0, 180000, 0]]);
});
