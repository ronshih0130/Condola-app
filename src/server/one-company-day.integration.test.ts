// B-008, B-010 and B-042b. A disposable clone only. The two real-clock zones are 26 hours apart,
// so at least one differs from UTC and at least one differs from Taipei, whatever the hour.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { decisionSession, syntheticOwner } from "./b062-owner-payments.test.fixture";
import { txOn } from "./db";
import { createProperty } from "./domain";
import { USERS } from "./ids";
import { monthlyRentPreview } from "./monthly-rent-preview";
import { writeMonthlyRent } from "./monthly-rent-writer";
import { approvalActorAdmitted } from "./owner-home-admission";
import { ownerPropertyNames } from "./queries";
import { cloneTestDatabase } from "./test-database-clone";
import type { Session } from "./types";

const zones = ["Pacific/Kiritimati", "Etc/GMT+12"];
const org = randomUUID(), scope = { orgId: org, environment: "live" as const };
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client, admin: Session;
const q = async <T extends object = { id: string }>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];
const zoneOfCompany = (zone: string) => q("UPDATE organizations SET timezone=$2 WHERE id=$1", [org, zone]);

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  await q(`INSERT INTO organizations(id,name,country_code,default_currency,timezone,environment,feature_flags)
    VALUES ($1,'Synthetic','TW','TWD','UTC','live','{"billing_previews":true,"monthly_rent_posting":true}')`, [org]);
  await q("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active')", [org, USERS.admin]);
  for (const key of ["billing_previews", "monthly_rent_posting"]) {
    await q(`INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)))
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [key, org]);
  }
  admin = await decisionSession(db, USERS.admin, "staff", "admin", org);
});
test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });

async function home() {
  return (await q("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id",
    [org, randomUUID()]))[0].id;
}

async function rentRequest() {
  const property = await home();
  const unit = (await q("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'3F') RETURNING id", [org, property]))[0].id;
  const leaseId = (await q(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,start_date,currency,rent_amount_minor,due_day)
    VALUES($1,$2,$3,$3,'active','2028-01-01','TWD',100000,5) RETURNING id`, [org, property, unit]))[0].id;
  const payer = (await q("INSERT INTO contacts(org_id,is_tenant,display_name) VALUES($1,true,'Synthetic') RETURNING id", [org]))[0].id;
  await q("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [org, leaseId, payer]);
  const month = "2028-02", preview = await monthlyRentPreview(admin, leaseId, month);
  assert.ok(preview?.kind === "supported");
  return { input: { leaseId, month, expectedDigest: preview.operation.digest, requestId: randomUUID() } };
}

const bills = (lease: string, zone: string) => q<{ issue: string; posted: string; local: string; period: string; due: string; invoice_number: string; snapshot: boolean }>(`
  SELECT i.issue_date::text AS issue,t.effective_date::text AS posted,(i.created_at AT TIME ZONE $2)::date::text AS local,
         r.month_start::text AS period,i.due_date::text AS due,i.invoice_number,
         r.issuance_snapshot #>> '{invoice,issue_date}' = r.issuance_snapshot #>> '{ledgerTransaction,effective_date}' AS snapshot
    FROM invoices i JOIN ledger_transactions t ON t.id=i.ledger_transaction_id
    JOIN app.b008_monthly_rent_occurrences r ON r.original_invoice_id=i.id AND r.original_ledger_transaction_id=t.id
   WHERE i.lease_id=$1`, [lease, zone]);

test("B-008 rent is issued and posted on one company day, independently of the requested month", async () => {
  for (const zone of zones) {
    await zoneOfCompany(zone);
    const { input } = await rentRequest();
    const made = await writeMonthlyRent(admin, input);
    assert.equal(made.status, "created");
    const rows = await bills(input.leaseId, zone);
    assert.equal(rows.length, 1);
    const { issue, posted, local, period, due } = rows[0];
    assert.deepEqual([issue, posted, period, due], [local, local, "2028-02-01", "2028-02-05"], zone);
    assert.equal(rows[0].snapshot, true);
  }
});

test("B-008 a receipt issued on UTC still wins after the company day changes", async () => {
  await zoneOfCompany("UTC");
  const { input } = await rentRequest();
  const made = await writeMonthlyRent(admin, input);
  assert.equal(made.status, "created");
  const before = await bills(input.leaseId, "UTC");
  assert.equal(before.length, 1);
  for (const zone of zones) {
    await zoneOfCompany(zone);
    assert.deepEqual(await writeMonthlyRent(admin, input), { ...made, replay: true });
    const again = await writeMonthlyRent(admin, { ...input, requestId: randomUUID() });
    assert.deepEqual([again.status, again.invoiceId, again.planDigest], ["already_issued", made.invoiceId, input.expectedDigest]);
    assert.deepEqual(await bills(input.leaseId, "UTC"), before);
  }
});

async function original() {
  const id = (await q(`INSERT INTO ledger_transactions(org_id,kind,currency,effective_date,source_table)
    VALUES($1,'expense','TWD','2026-11-01','expenses') RETURNING id`, [org]))[0].id;
  await q(`INSERT INTO ledger_entries(org_id,transaction_id,account,amount_minor,currency) VALUES
    ($1,$2,'expense',100,'TWD'),($1,$2,'cash_clearing',-100,'TWD')`, [org, id]);
  return id;
}

const calls = [
  "SELECT public.post_reversal($1::uuid,'Synthetic correction') AS id",
  "SELECT public.post_reversal($1::uuid,'Synthetic correction',NULL::uuid) AS id",
];
test("B-010 both reversal signatures use the original company, under the staff member's own rights", async () => {
  for (const zone of zones) {
    await zoneOfCompany(zone);
    for (const call of calls) {
      const id = await original();
      const reversal = await txOn(db, admin.userId, async c => (await c.query<{ id: string }>(call, [id])).rows[0].id, scope);
      assert.deepEqual(await q(`SELECT t.effective_date=(t.created_at AT TIME ZONE o.timezone)::date AS local,
          (SELECT amount_minor::text FROM ledger_entries WHERE transaction_id=t.id AND account='expense') AS amount
        FROM ledger_transactions t JOIN organizations o ON o.id=t.org_id
        WHERE t.id=$1 AND t.reverses_transaction_id=$2 AND t.kind='reversal' AND t.org_id=$3`, [reversal, id, org]),
      [{ local: true, amount: "-100" }], zone);
    }
  }
});

test("B-010 at 07:00 on 1 January in Taiwan the reversal belongs to January there and December in Los Angeles", async () => {
  // Both functions pin pg_catalog first. Shadow only now() for the clone owner inside this transaction.
  // No grants, no change to either body. Rollback restores both search paths, even on assertion failure.
  await q("BEGIN");
  try {
    await q("CREATE SCHEMA test_clock");
    await q(`CREATE FUNCTION test_clock.now() RETURNS timestamptz LANGUAGE sql STABLE AS $$ SELECT timestamptz '2032-01-01 07:00:00+08' $$`);
    await q("ALTER FUNCTION public.post_reversal(uuid,text) SET search_path=test_clock,pg_catalog,public,pg_temp");
    await q("ALTER FUNCTION public.post_reversal(uuid,text,uuid) SET search_path=test_clock,pg_catalog,public,pg_temp");
    for (const [zone, expected] of [["America/Los_Angeles", "2031-12-31"], ["Asia/Taipei", "2032-01-01"]]) {
      await zoneOfCompany(zone);
      // The preceding month is already closed in each case.
      await q(`INSERT INTO month_closes(org_id,period_month,closed_by)
        VALUES($1,date_trunc('month',$2::date) - interval '1 month',$3)`, [org, expected, admin.userId]);
      for (const call of calls) {
        const [row] = await q(call, [await original()]);
        assert.deepEqual(await q(`SELECT effective_date::text AS day,to_char(effective_date,'YYYY-MM') AS month
          FROM ledger_transactions WHERE id=$1`, [row.id]), [{ day: expected, month: expected.slice(0, 7) }], zone);
      }
    }
  } finally { await q("ROLLBACK"); }
});

test("B-010 neither reversal is available anonymously or against another company", async () => {
  const other = randomUUID();
  await q("INSERT INTO organizations(id,name,country_code,default_currency,timezone,environment) VALUES($1,'Other','TW','TWD','UTC','live')", [other]);
  await q("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active')", [other, USERS.coastAdmin]);
  const id = await original();
  for (const call of calls) {
    await assert.rejects(txOn(db, USERS.coastAdmin, c => c.query(call, [id]), { orgId: other, environment: "live" }),
      (e: unknown) => e instanceof Error && (e.cause as { code?: string })?.code === "42501");
  }
  assert.deepEqual(await q(`SELECT has_function_privilege('anon','public.post_reversal(uuid,text)','EXECUTE') AS two,
    has_function_privilege('anon','public.post_reversal(uuid,text,uuid)','EXECUTE') AS three`), [{ two: false, three: false }]);
  assert.equal((await q("SELECT id FROM ledger_transactions WHERE reverses_transaction_id=$1", [id])).length, 0);
});

test("B-010 undo and reapply restore both function bodies with the same owners, settings and rights", async () => {
  const file = "20261231235950_one_company_day.sql";
  const definitions = () => q<{ prosrc: string }>(`SELECT oid, prosrc, proowner, proconfig, prosecdef, proacl::text FROM pg_catalog.pg_proc
    WHERE oid IN ('public.post_reversal(uuid,text)'::regprocedure,'public.post_reversal(uuid,text,uuid)'::regprocedure) ORDER BY oid`);
  const current = await definitions();
  assert.equal(current.length, 2);
  await db.query(readFileSync(`scripts/rollback/${file}`, "utf8"));
  const previous = await definitions();
  await db.query(readFileSync(`supabase/migrations/${file}`, "utf8"));
  assert.deepEqual(await definitions(), current);
  assert.deepEqual(previous, current.map(row => ({
    ...row, prosrc: row.prosrc.replace("(SELECT (now() AT TIME ZONE o.timezone)::date FROM public.organizations o WHERE o.id = t.org_id)",
      "(timezone('Asia/Taipei', now()))::date"),
  })));
});

async function linkOwner(zone: string) {
  await zoneOfCompany(zone);
  const owner = await syntheticOwner(db, org);
  const { propertyId } = await createProperty(admin, {
    name: randomUUID(), city: "台北市", district: "大安區", street: randomUUID(), currency: "TWD",
    ownerMode: owner.contact, ownerName: "", ownerEmail: "", ownerPhone: "", canViewTenantPhone: false,
    unitLabel: "3F", floor: "3", rentalMode: "whole_unit", rooms: [{ label: "3F", roomType: "whole_home", baseRentMajor: 10000 }],
  });
  return { session: owner.session, property: propertyId };
}

test("B-042b the selected owner sees the new home immediately and another owner does not", async () => {
  const stranger = await syntheticOwner(db, org);
  for (const zone of zones) {
    const { session, property } = await linkOwner(zone);
    assert.deepEqual((await ownerPropertyNames(session)).map(p => p.id), [property], zone);
    assert.deepEqual(await ownerPropertyNames(stranger.session), [], zone);
  }
});

// A company-day-only write can fail the access test above in the east. The current UTC write
// can fail the company-calendar approval check in the west. Keep the desired pair explicit.
test("B-042b the first day of ownership is the company's day", { todo: "Align owner access and historical report eligibility together" }, async () => {
  for (const zone of zones) {
    const { session, property } = await linkOwner(zone);
    assert.equal(await approvalActorAdmitted(session), true, zone);
    assert.deepEqual(await q(`SELECT po.effective_from=(po.created_at AT TIME ZONE o.timezone)::date AS local
      FROM property_owners po JOIN organizations o ON o.id=po.org_id WHERE po.property_id=$1`, [property]), [{ local: true }], zone);
  }
});
