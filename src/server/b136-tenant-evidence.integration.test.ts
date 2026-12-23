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

// The seeded bill by its number: the first by random id may be one that earlier suites left in the shared database.
async function bill(db: Client, org: string): Promise<Bill> {
  const result = await db.query<Bill>(`
    SELECT i.id AS invoice,i.lease_id AS lease,lp.contact_id AS contact
    FROM public.invoices i
    JOIN public.lease_parties lp ON lp.org_id=i.org_id AND lp.lease_id=i.lease_id AND lp.role='primary'
    JOIN public.leases l ON l.org_id=i.org_id AND l.id=i.lease_id AND l.status='active'
    WHERE i.org_id=$1 AND i.invoice_number=$2
  `, [org, org === ORG2_ID ? "INV-COAST-001" : "INV-SEED-001"]);
  assert.equal(result.rowCount, 1);
  return result.rows[0];
}

async function admit(db: Client, org: string, fixture: Bill, kind: Kind, email: boolean, emailStatus: "accepted" | "failed" = "accepted") {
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
      VALUES($1,'b136_rent',$2,$3,'email',$6,1,$4,$5)
    `, [org, admission, "tenant:" + fixture.contact, scheduled, "2026-06-02T09:15:00.000Z", emailStatus]);
  }
}

// MGT-181: real authenticated RLS and service RPC, in a disposable clone.
// Namespace import and named assertion permit red-on-base on the previous reader.
test("MGT-181 RED-B136-TENANT-EVIDENCE authorized tenant reminder evidence", async t => {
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
    // Isolated unpaid bills in the previous organization month, with a due date
    // in the current month so period-based row matching is exercised.
    async function unpaidInvoice(fixture: Bill, org: string, monthsAgo = 1) {
      const row = (await db.query<{ id: string; month: string }>(`
        INSERT INTO invoices(org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,
          due_date,period_start,period_end,status,source)
        SELECT i.org_id,i.property_id,i.lease_id,$2,$3,i.currency,
          date_trunc('month', now() AT TIME ZONE o.timezone)::date,
          (date_trunc('month', now() AT TIME ZONE o.timezone) - make_interval(months => $4::int) + interval '1 day')::date,
          (date_trunc('month', now() AT TIME ZONE o.timezone) - make_interval(months => $4::int - 1) - interval '1 day')::date,'open','one_off'
        FROM invoices i JOIN organizations o ON o.id=i.org_id WHERE i.id=$1
        RETURNING id,to_char(period_start,'YYYY-MM') AS month
      `, [fixture.invoice, fixture.contact, randomUUID(), monthsAgo])).rows[0];
      fixture.invoice = row.id;
      await db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor)
        VALUES($1,$2,1,'rent','Rent',100000,100000)`, [org, row.id]);
      return row;
    }
    const { id: invoice, month } = await unpaidInvoice(local, ORG_ID);
    await unpaidInvoice(foreign, ORG2_ID);
    const coTenant = (await db.query<{ id: string }>(
      "INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic co-tenant',true) RETURNING id", [ORG_ID])).rows[0].id;
    await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')", [ORG_ID, local.lease, coTenant]);
    await admit(db, ORG_ID, local, "rent_due", true);
    await admit(db, ORG_ID, local, "rent_overdue", false);
    // Evidence really exists for the wrong contact too: ownership must suppress it.
    await admit(db, ORG_ID, { ...local, contact: coTenant }, "rent_due", true);
    await admit(db, ORG2_ID, foreign, "rent_due", true);

    async function session(role: "admin" | "manager" | "accountant" | "maintenance", org = ORG_ID): Promise<Session> {
      const userId = org === ORG2_ID ? USERS.coastAdmin : USERS[role], sessionId = randomUUID();
      await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
        [sessionId, userId, randomUUID()]);
      return { userId, sessionId, orgId: org, liveOrgId: org, kind: "staff", role,
        environment: "live", locale: "en", calendar: "gregorian", leaseId: null, name: "Synthetic", email: "" };
    }
    const admin = await session("admin");
    const coastAdmin = await session("admin", ORG2_ID);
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
      { invoiceId: invoice, leaseId: local.lease, month, kind: "rent_due", outcome: "sent", acceptedAt: new Date("2026-06-02T09:15:00.000Z"), scheduledDate: "2026-06-01", channels: ["Email"] },
      { invoiceId: invoice, leaseId: local.lease, month, kind: "rent_overdue", outcome: "no_channel", acceptedAt: null, scheduledDate: "2026-06-05", channels: [] },
    ];
    for (const staff of [admin, manager, accountant]) {
      assert.deepEqual(await reader.tenantReminderEvidence(staff, local.contact), expected, staff.role ?? undefined);
    }
    assert.deepEqual(await reader.tenantReminderEvidence(maintenance, local.contact), [], "P-MNT denied");
    assert.deepEqual(await reader.tenantReminderEvidence(null, local.contact), [], "unauthenticated denied");
    assert.deepEqual(await reader.tenantReminderEvidence({ ...admin, sessionId: randomUUID() }, local.contact), [], "invalid session denied");
    assert.deepEqual(await reader.tenantReminderEvidence(admin, foreign.contact), [], "other org denied");
    assert.deepEqual(await reader.tenantReminderEvidence(admin, coTenant), [], "co-tenant of another payer denied");
    assert.deepEqual(await reader.tenantReminderEvidence(admin, local.contact), expected, "only owned invoice survives");
    assert.deepEqual(await snapshot(), before, "no evidence or audit rows written");

    await t.test("MGT-181 reverse other-org session sees only its own contact", async () => {
      const evidence = await reader.tenantReminderEvidence(coastAdmin, foreign.contact);
      assert.equal(evidence.length, 1);
      assert.equal(evidence[0].invoiceId, foreign.invoice);
      assert.deepEqual(await reader.tenantReminderEvidence(coastAdmin, local.contact), []);
    });

    await t.test("MGT-181 evidence read uses separate authenticated and service transactions", async () => {
      const { readOwnedReminderInvoicesOn, readTenantReminderEvidence } = await import("./b136-tenant-evidence");
      const { tx } = await import("./db");
      const owned = await tx(admin.userId, async client => {
        assert.equal((await client.query("SELECT current_user")).rows[0].current_user, "authenticated");
        const invoices = await readOwnedReminderInvoicesOn(client, ORG_ID, local.contact);
        assert.equal((await client.query("SELECT current_user")).rows[0].current_user, "authenticated");
        return invoices;
      }, { orgId: ORG_ID, environment: "live" }, { isolation: "repeatable read", readOnly: true });
      assert.deepEqual(await readTenantReminderEvidence(admin.userId, ORG_ID, local.contact, owned), expected);
    });

    await t.test("MGT-181 leaseId and month match the 繳款 row", async () => {
      const overview = await reader.tenantOverview(admin, local.contact, {
        enabled: async () => true, leaseEnd: async () => false,
      });
      assert.equal(overview.state, "ready");
      if (overview.state !== "ready" || overview.payments?.state !== "ready") {
        assert.fail("payment rows unavailable");
      }
      const row = overview.payments.months.find(item => item.leaseId === local.lease && item.month === month);
      assert.ok(row);
      const evidence = await reader.tenantReminderEvidence(admin, local.contact);
      assert.equal(evidence.length, 2);
      for (const item of evidence) {
        assert.equal(item.leaseId, row.leaseId);
        assert.equal(item.month, row.month);
      }
    });

    await t.test("MGT-181 legacy null bill-to invoice is the primary party's only", async () => {
      await db.query("UPDATE invoices SET bill_to_contact_id=NULL WHERE id=$1", [invoice]);
      const beforeRead = await snapshot();
      assert.deepEqual(await reader.tenantReminderEvidence(admin, coTenant), []);
      assert.deepEqual(await reader.tenantReminderEvidence(admin, local.contact), expected);
      assert.deepEqual(await snapshot(), beforeRead, "no evidence or audit rows written");
    });

    await t.test("MGT-181 paid invoice returns no reminder evidence", async () => {
      await db.query("UPDATE invoices SET status='paid',paid_minor=total_minor WHERE id=$1", [invoice]);
      const beforeRead = await snapshot();
      assert.deepEqual(await reader.tenantReminderEvidence(admin, local.contact), []);
      assert.deepEqual(await snapshot(), beforeRead, "no evidence or audit rows written");
    });

    await t.test("MGT-181 co-tenant billed invoice is visible only to that co-tenant", async () => {
      const ownBill = { ...local, contact: coTenant };
      const row = await unpaidInvoice(ownBill, ORG_ID);
      await admit(db, ORG_ID, ownBill, "rent_due", true);
      await admit(db, ORG_ID, { ...ownBill, contact: local.contact }, "rent_due", true);
      const evidence = await reader.tenantReminderEvidence(admin, coTenant);
      assert.deepEqual(evidence, [{
        invoiceId: row.id, leaseId: ownBill.lease, month: row.month, kind: "rent_due", outcome: "sent",
        acceptedAt: new Date("2026-06-02T09:15:00.000Z"), scheduledDate: "2026-06-01", channels: ["Email"],
      }]);
      assert.deepEqual(await reader.tenantReminderEvidence(admin, local.contact), []);
    });

    await t.test("MGT-181 whole month keeps all sent and failed bills beyond 50", async () => {
      const expectedBills = new Map<string, string>();
      for (let index = 0; index < 51; index++) {
        const extra = { ...local };
        await unpaidInvoice(extra, ORG_ID);
        const failed = index === 50;
        await admit(db, ORG_ID, extra, "rent_due", true, failed ? "failed" : "accepted");
        expectedBills.set(extra.invoice, failed ? "not_sent" : "sent");
      }
      const older = { ...local };
      const olderRow = await unpaidInvoice(older, ORG_ID, 5);
      await admit(db, ORG_ID, older, "rent_due", true);
      const outside = { ...local };
      await unpaidInvoice(outside, ORG_ID, 6);
      await admit(db, ORG_ID, outside, "rent_due", true);

      const evidence = await reader.tenantReminderEvidence(admin, local.contact);
      assert.equal(evidence.length, 52);
      assert.deepEqual(new Map(evidence.slice(0, 51).map(item => [item.invoiceId, item.outcome])), expectedBills);
      assert.ok(evidence.slice(0, 51).every(item => item.month === month));
      assert.equal(evidence[51].invoiceId, olderRow.id);
      assert.equal(evidence[51].month, olderRow.month);
    });

    await t.test("MGT-140-AC1 / MGT-181 a later month's bill keeps its reminder, like its 繳款 row", async () => {
      const later = { ...local }, row = await unpaidInvoice(later, ORG_ID, -1);
      await admit(db, ORG_ID, later, "rent_due", true);
      const evidence = await reader.tenantReminderEvidence(admin, local.contact);
      assert.deepEqual(evidence.filter(item => item.month === row.month).map(item => [item.invoiceId, item.kind, item.outcome]), [[later.invoice, "rent_due", "sent"]]);
      assert.equal(evidence.length, 53);
    });
  } finally {
    loader._resolveFilename = original;
    await db.end();
    await clone.cleanup();
  }
});
