// MGT-218-AC4 on a disposable clone, with the real writers: the vendor reports a cost and then 回報完工, which closes the
// repair. Staff can still confirm that cost, once, and only the cost that was reported.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { completeVendorCase, staffReopenRepair } from "./b097-vendor-close";
import { query, tx } from "./db";
import { getExpense, listExpenses } from "./expenses";
import { ORG_ID, USERS } from "./ids";
import { decideEstimate } from "./repair-approval";
import { saveRepairRecord } from "./repairs";
import { calculateStatement } from "./statement-calculation";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";
import { submitVendorEstimate } from "./vendor-estimates";
import { confirmCost } from "./confirm-cost-fixture";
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
async function reported(home = property) {
  const token = newVendorToken();
  const vendor = await insert("INSERT INTO contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade) VALUES($1,true,$2,'+886900000218','plumbing')", [ORG_ID, `Synthetic vendor ${randomUUID()}`]);
  const ticket = await insert(`INSERT INTO maintenance_tickets(org_id,ticket_number,property_id,category,priority,status,title,currency,assigned_vendor_contact_id)
    VALUES($1,(SELECT coalesce(max(ticket_number),0)+1 FROM maintenance_tickets WHERE org_id=$1),$2,'other','normal','assigned','Synthetic repair','TWD',$3)`, [ORG_ID, home, vendor]);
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
const booked = async (ticket: string) => (await query(`SELECT amount_minor::text AS amount, status::text, bill_to::text FROM expenses WHERE org_id=$1 AND ticket_id=$2`, [ORG_ID, ticket])).rows;
/** Beside the expense: what the repair says about the payer, one booking in the owner's ledger, and one audit record of who confirmed what. */
async function bookedOnce(f: { ticket: string; job: string }) {
  assert.deepEqual(await booked(f.ticket), [{ amount: "180000", status: "posted", bill_to: "owner" }]);
  const row = (await query<{ bearer: string; expense: string; ledger: string }>(`SELECT t.cost_bearer::text AS bearer, e.id::text AS expense, e.ledger_transaction_id::text AS ledger
    FROM maintenance_tickets t JOIN expenses e ON e.id=t.expense_id WHERE t.id=$1`, [f.ticket])).rows[0];
  assert.equal(row.bearer, "owner");
  const ledger = (await query(`SELECT x.id::text, x.kind::text, (SELECT jsonb_object_agg(l.account, l.amount_minor) FROM ledger_entries l WHERE l.transaction_id=x.id) AS lines,
      (SELECT count(*)::int FROM ledger_entries l WHERE l.transaction_id=x.id) AS n
    FROM ledger_transactions x WHERE x.org_id=$1 AND x.source_table='expenses' AND x.source_id=$2`, [ORG_ID, row.expense])).rows;
  assert.deepEqual(ledger, [{ id: row.ledger, kind: "expense", lines: { expense: 180000, owner_payable: -180000 }, n: 2 }]);
  const audit = (await query("SELECT actor_user_id::text AS who, new_row FROM audit_log WHERE org_id=$1 AND event_type='repair_cost_confirm' AND new_row->>'ticketId'=$2", [ORG_ID, f.ticket])).rows;
  // Spec-Change: MGT-218-AC1, the record also says who was chosen and how much was booked. It had only the cost.
  assert.deepEqual(audit, [{ who: USERS.admin, new_row: { event: "repair_cost_confirm", ticketId: f.ticket, jobId: f.job, expenseId: row.expense, costMinor: 180000, payer: "owner", bookedMinor: 180000 } }]);
}
/** Everything a confirmation may write about the repair. */
const state = async (ticket: string) => (await query(`SELECT t.status::text, t.closed_at, t.resolved_at, t.completed_on::text, t.final_cost_minor::text AS cost, t.expense_id::text,
    (SELECT count(*)::int FROM ticket_comments c WHERE c.ticket_id=t.id) AS notes,
    (SELECT count(*)::int FROM app.b097_completions c WHERE c.ticket_id=t.id AND c.superseded_at IS NULL AND c.reopened_at IS NULL) AS completions,
    (SELECT count(*)::int FROM repair_vendor_jobs j WHERE j.ticket_id=t.id AND j.confirmed_at IS NOT NULL) AS confirmed
  FROM maintenance_tickets t WHERE t.id=$1`, [ticket])).rows[0];
const refused = (key: string) => (error: unknown) => (error as { key?: string }).key === key;

test("MGT-218-AC4: the vendor reports the cost and then 回報完工; staff can still confirm the cost", async () => {
  const f = await reported();
  await done(f);
  const before = await state(f.ticket);
  assert.equal(before.status, "closed");
  await assert.doesNotReject(confirmCost(staff, f.ticket, f.job), "the cost of a closed repair can't be confirmed");
  await bookedOnce(f);
  const { expense_id, ...after } = await state(f.ticket);
  assert.ok(expense_id);
  // The repair stays closed at the vendor's time, without another note, and can still be reopened as before.
  assert.deepEqual(after, { status: "closed", closed_at: before.closed_at, resolved_at: before.resolved_at, completed_on: before.completed_on, cost: "180000", notes: before.notes, completions: 1, confirmed: 1 });
});

test("MGT-218-AC4: the same when staff closed the repair", async () => {
  const f = await reported();
  await query("UPDATE maintenance_tickets SET status='closed',closed_at=now() WHERE id=$1", [f.ticket]);
  const before = await state(f.ticket);
  assert.equal(before.status, "closed");
  await confirmCost(staff, f.ticket, f.job);
  await bookedOnce(f);
  const after = await state(f.ticket);
  assert.deepEqual([after.status, after.closed_at, after.confirmed], ["closed", before.closed_at, 1], "the repair stays closed");
});

test("MGT-218-AC4: two people at once, and once more later, book it once", async () => {
  const f = await reported();
  await done(f);
  const results = await Promise.allSettled([confirmCost(staff, f.ticket, f.job), confirmCost(staff, f.ticket, f.job)]);
  assert.deepEqual(results.map(result => result.status).sort(), ["fulfilled", "rejected"]);
  // Spec-Change: MGT-218-AC5, a confirmed cost can be confirmed again once its expense is voided, so its expense refuses this and not the earlier confirmation: errors.expenseState, was errors.notFound.
  await assert.rejects(confirmCost(staff, f.ticket, f.job), refused("errors.expenseState"));
  await bookedOnce(f);
});

test("MGT-218-AC4: while an owner's month is being worked on, confirming waits for it before it locks the repair", async () => {
  const f = await reported();
  await done(f);
  const other = new Client({ connectionString: clone!.url });
  await other.connect();
  try {
    await other.query("BEGIN");
    await other.query("INSERT INTO app.owner_month_guards AS g (org_id) VALUES ($1) ON CONFLICT (org_id) DO UPDATE SET seq=g.seq+1", [ORG_ID]);
    const confirming = confirmCost(staff, f.ticket, f.job);
    confirming.catch(() => {});
    for (let i = 0; ; i++) {
      if ((await query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity a WHERE a.datname=current_database() AND $1=ANY(pg_blocking_pids(a.pid))",
        [(other as unknown as { processID: number }).processID])).rows[0].n) break;
      assert.ok(i < 100, "the confirmation never waited"); await new Promise(resolve => setTimeout(resolve, 20));
    }
    await assert.doesNotReject(other.query("SELECT 1 FROM maintenance_tickets WHERE id=$1 FOR UPDATE NOWAIT", [f.ticket]), "the repair is already locked");
    await other.query("COMMIT");
    await confirming;
  } finally { await other.end(); }
  await bookedOnce(f);
});

test("MGT-218-AC4: a cancelled repair stays cancelled and books nothing", async () => {
  const f = await reported();
  await query("UPDATE maintenance_tickets SET status='cancelled' WHERE id=$1", [f.ticket]);
  const before = await state(f.ticket);
  await assert.rejects(confirmCost(staff, f.ticket, f.job), refused("errors.notFound"));
  assert.deepEqual(await state(f.ticket), before);
  assert.deepEqual(await booked(f.ticket), []);
  assert.equal((await query("SELECT count(*)::int AS n FROM audit_log WHERE event_type='repair_cost_confirm' AND new_row->>'ticketId'=$1", [f.ticket])).rows[0].n, 0);
});

test("MGT-218-AC4: a second report with another cost changes nothing, before and after confirming", async () => {
  const f = await reported(), again = () => submitVendorReport(f.token, { done: true, cost: "9999" }).catch(() => undefined);
  await done(f);
  await again();
  assert.equal((await state(f.ticket)).cost, "180000");
  await confirmCost(staff, f.ticket, f.job);
  const before = await state(f.ticket);
  await again();
  assert.deepEqual(await state(f.ticket), before);
  await bookedOnce(f);
  assert.equal((await query("SELECT reported_cost_minor::text AS cost FROM repair_vendor_jobs WHERE id=$1", [f.job])).rows[0].cost, "180000");
});

test("MGT-218-AC4: an expense staff already added counts; the reported cost isn't booked next to it", async () => {
  const f = await reported();
  await done(f);
  await query(`INSERT INTO expenses(org_id,property_id,ticket_id,category,currency,amount_minor,incurred_on,paid_by,bill_to,status) VALUES($1,$2,$3,'repair','TWD',170000,current_date,'manager_firm','owner','draft')`, [ORG_ID, property, f.ticket]);
  await assert.rejects(confirmCost(staff, f.ticket, f.job), refused("errors.expenseState"));
  assert.deepEqual(await booked(f.ticket), [{ amount: "170000", status: "draft", bill_to: "owner" }]);
});

test("MGT-218-AC4: staff reopened the repair: the cost is booked, the repair stays open, and the vendor completes it again", async () => {
  const f = await reported();
  await done(f);
  assert.equal((await staffReopenRepair(staff, { ticketId: f.ticket, requestId: randomUUID(), reason: "Synthetic: still leaking" })).status, "reopened");
  const before = await state(f.ticket);
  assert.deepEqual([before.status, before.closed_at, before.resolved_at, before.completed_on], ["in_progress", null, null, null]);
  await confirmCost(staff, f.ticket, f.job);
  const { expense_id, ...after } = await state(f.ticket);
  assert.ok(expense_id);
  const { expense_id: none, ...unchanged } = before;
  assert.equal(none, null);
  assert.deepEqual(after, { ...unchanged, confirmed: 1 }, "status, dates and notes are left alone");
  await bookedOnce(f);
  // The vendor's page still takes 回報完工, and staff can reopen that close too.
  await done(f);
  const closed = await state(f.ticket);
  assert.deepEqual([closed.status, closed.completions, closed.confirmed, closed.expense_id], ["closed", 1, 1, expense_id]);
  // Spec-Change: MGT-218-AC5, as above: errors.expenseState, was errors.notFound.
  await assert.rejects(confirmCost(staff, f.ticket, f.job), refused("errors.expenseState"));
  await bookedOnce(f);
  assert.equal((await staffReopenRepair(staff, { ticketId: f.ticket, requestId: randomUUID(), reason: "Synthetic: once more" })).status, "reopened");
});

test("MGT-218-AC4: 支出 says 計入屋主報表 for a reopened repair's cost, because the owner's report counts it", async () => {
  const home = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Synthetic owned home','TW','TWD','Asia/Taipei')", [ORG_ID]);
  const owner = await insert("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Synthetic owner',true)", [ORG_ID]);
  await insert("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2026-01-01')", [ORG_ID, home, owner]);
  const f = await reported(home);
  await done(f);
  assert.equal((await staffReopenRepair(staff, { ticketId: f.ticket, requestId: randomUUID(), reason: "Synthetic: still leaking" })).status, "reopened");
  await confirmCost(staff, f.ticket, f.job);
  const { status, expense_id: expense } = await state(f.ticket);
  assert.equal(status, "in_progress");
  /** [the report has it, the list says so, its own page says so] */
  const says = async () => {
    const { month } = (await query<{ month: string }>("SELECT to_char(coalesce(report_month,incurred_on),'YYYY-MM') AS month FROM expenses WHERE id=$1", [expense])).rows[0];
    const report = await tx(staff.userId, (client) => calculateStatement(client, ORG_ID, owner, month), { orgId: ORG_ID, environment: "live" });
    return [report.expenses.some((e) => e.id === expense), (await listExpenses(staff, { propertyId: home })).find((e) => e.id === expense)?.included, (await getExpense(staff, expense))?.included];
  };
  assert.deepEqual(await says(), [true, true, true]);
  await done(f);
  assert.equal((await state(f.ticket)).status, "closed");
  assert.deepEqual(await says(), [true, true, true]);
});

test("MGT-218-AC4: staff put the repair back to 處理中 on the form: it stays open too; a reported repair still closes with its cost", async () => {
  const back = await reported(), plain = await reported();
  await saveRepairRecord(staff, back.ticket, { status: "in_progress", note: "", internal: false, estimated: "", finalCost: "", costBearer: "undecided", scheduledOn: "", completedOn: "", postExpense: false });
  await confirmCost(staff, back.ticket, back.job);
  const open = await state(back.ticket);
  assert.deepEqual([open.status, open.closed_at, open.completed_on], ["in_progress", null, null]);
  await bookedOnce(back);
  assert.equal((await state(plain.ticket)).status, "resolved");
  await confirmCost(staff, plain.ticket, plain.job);
  const closed = await state(plain.ticket);
  assert.equal(closed.status, "closed"); assert.ok(closed.closed_at && closed.completed_on);
  await bookedOnce(plain);
});

test("MGT-218: a cost and a payer that staff saved while closing don't give way to the vendor's reported cost", async () => {
  const f = await reported();
  await saveRepairRecord(staff, f.ticket, { status: "closed", note: "", internal: false, estimated: "", finalCost: "1500", costBearer: "tenant", scheduledOn: "", completedOn: "", postExpense: false });
  // Spec-Change: MGT-218-AC1, the button books what is saved, for whoever is chosen, so it no longer refuses 租客 or another amount
  // (errors.expenseState). A page opened before that still sends 屋主 and NT$1,800: refused with errors.expensePayerChanged.
  await assert.rejects(confirmVendorCost(staff, f.ticket, f.job, { payer: "owner", seenPayer: "undecided", seenCost: "180000" }), refused("errors.expensePayerChanged"));
  assert.equal((await state(f.ticket)).cost, "150000");
  assert.deepEqual(await booked(f.ticket), []);
});

/** The vendor reported, closed the repair and staff reopened it. From then on the company asks owners about estimates, and every
 * estimate on this home needs its owner's answer. */
async function askingOwners<T>(run: (owner: Session, f: Awaited<ReturnType<typeof reported>>) => Promise<T>) {
  const f = await reported();
  await done(f);
  assert.equal((await staffReopenRepair(staff, { ticketId: f.ticket, requestId: randomUUID(), reason: "Synthetic: still leaking" })).status, "reopened");
  const owner: Session = { ...staff, userId: USERS.owner, sessionId: randomUUID(), kind: "owner", role: null };
  const flags = (on: boolean) => query(`UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('repair_approvals',$2::boolean,'vendor_estimates',$2::boolean) WHERE id=$1`, [ORG_ID, on]);
  for (const key of ["repair_approvals", "vendor_estimates"]) await query(`INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)))
    ON CONFLICT (key) DO UPDATE SET value=excluded.value`, [key, ORG_ID]);
  if (!(await query("SELECT 1 FROM property_owners WHERE property_id=$1", [property])).rowCount) {
    const contact = (await query<{ id: string }>("SELECT id::text FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_owner AND archived_at IS NULL LIMIT 1", [ORG_ID, USERS.owner])).rows[0].id;
    await query(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from,repair_approval_threshold_minor) VALUES($1,$2,$3,current_date-30,0)`, [ORG_ID, property, contact]);
  }
  await query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [owner.sessionId, owner.userId, randomUUID()]);
  await flags(true);
  try { return await run(owner, f); } finally { await flags(false); }
}
/** The vendor sends a new estimate, which waits for the owner. */
async function estimate(f: { token: string }) {
  const sent = await submitVendorEstimate(f.token, { requestId: randomUUID(), expectedHeadId: null, amountMinor: BigInt(250000), currency: "TWD", minorUnit: 2, workScope: "Synthetic: another part", evidence: [] });
  assert.deepEqual([sent.status, sent.state], ["recorded", "pending_approval"]);
  return String(sent.version_id);
}
const answer = async (owner: Session, versionId: string, decision: "approved" | "rejected") => assert.equal((await decideEstimate(owner, { versionId, requestId: randomUUID(), decision, ...(decision === "rejected" ? { reason: "Synthetic: too much" } : {}) })).status, "recorded");
/** The answer the database's own estimate check gives for closing such a repair. */
const estimateNotApproved = (error: unknown) => (error as { key?: string }).key === "errors.generic" && (error as { cause?: { code?: string } }).cause?.code === "40001";

for (const decision of [null, "rejected"] as const) test(`MGT-218-AC4: reopened, and the new estimate ${decision ? "was refused by" : "waits for"} the owner: the old cost isn't booked`, () => askingOwners(async (owner, f) => {
  const version = await estimate(f);
  if (decision) await answer(owner, version, decision);
  const before = await state(f.ticket);
  await assert.rejects(confirmCost(staff, f.ticket, f.job), estimateNotApproved);
  assert.deepEqual(await state(f.ticket), before);
  assert.deepEqual(await booked(f.ticket), []);
  assert.equal((await query("SELECT count(*)::int AS n FROM audit_log WHERE event_type='repair_cost_confirm' AND new_row->>'ticketId'=$1", [f.ticket])).rows[0].n, 0);
}));

test("MGT-218-AC4: reopened, and the owner approved the new estimate: the reported cost is booked once and the repair stays open", () => askingOwners(async (owner, f) => {
  const version = await estimate(f);
  await answer(owner, version, "approved");
  const { expense_id: none, ...before } = await state(f.ticket);
  assert.equal(none, null);
  await confirmCost(staff, f.ticket, f.job);
  const { expense_id, ...after } = await state(f.ticket);
  assert.ok(expense_id);
  assert.deepEqual(after, { ...before, confirmed: 1 });
  await bookedOnce(f);
}));
