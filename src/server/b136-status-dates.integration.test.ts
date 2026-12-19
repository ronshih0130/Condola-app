import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { ORG_ID, ORG2_ID } from "./ids";
import { disposableDbUrl } from "./test-disposable-db";
import { readB136RentStatusOn } from "./b136-rent-status";

const target = disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
type Bill = { invoice: string; lease: string; contact: string };
type Kind = "rent_due" | "rent_overdue";

async function inTransaction(run: (db: Client) => Promise<void>) {
  const db = new Client({ connectionString: target.href });
  await db.connect();
  try {
    await db.query("BEGIN");
    try {
      await run(db);
    } finally {
      await db.query("ROLLBACK");
    }
  } finally {
    await db.end();
  }
}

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

test("MGT-181 B136 durable status dates and legacy evidence", async () => inTransaction(async db => {
  const local = await bill(db, ORG_ID);
  const foreign = await bill(db, ORG2_ID);
  await admit(db, ORG_ID, local, "rent_due", true);
  await admit(db, ORG_ID, local, "rent_overdue", false);
  await admit(db, ORG2_ID, foreign, "rent_due", true);

  await db.query("SET LOCAL ROLE service_role");
  await db.query("SELECT set_config('app.active_org_id',$1,true)", [ORG_ID]);
  for (const kind of ["rent_due", "rent_overdue"] as const) {
    const args = [ORG_ID, local.invoice, local.contact, kind];
    const legacy = (await db.query("SELECT * FROM app.b136_status($1,$2,$3,$4)", args)).rows;
    const extended = (await db.query("SELECT line_sent,email_sent,line_bound,email_present,pending,outcome,accepted_at,scheduled_at,scheduled_date::text AS scheduled_date FROM app.b136_status($1,$2,$3,$4,2)", args)).rows;
    const sent = kind === "rent_due";
    const expected = { line_sent: false, email_sent: sent, line_bound: false, email_present: sent, pending: false };
    assert.deepEqual(legacy, [expected]);
    const day = sent ? "2026-06-01" : "2026-06-05";
    const acceptedAt = sent ? new Date("2026-06-02T09:15:00.000Z") : null;
    const scheduledAt = new Date(day + "T03:00:00.000Z");
    assert.deepEqual(extended, [{
      ...expected, outcome: sent ? "sent" : "no_channel",
      accepted_at: acceptedAt, scheduled_at: scheduledAt, scheduled_date: day,
    }]);
    const parsed = await readB136RentStatusOn(db, ORG_ID, local.invoice, local.contact, kind);
    assert.equal(parsed?.status, sent ? "sent" : "no_channel");
    assert.deepEqual(parsed?.acceptedAt, acceptedAt);
    assert.deepEqual(parsed?.scheduledAt, scheduledAt);
    assert.equal(parsed?.scheduledDate, day);
  }
  await db.query("SELECT set_config('app.active_org_id',$1,true)", [ORG2_ID]);
  assert.equal((await db.query("SELECT * FROM app.b136_status($1,$2,$3,$4,2)",
    [ORG2_ID, foreign.invoice, foreign.contact, "rent_due"])).rows.length, 1);
  await db.query("SELECT set_config('app.active_org_id',$1,true)", [ORG_ID]);
  for (const args of [
    [ORG2_ID, foreign.invoice, foreign.contact, "rent_due"],
    [ORG_ID, foreign.invoice, foreign.contact, "rent_due"],
    [ORG_ID, local.invoice, foreign.contact, "rent_due"],
  ]) {
    assert.deepEqual((await db.query("SELECT * FROM app.b136_status($1,$2,$3,$4)", args)).rows, []);
    assert.deepEqual((await db.query("SELECT * FROM app.b136_status($1,$2,$3,$4,2)", args)).rows, []);
  }
}));

test("MGT-181 B136 two offsets return one coherent accepted timestamp", async () => inTransaction(async db => {
  const local = await bill(db, ORG_ID);
  await admit(db, ORG_ID, local, "rent_due", false);
  const event = (await db.query(`UPDATE app.b136_rent_admissions SET line_bound=true,line_planned=true
    WHERE org_id=$1 AND invoice_id=$2 AND contact_id=$3 AND kind='rent_due' RETURNING event_id`,
    [ORG_ID, local.invoice, local.contact])).rows[0].event_id;
  const channel = (await db.query("SELECT id FROM line_channels WHERE mode='platform_default' AND is_active")).rows[0].id;
  await db.query(`INSERT INTO line_push_usage(line_channel_id,period_month) VALUES($1,'2026-06-01')
    ON CONFLICT DO NOTHING`, [channel]);
  await db.query(`INSERT INTO app.b033_org_push_budgets(line_channel_id,org_id,period_month,budget)
    VALUES($1,$2,'2026-06-01',180) ON CONFLICT DO NOTHING`, [channel, ORG_ID]);

  for (const offset of [-3, 0]) {
    const accepted = offset === 0;
    const notification = (await db.query(`INSERT INTO notifications(org_id,recipient_contact_id,lease_id,event_type,template_key,locale)
      VALUES($1,$2,$3,'rent_due','local-test','en') RETURNING id`, [ORG_ID, local.contact, local.lease])).rows[0].id;
    const claim = (await db.query(`INSERT INTO app.b037_rent_push_claims(org_id,event_id,kind,version,recipient_contact_id,
      reminder_offset,lease_id,notification_id,state) VALUES($1,$2,'rent_due',1,$3,$4,$5,$6,$7) RETURNING claim_id`,
      [ORG_ID, event, local.contact, offset, local.lease, notification, accepted ? "sent" : "claimed"])).rows[0].claim_id;
    // The released reservation completed earlier but is never acceptance evidence.
    await db.query(`INSERT INTO app.b033_push_reservations(claim_id,line_channel_id,org_id,notification_id,
      period_month,status,completed_at,notification_deadline) VALUES($1,$2,$3,$4,'2026-06-01',$5,$6,'2026-06-10')`,
      [claim, channel, ORG_ID, notification, accepted ? "settled" : "released",
        accepted ? "2026-06-02T09:15:00Z" : "2026-06-01T04:00:00Z"]);
  }
  await db.query("SET LOCAL ROLE service_role");
  await db.query("SELECT set_config('app.active_org_id',$1,true)", [ORG_ID]);
  const args = [ORG_ID, local.invoice, local.contact, "rent_due"];
  const rows = (await db.query(`SELECT line_sent,email_sent,line_bound,email_present,outcome,accepted_at,
    scheduled_at,scheduled_date::text AS scheduled_date FROM app.b136_status($1,$2,$3,$4,2)`, args)).rows;
  assert.deepEqual(rows, [{
    line_sent: true, email_sent: false, line_bound: true, email_present: false, outcome: "sent",
    accepted_at: new Date("2026-06-02T09:15:00Z"), scheduled_at: new Date("2026-06-01T03:00:00Z"),
    scheduled_date: "2026-06-01",
  }]);
}));

test("MGT-181 B136 status overload preserves service-only privileges and owner", async () => inTransaction(async db => {
  const acl = await db.query(`
    SELECT p.proowner,p.prosecdef,p.proconfig,
      has_function_privilege('anon',p.oid,'EXECUTE') AS anon,
      has_function_privilege('authenticated',p.oid,'EXECUTE') AS authenticated,
      has_function_privilege('service_role',p.oid,'EXECUTE') AS service,
      EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
        WHERE a.grantee=0 AND a.privilege_type='EXECUTE') AS public_execute
    FROM pg_catalog.pg_proc p
    WHERE p.oid IN ('app.b136_status(uuid,uuid,uuid,text)'::regprocedure,
                    'app.b136_status(uuid,uuid,uuid,text,integer)'::regprocedure)
    ORDER BY p.pronargs
  `);
  assert.equal(acl.rows.length, 2);
  assert.deepEqual(acl.rows[1], acl.rows[0]);
  assert.deepEqual(acl.rows[0], {
    proowner: acl.rows[0].proowner, prosecdef: true,
    proconfig: ["search_path=pg_catalog, public, app, pg_temp"],
    anon: false, authenticated: false, service: true, public_execute: false,
  });
  const local = await bill(db, ORG_ID);
  for (const role of ["anon", "authenticated"] as const) {
    for (const sql of [
      "SELECT * FROM app.b136_status($1,$2,$3,$4)",
      "SELECT * FROM app.b136_status($1,$2,$3,$4,2)",
    ]) {
      await db.query("SAVEPOINT status_acl");
      try {
        await db.query(`SET LOCAL ROLE ${role}`);
        await assert.rejects(db.query(sql, [ORG_ID, local.invoice, local.contact, "rent_due"]), { code: "42501" });
      } finally {
        await db.query("ROLLBACK TO SAVEPOINT status_acl");
        await db.query("RELEASE SAVEPOINT status_acl");
      }
    }
  }
}));
