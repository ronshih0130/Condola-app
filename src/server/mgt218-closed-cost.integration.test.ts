// MGT-218-AC4 on a disposable clone, with the real writers: the vendor reports a cost and then 回報完工, which closes the
// repair. Staff can still confirm that cost, once, and only the cost that was reported.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { completeVendorCase } from "./b097-vendor-close";
import { query } from "./db";
import { ORG_ID, USERS } from "./ids";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";
import { confirmVendorCost, submitVendorReport } from "./vendor-repair";
import { hashVendorToken, newVendorToken } from "./vendor-repair-rules";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const originalUrl = process.env.DATABASE_URL!;
const staff: Session = { userId: USERS.admin, sessionId: randomUUID(), email: "admin@example.invalid", name: "Synthetic", kind: "staff", role: "admin", orgId: ORG_ID,
  liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let property: string;
const insert = async (sql: string, values: unknown[]) => (await query<{ id: string }>(`${sql} RETURNING id::text`, values)).rows[0].id;

test.before(async () => {
  clone = await cloneTestDatabase(); process.env.DATABASE_URL = clone.url;
  await query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [staff.sessionId, staff.userId, randomUUID()]);
  await query(`UPDATE organizations SET plan_tier='beta',feature_flags=feature_flags||'{"vendor_dispatch":true,"vendor_link":true,"brand_v2":true,"brand_v3":true,"vendor_job_v3":true,"repair_approvals":false}'::jsonb WHERE id=$1`, [ORG_ID]);
  for (const key of ["vendor_link", "vendor_job_v3"]) await query(`INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)))
    ON CONFLICT (key) DO UPDATE SET value=excluded.value`, [key, ORG_ID]);
  property = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Synthetic home','TW','TWD','Asia/Taipei')", [ORG_ID]);
});
test.after(async () => { try { await clone?.cleanup(); } finally { process.env.DATABASE_URL = originalUrl; } });

/** A repair whose vendor has accepted, put an after-photo on it and reported NT$1,800. */
async function reported() {
  const token = newVendorToken();
  const vendor = await insert("INSERT INTO contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade) VALUES($1,true,$2,'+886900000218','plumbing')", [ORG_ID, `Synthetic vendor ${randomUUID()}`]);
  const ticket = await insert(`INSERT INTO maintenance_tickets(org_id,ticket_number,property_id,category,priority,status,title,currency,assigned_vendor_contact_id)
    VALUES($1,(SELECT coalesce(max(ticket_number),0)+1 FROM maintenance_tickets WHERE org_id=$1),$2,'other','normal','assigned','Synthetic repair','TWD',$3)`, [ORG_ID, property, vendor]);
  const job = await insert(`INSERT INTO repair_vendor_jobs(org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,scope,sharing_approved_at,shared_description,vendor_contact_id)
    VALUES($1,$2,'Synthetic vendor','+886900000218','daytime',$3,now()+interval '1 day','case_collaboration',now(),'Synthetic repair',$4)`, [ORG_ID, ticket, hashVendorToken(token), vendor]);
  await query("INSERT INTO app.b105_vendor_job_decisions(vendor_job_id,org_id,ticket_id,decision,request_id) VALUES($1,$2,$3,'accepted',$4)", [job, ORG_ID, ticket, randomUUID()]);
  const file = randomUUID();
  await query("INSERT INTO files(id,org_id,storage_bucket,storage_path,file_name,mime_type,size_bytes) VALUES($1,$2,'ticket-photos-private',$3,'after.jpg','image/jpeg',100)", [file, ORG_ID, `org/${ORG_ID}/tickets/${ticket}/${file}.jpg`]);
  await query("INSERT INTO ticket_attachments(org_id,ticket_id,file_id,is_internal,vendor_job_id,phase) VALUES($1,$2,$3,false,$4,'after')", [ORG_ID, ticket, file, job]);
  await submitVendorReport(token, { done: true, cost: "1800" });
  return { ticket, job, token };
}
const done = async (f: { token: string }) => assert.equal((await completeVendorCase(f.token, { requestId: randomUUID(), note: null })).status, "recorded");
const booked = async (ticket: string) => (await query(`SELECT amount_minor::text AS amount, status::text FROM expenses WHERE org_id=$1 AND ticket_id=$2`, [ORG_ID, ticket])).rows;
/** Everything a confirmation may write about the repair. */
const state = async (ticket: string) => (await query(`SELECT t.status::text, t.closed_at, t.completed_on::text, t.final_cost_minor::text AS cost, t.expense_id::text,
    (SELECT count(*)::int FROM ticket_comments c WHERE c.ticket_id=t.id) AS notes,
    (SELECT count(*)::int FROM app.b097_completions c WHERE c.ticket_id=t.id AND c.superseded_at IS NULL AND c.reopened_at IS NULL) AS completions,
    (SELECT count(*)::int FROM repair_vendor_jobs j WHERE j.ticket_id=t.id AND j.confirmed_at IS NOT NULL) AS confirmed
  FROM maintenance_tickets t WHERE t.id=$1`, [ticket])).rows[0];
const refused = (key: string) => (error: unknown) => (error as { key?: string }).key === key;
const once = [{ amount: "180000", status: "posted" }];

test("MGT-218-AC4: the vendor reports the cost and then 回報完工; staff can still confirm the cost", async () => {
  const f = await reported();
  await done(f);
  const before = await state(f.ticket);
  assert.equal(before.status, "closed");
  await assert.doesNotReject(confirmVendorCost(staff, f.ticket, f.job), "the cost of a closed repair can't be confirmed");
  assert.deepEqual(await booked(f.ticket), once);
  const { expense_id, ...after } = await state(f.ticket);
  assert.ok(expense_id);
  // The repair stays closed at the vendor's time, without another note, and can still be reopened as before.
  assert.deepEqual(after, { status: "closed", closed_at: before.closed_at, completed_on: before.completed_on, cost: "180000", notes: before.notes, completions: 1, confirmed: 1 });
});

test("MGT-218-AC4: the same when staff closed the repair", async () => {
  const f = await reported();
  await query("UPDATE maintenance_tickets SET status='closed',closed_at=now() WHERE id=$1", [f.ticket]);
  await confirmVendorCost(staff, f.ticket, f.job);
  assert.deepEqual(await booked(f.ticket), once);
});

test("MGT-218-AC4: two people at once, and once more later, book it once", async () => {
  const f = await reported();
  await done(f);
  const results = await Promise.allSettled([confirmVendorCost(staff, f.ticket, f.job), confirmVendorCost(staff, f.ticket, f.job)]);
  assert.deepEqual(results.map(result => result.status).sort(), ["fulfilled", "rejected"]);
  await assert.rejects(confirmVendorCost(staff, f.ticket, f.job), refused("errors.notFound"));
  assert.deepEqual(await booked(f.ticket), once);
});

test("MGT-218-AC4: a cancelled repair stays cancelled and books nothing", async () => {
  const f = await reported();
  await query("UPDATE maintenance_tickets SET status='cancelled' WHERE id=$1", [f.ticket]);
  const before = await state(f.ticket);
  await assert.rejects(confirmVendorCost(staff, f.ticket, f.job), refused("errors.notFound"));
  assert.deepEqual(await state(f.ticket), before);
  assert.deepEqual(await booked(f.ticket), []);
});

test("MGT-218-AC4: a second report with another cost changes nothing, before and after confirming", async () => {
  const f = await reported(), again = () => submitVendorReport(f.token, { done: true, cost: "9999" }).catch(() => undefined);
  await done(f);
  await again();
  assert.equal((await state(f.ticket)).cost, "180000");
  await confirmVendorCost(staff, f.ticket, f.job);
  const before = await state(f.ticket);
  await again();
  assert.deepEqual(await state(f.ticket), before);
  assert.deepEqual(await booked(f.ticket), once);
  assert.equal((await query("SELECT reported_cost_minor::text AS cost FROM repair_vendor_jobs WHERE id=$1", [f.job])).rows[0].cost, "180000");
});

test("MGT-218-AC4: an expense staff already added counts; the reported cost isn't booked next to it", async () => {
  const f = await reported();
  await done(f);
  await query(`INSERT INTO expenses(org_id,property_id,ticket_id,category,currency,amount_minor,incurred_on,paid_by,bill_to,status) VALUES($1,$2,$3,'repair','TWD',170000,current_date,'manager_firm','owner','draft')`, [ORG_ID, property, f.ticket]);
  await assert.rejects(confirmVendorCost(staff, f.ticket, f.job), refused("errors.expenseState"));
  assert.deepEqual(await booked(f.ticket), [{ amount: "170000", status: "draft" }]);
});
