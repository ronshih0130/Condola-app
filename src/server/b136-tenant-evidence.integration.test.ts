import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import Module from "node:module";
import test from "node:test";
import { Client } from "pg";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { cloneTestDatabase } from "./test-database-clone";
import * as reader from "./b3-tenant-one";
import type { Session } from "./types";

type Bill = { invoice: string; lease: string; contact: string };
type Kind = "rent_due" | "rent_overdue";

async function bill(db: Client, org: string): Promise<Bill> {
  const result = await db.query<Bill>(`
    SELECT i.id AS invoice,i.lease_id AS lease,lp.contact_id AS contact
    FROM public.invoices i
    JOIN public.lease_parties lp ON lp.org_id=i.org_id AND lp.lease_id=i.lease_id AND lp.role='primary'
    WHERE i.org_id=$1 ORDER BY i.id LIMIT 1
  `, [org]);
  assert.ok(result.rows[0]);
  return result.rows[0];
}

async function admit(db: Client, org: string, fixture: Bill, kind: Kind, email: boolean) {
  const event = randomUUID();
  const admission = randomUUID();
  const day = kind === "rent_due" ? "2026-06-01" : "2026-06-05";
  const scheduled = day + "T03:00:00.000Z";
  await db.query(`
    INSERT INTO app.b010_source_events(id,org_id,lease_id,invoice_id,kind,occurrence_key,local_date,created_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8)
  `, [event, org, fixture.lease, fixture.invoice, kind, event, day, scheduled]);
  await db.query("INSERT INTO app.b136_rent_event_owners(org_id,event_id) VALUES($1,$2)", [org, event]);
  await db.query(`
    INSERT INTO app.b136_rent_admissions(id,org_id,event_id,invoice_id,contact_id,kind,line_bound,line_planned,email_planned,admitted_at)
    VALUES($1,$2,$3,$4,$5,$6,false,false,$7,$8)
  `, [admission, org, event, fixture.invoice, fixture.contact, kind, email, scheduled]);
  if (email) {
    await db.query(`
      INSERT INTO app.b028_delivery_attempts(org_id,source_kind,source_id,recipient_key,channel,status,attempt,created_at,updated_at)
      VALUES($1,'b136_rent',$2,$3,'email','accepted',1,$4,$5)
    `, [org, admission, "tenant:" + fixture.contact, scheduled, "2026-06-02T09:15:00.000Z"]);
  }
}

// MGT-181: real authenticated RLS and service RPC, in a disposable clone.
// Namespace import and named assertion permit red-on-base on the previous reader.
test("MGT-181 RED-B136-TENANT-EVIDENCE authorized tenant reminder evidence", async () => {
  assert.equal(typeof reader.tenantReminderEvidence, "function", "RED-B136-TENANT-EVIDENCE");
  const clone = await cloneTestDatabase();
  const db = new Client({ connectionString: clone.url });
  const loader = Module as unknown as { _resolveFilename: (request: string, ...rest: unknown[]) => string };
  const original = loader._resolveFilename;
  loader._resolveFilename = function (request, ...rest) {
    return request === "server-only" ? "util" : original.call(this, request, ...rest);
  };
  try {
    await db.connect();
    const local = await bill(db, ORG_ID);
    const foreign = await bill(db, ORG2_ID);
    // Isolated unpaid invoice explicitly assigned to the primary contact.
    const invoice = (await db.query<{ id: string }>(`
      INSERT INTO invoices(org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,due_date,status)
      SELECT org_id,property_id,lease_id,$2,$3,currency,'2026-06-01','open'
      FROM invoices WHERE id=$1 RETURNING id
    `, [local.invoice, local.contact, randomUUID()])).rows[0].id;
    local.invoice = invoice;
    await db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor)
      VALUES($1,$2,1,'rent','Rent',100000,100000)`, [ORG_ID, invoice]);
    const coTenant = (await db.query<{ id: string }>(
      "INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic co-tenant',true) RETURNING id", [ORG_ID])).rows[0].id;
    await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')", [ORG_ID, local.lease, coTenant]);
    await admit(db, ORG_ID, local, "rent_due", true);
    await admit(db, ORG_ID, local, "rent_overdue", false);
    // Evidence really exists for the wrong contact too: ownership must suppress it.
    await admit(db, ORG_ID, { ...local, contact: coTenant }, "rent_due", true);
    await admit(db, ORG2_ID, foreign, "rent_due", true);

    async function session(role: "admin" | "manager" | "accountant" | "maintenance"): Promise<Session> {
      const userId = USERS[role], sessionId = randomUUID();
      await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
        [sessionId, userId, randomUUID()]);
      return { userId, sessionId, orgId: ORG_ID, liveOrgId: ORG_ID, kind: "staff", role,
        environment: "live", locale: "en", calendar: "gregorian", leaseId: null, name: "Synthetic", email: "" };
    }
    const admin = await session("admin");
    const manager = await session("manager");
    const accountant = await session("accountant");
    const maintenance = await session("maintenance");
    const snapshot = async () => (await db.query(`SELECT
      (SELECT count(*) FROM app.b136_rent_admissions) admissions,
      (SELECT count(*) FROM app.b028_delivery_attempts) deliveries,
      (SELECT count(*) FROM app.b010_source_events) events,
      (SELECT count(*) FROM public.audit_log) audits`)).rows[0];
    const before = await snapshot();
    const expected = [
      { invoiceId: invoice, kind: "rent_due", outcome: "sent", acceptedAt: new Date("2026-06-02T09:15:00.000Z"), scheduledDate: "2026-06-01", channels: ["Email"] },
      { invoiceId: invoice, kind: "rent_overdue", outcome: "no_channel", acceptedAt: null, scheduledDate: "2026-06-05", channels: [] },
    ];
    for (const staff of [admin, manager, accountant]) {
      assert.deepEqual(await reader.tenantReminderEvidence(staff, local.contact, [invoice]), expected, staff.role);
    }
    assert.deepEqual(await reader.tenantReminderEvidence(maintenance, local.contact, [invoice]), [], "P-MNT denied");
    assert.deepEqual(await reader.tenantReminderEvidence(null, local.contact, [invoice]), [], "unauthenticated denied");
    assert.deepEqual(await reader.tenantReminderEvidence({ ...admin, sessionId: randomUUID() }, local.contact, [invoice]), [], "invalid session denied");
    assert.deepEqual(await reader.tenantReminderEvidence(admin, foreign.contact, [foreign.invoice]), [], "other org denied");
    assert.deepEqual(await reader.tenantReminderEvidence(admin, coTenant, [invoice]), [], "co-tenant of another payer denied");
    assert.deepEqual(await reader.tenantReminderEvidence(admin, local.contact, [foreign.invoice, invoice]), expected, "only owned invoice survives");
    assert.deepEqual(await snapshot(), before, "no evidence or audit rows written");
  } finally {
    loader._resolveFilename = original;
    await db.end();
    await clone.cleanup();
  }
});
