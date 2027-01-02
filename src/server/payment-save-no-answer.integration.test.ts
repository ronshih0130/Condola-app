import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import { namedRefusal } from "../lib/named-refusal";
import { decisionSession } from "./b062-owner-payments.test.fixture";
import { recordPayment } from "./domain";
import { FlowError } from "./errors";
import { USERS } from "./ids";
import { cloneTestDatabase } from "./test-database-clone";

async function payment(db: Client) {
  const org = randomUUID(), property = randomUUID(), unit = randomUUID(), tenant = randomUUID();
  const leaseId = randomUUID(), invoice = randomUUID();
  await db.query(`INSERT INTO organizations(id,name,country_code,default_currency,timezone,environment,feature_flags)
    VALUES($1,'Synthetic','TW','TWD','Asia/Taipei','live','{"brand_v2":true,"brand_v3":true,"payment_results_v2":true,"notification_center_v2":true}')`, [org]);
  for (const key of ["payment_results_v2", "notification_center_v2"]) {
    await db.query(`INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)))
      ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`, [key, org]);
  }
  await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'manager','active')", [org, USERS.manager]);
  const manager = await decisionSession(db, USERS.manager, "staff", "manager", org);
  const { today } = (await db.query<{ today: string }>("SELECT (now() AT TIME ZONE 'Asia/Taipei')::date::text AS today")).rows[0];
  await db.query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'Synthetic','TW','TWD','Asia/Taipei')", [property, org]);
  await db.query("INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,'3F')", [unit, org, property]);
  await db.query("INSERT INTO contacts(id,org_id,display_name,is_tenant) VALUES($1,$2,'Synthetic tenant',true)", [tenant, org]);
  await db.query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,$4,'active','imported',$5::date-60,'TWD',100000)`, [leaseId, org, property, unit, today]);
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [org, leaseId, tenant]);
  await db.query(`INSERT INTO invoices(id,org_id,property_id,lease_id,invoice_number,currency,period_start,due_date,status)
    VALUES($1,$2,$3,$4,$5,'TWD',date_trunc('month',$6::date)::date,$6::date,'open')`, [invoice, org, property, leaseId, randomUUID(), today]);
  await db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor)
    VALUES($1,$2,1,'rent','Synthetic rent',100000,100000)`, [org, invoice]);
  const input = { leaseId, amountMajor: 400, paidOn: today, method: "cash" as const, last5: "", reference: "", requestId: randomUUID() };
  return { manager, input };
}

async function waiter(db: Client, blocker: number) {
  for (const end = Date.now() + 15_000; Date.now() < end; await delay(10)) {
    const { rows } = await db.query<{ pid: number }>(
      "SELECT pid FROM pg_locks WHERE NOT granted AND $1::int = ANY(pg_blocking_pids(pid))", [blocker]);
    if (rows.length) return rows[0].pid;
  }
  assert.fail(`No transaction waited for session ${blocker}`);
}

test("MGT-120 Retrying before the first payment commits records one payment and one allocation", async () => {
  const clone = await cloneTestDatabase();
  const db = new Client({ connectionString: clone.url });
  try {
    await db.connect();
    const { manager, input } = await payment(db);
    const save = () => recordPayment(manager, input).then(result => ({ result }), (error: unknown) => ({ error }));
    const attempts: ReturnType<typeof save>[] = [];
    let answers: Awaited<ReturnType<typeof save>>[];
    const { pid } = (await db.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0];
    await db.query("BEGIN");
    try {
      // The first save waits to insert its allocation. The retry then waits for the first save.
      await db.query("LOCK TABLE payment_allocations IN SHARE MODE");
      attempts.push(save());
      const firstPid = await waiter(db, pid);
      attempts.push(save());
      await waiter(db, firstPid);
    } finally {
      await db.query("ROLLBACK");
      answers = await Promise.all(attempts);
    }
    const [first, retry] = answers;
    if ("error" in first) throw first.error;
    if ("error" in retry) {
      // The flows route maps other exceptions to errors.generic.
      const key = retry.error instanceof FlowError ? retry.error.key : "errors.generic";
      assert.equal(namedRefusal(key), false, key);
    } else {
      assert.equal(retry.result.paymentId, first.result.paymentId);
    }
    const { rows } = await db.query(`SELECT p.id, count(a.payment_id)::int AS allocations FROM payments p
      LEFT JOIN payment_allocations a ON a.payment_id=p.id AND a.org_id=p.org_id
      WHERE p.org_id=$1 AND p.lease_id=$2 GROUP BY p.id`, [manager.orgId, input.leaseId]);
    assert.deepEqual(rows, [{ id: first.result.paymentId, allocations: 1 }]);
  } finally {
    try { await db.end(); } finally { await clone.cleanup(); }
  }
});
