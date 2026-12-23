import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { brandPayConfirm } from "./b057-pay-confirm";
import { FlowError } from "./errors";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// B-057 S4 on the disposable DB (MGT-114-AC1/AC2/AC5/AC6; D2 = A). Reading the panel writes nothing anywhere.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>;
let db: Client;
const saved = process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
test.before(async () => {
  clone = await cloneTestDatabase(); process.env.CUSTOM_ROLES_ORG_ALLOWLIST = "";
  db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
});
test.after(async () => {
  await db?.end(); await clone?.cleanup();
  if (saved === undefined) delete process.env.CUSTOM_ROLES_ORG_ALLOWLIST; else process.env.CUSTOM_ROLES_ORG_ALLOWLIST = saved;
});
type Role = "admin" | "manager" | "accountant" | "maintenance";
async function fixture(name: string) {
  const org = (await db.query(`INSERT INTO organizations(name,country_code,default_currency,timezone) VALUES($1,'TW','TWD','Asia/Taipei') RETURNING id::text`, [name])).rows[0].id as string;
  const staff = {} as Record<Role, Session>;
  for (const role of ["admin", "manager", "accountant", "maintenance"] as const) {
    const user = randomUUID(), sid = randomUUID();
    await db.query(`INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,role,aud) VALUES($1,$2,'{}',now(),'authenticated','authenticated')`, [user, `${user}@example.test`]);
    await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,$3::org_role,'active')", [org, user, role]);
    await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sid, user, randomUUID()]);
    staff[role] = { userId: user, sessionId: sid, orgId: org, liveOrgId: org, environment: "live", kind: "staff", role, locale: "zh-TW", calendar: "gregorian", leaseId: null, name: "Synthetic", email: "" };
  }
  const property = (await db.query(`INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Road','TW','TWD','Asia/Taipei') RETURNING id::text`, [org])).rows[0].id as string;
  const unit = (await db.query(`INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'3F','whole_unit') RETURNING id::text`, [org, property])).rows[0].id as string;
  const lease = (await db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor,deposit_amount_minor,due_day)
    VALUES($1,$2,$3,$3,'active','imported','2026-05-01','2027-04-30','TWD',1200000,2400000,5) RETURNING id::text`, [org, property, unit])).rows[0].id as string;
  const contact = (await db.query("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic A',true) RETURNING id::text", [org])).rows[0].id as string;
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [org, lease, contact]);
  const coTenant = (await db.query("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic B',true) RETURNING id::text", [org])).rows[0].id as string;
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')", [org, lease, coTenant]);
  const payment = async (source: string, status = "submitted", payer = contact) => (await db.query(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,payer_account_last5,reference,status,source,
      confirmed_by,confirmed_at,rejected_reason) VALUES($1,$2,$3,$4,'TWD',1200000,'2026-11-12','bank_transfer','54321','Synthetic memo',$5::payment_status,$6::payment_source,
      CASE WHEN $5 IN ('confirmed','reversed') THEN $7::uuid END, CASE WHEN $5 IN ('confirmed','reversed') THEN now() END,
      CASE WHEN $5='rejected' THEN 'Synthetic reason' END) RETURNING id::text`,
    [org, property, lease, payer, status, source, staff.admin.userId])).rows[0].id as string;
  return { org, staff, payment, coTenant };
}
const counts = async (org: string) => (await db.query(`SELECT (SELECT count(*) FROM payments WHERE org_id=$1)::int AS p,
  (SELECT count(*) FROM payments WHERE org_id=$1 AND status='confirmed')::int AS c,
  (SELECT count(*) FROM ledger_transactions WHERE org_id=$1)::int AS l, (SELECT count(*) FROM audit_log WHERE org_id=$1)::int AS a`, [org])).rows[0];

test("S4 reader: the tenant report as reported, for P-ADM / P-MGR / P-ACC; P-MNT forbidden; other orgs and staff entries not found; no write", async () => {
  const f = await fixture("B057 S4");
  const p = await f.payment("tenant_portal");
  const before = await counts(f.org);
  for (const role of ["admin", "manager", "accountant"] as const) {
    const r = await brandPayConfirm(f.staff[role], p);
    assert.deepEqual(r, { state: "ready", id: p, status: "submitted", amountMinor: "1200000", currency: "TWD", paidOn: "2026-11-12", reportMonth: null, reportStart: null, last5: "54321",
      note: "Synthetic memo", place: "Road 3F", tenant: "Synthetic A" }, role);
  }
  await assert.rejects(brandPayConfirm(f.staff.maintenance, p), (e: unknown) => e instanceof FlowError && e.key === "errors.forbidden");
  assert.deepEqual(await counts(f.org), before, "opening the panel writes nothing (MGT-114-AC5)");
  const staffEntry = await f.payment("manager_entry");
  assert.deepEqual(await brandPayConfirm(f.staff.admin, staffEntry), { state: "not_found" });
  const done = await f.payment("tenant_portal", "confirmed");
  const r = await brandPayConfirm(f.staff.admin, done); assert.equal(r.state === "ready" && r.status, "confirmed");
  // Codex S4 r1: rejected and reversed keep their real status (never "confirmed").
  for (const status of ["rejected", "reversed"]) {
    const x = await f.payment("tenant_portal", status);
    const v = await brandPayConfirm(f.staff.admin, x);
    assert.equal(v.state === "ready" && v.status, status);
  }
  const g = await fixture("B057 S4 other");
  assert.deepEqual(await brandPayConfirm(g.staff.admin, p), { state: "not_found" });
  assert.deepEqual(await brandPayConfirm(f.staff.admin, "not-a-uuid"), { state: "not_found" });
});

test("payment review 2: a co-tenant's report names the payer (payments.payer_contact_id), not the primary tenant", async () => {
  const f = await fixture("B057 S4 payer");
  const p = await f.payment("tenant_portal", "submitted", f.coTenant);
  const r = await brandPayConfirm(f.staff.manager, p);
  if (r.state !== "ready") assert.fail();
  assert.equal(r.tenant, "Synthetic B");
  const own = await brandPayConfirm(f.staff.manager, await f.payment("tenant_portal"));
  assert.equal(own.state === "ready" && own.tenant, "Synthetic A");
});

/** B-117 terminal states, as its gateway leaves them. The fixture bypasses the B-117 guard trigger (the gateway is the
 * only writer allowed into these states) with session_replication_role inside this disposable clone only. */
async function b117Change(org: string, payment: string, kind: "withdrawn" | "replaced") {
  await db.query("BEGIN");
  try {
    await db.query("SET LOCAL session_replication_role = replica");
    await db.query(`UPDATE payments SET status=$3::payment_status, tenant_changed_at=clock_timestamp() WHERE org_id=$1 AND id=$2`, [org, payment, kind]);
    let successor: string | null = null;
    if (kind === "replaced") successor = (await db.query(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,
        payer_account_last5,reference,status,source,submitted_by,replaces_payment_id)
      SELECT org_id,property_id,lease_id,payer_contact_id,currency,1300000,'2026-11-13',method,payer_account_last5,'Edited memo','submitted','tenant_portal',submitted_by,id
        FROM payments WHERE org_id=$1 AND id=$2 RETURNING id::text`, [org, payment])).rows[0].id as string;
    await db.query("COMMIT");
    return successor;
  } catch (error) { await db.query("ROLLBACK"); throw error; }
}

test("B-117: withdrawn and replaced reports are neutral (never submitted, never confirmed); the live successor is the confirmable row", async () => {
  const f = await fixture("B057 S4 b117");
  const withdrawn = await f.payment("tenant_portal");
  await b117Change(f.org, withdrawn, "withdrawn");
  const w = await brandPayConfirm(f.staff.manager, withdrawn);
  assert.equal(w.state === "ready" && w.status, "withdrawn");
  const old = await f.payment("tenant_portal", "submitted", f.coTenant);
  const successor = await b117Change(f.org, old, "replaced");
  assert.ok(successor);
  const r = await brandPayConfirm(f.staff.manager, old);
  assert.equal(r.state === "ready" && r.status, "replaced", "a stale ?confirm= link to the replaced row is neutral");
  const live = await brandPayConfirm(f.staff.manager, successor!);
  if (live.state !== "ready") assert.fail();
  assert.equal(live.status, "submitted"); assert.equal(live.amountMinor, "1300000"); assert.equal(live.note, "Edited memo");
  assert.equal(live.tenant, "Synthetic B", "the successor keeps the payer");
  // The database refuses to move a replaced (or withdrawn) row to confirmed, whatever the caller: the panel's
  // confirm can only ever reach the live successor.
  for (const id of [old, withdrawn]) await assert.rejects(db.query(`UPDATE payments SET status='confirmed', confirmed_by=$2, confirmed_at=now() WHERE id=$1`,
    [id, f.staff.admin.userId]), /Payment change unavailable|payment/i);
});
