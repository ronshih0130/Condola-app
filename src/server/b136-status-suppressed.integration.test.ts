import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { disposableDbUrl } from "./test-disposable-db";
import { asApiRole } from "./esign/line-source-guard.test";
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

async function admit(db: Client, org: string, fixture: Bill, kind: Kind, email: boolean, emailStatus: "accepted" | "failed" | "unknown" | "queued" = "accepted", current?: { day: string; scheduled: string; occurrence: string; principal: string }) {
  const event = randomUUID();
  const admission = randomUUID();
  const day = current?.day ?? (kind === "rent_due" ? "2026-06-01" : "2026-06-05");
  const scheduled = current?.scheduled ?? day + "T03:00:00.000Z";
  await db.query(`
    INSERT INTO app.b010_source_events(id,org_id,lease_id,invoice_id,kind,occurrence_key,local_date,created_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8)
  `, [event, org, fixture.lease, fixture.invoice, kind, current?.occurrence ?? event, day, scheduled]);
  await db.query("INSERT INTO app.b136_rent_event_owners(org_id,event_id) VALUES($1,$2)", [org, event]);
  await db.query(`
    INSERT INTO app.b136_rent_admissions(id,org_id,event_id,invoice_id,contact_id,kind,line_bound,line_planned,email_planned,admitted_at,principal_id)
    VALUES($1,$2,$3,$4,$5,$6,false,false,$7,$8,$9)
  `, [admission, org, event, fixture.invoice, fixture.contact, kind, email, scheduled, current?.principal ?? null]);
  if (email) {
    await db.query(`
      INSERT INTO app.b028_delivery_attempts(org_id,source_kind,source_id,recipient_key,channel,status,attempt,created_at,updated_at)
      VALUES($1,'b136_rent',$2,$3,'email',$6,1,$4,$5)
    `, [org, admission, "tenant:" + fixture.contact, scheduled, current?.scheduled ?? "2026-06-02T09:15:00.000Z", emailStatus]);
  }
  return admission;
}


test("PLT-55 AC11 dated suppression preserves sent and legacy outcomes", async () => inTransaction(async db => {
  assert.equal((await db.query("SELECT to_regprocedure('app.b136_status(uuid,uuid,uuid,text,integer)') IS NOT NULL AS present")).rows[0].present,
    true, "dated suppression status overload missing");
  const local = await bill(db, ORG_ID);
  await admit(db, ORG_ID, local, "rent_due", true);
  await admit(db, ORG_ID, local, "rent_overdue", false);
  const read = (kind: Kind) => readB136RentStatusOn(db, ORG_ID, local.invoice, local.contact, kind);
  await db.query("SELECT set_config('app.active_org_id',$1,true)", [ORG_ID]);
  await db.query("SAVEPOINT status_read");
  await asApiRole(db, "service_role");
  assert.equal((await read("rent_overdue"))?.status, "no_channel");
  await db.query("ROLLBACK TO SAVEPOINT status_read");
  await db.query("RELEASE SAVEPOINT status_read");
  await db.query("UPDATE app.b136_rent_admissions SET suppression_reason='suppressed_by_preference' WHERE org_id=$1 AND invoice_id=$2 AND contact_id=$3", [ORG_ID,local.invoice,local.contact]);
  await asApiRole(db, "service_role");
  const noChannel = await read("rent_overdue");
  assert.equal(noChannel?.status, "no_channel");
  assert.equal(noChannel?.scheduledDate, "2026-06-05");
  assert.equal(noChannel?.acceptedAt, null);
  assert.deepEqual(noChannel?.channels, []);
  const sent = await read("rent_due");
  assert.equal(sent?.status, "sent");
  assert.equal(sent?.acceptedAt?.toISOString(), "2026-06-02T09:15:00.000Z");
  assert.deepEqual(sent?.channels, ["Email"]);
  const legacy = await db.query("SELECT * FROM app.b136_status($1,$2,$3,$4)", [ORG_ID,local.invoice,local.contact,"rent_overdue"]);
  assert.deepEqual(legacy.rows, [{line_sent:false,email_sent:false,line_bound:false,email_present:false,pending:false}]);
}));

for (const emailStatus of ["failed", "unknown", "queued"] as const) {
  test(`PLT-55 AC11 Email ${emailStatus} while ON then OFF preserves actual outcome`, async () => inTransaction(async db => {
    const local = await bill(db, ORG_ID);
    await db.query(`
      INSERT INTO app.b120_handoff_preferences(org_id,persona,contact_id,handoff_action)
      VALUES($1,'tenant',$2,true)
      ON CONFLICT(org_id,persona,contact_id) DO UPDATE SET handoff_action=true
    `, [ORG_ID, local.contact]);
    await admit(db, ORG_ID, local, "rent_due", true, emailStatus);
    await db.query("SELECT set_config('app.active_org_id',$1,true)", [ORG_ID]);
    if (emailStatus === "queued") {
      assert.equal((await db.query(`
        SELECT d.status FROM app.b028_delivery_attempts d
        JOIN app.b136_rent_admissions a ON a.org_id=d.org_id AND a.id=d.source_id
        WHERE a.org_id=$1 AND a.invoice_id=$2 AND a.contact_id=$3 AND a.kind='rent_due'
          AND d.source_kind='b136_rent' AND d.channel='email'
      `, [ORG_ID, local.invoice, local.contact])).rows[0].status, "queued");
    } else {
      await db.query("SAVEPOINT status_read");
      await asApiRole(db, "service_role");
      assert.equal((await readB136RentStatusOn(db, ORG_ID, local.invoice, local.contact, "rent_due"))?.status, "not_sent");
      await db.query("ROLLBACK TO SAVEPOINT status_read");
      await db.query("RELEASE SAVEPOINT status_read");
    }
    // Reproduce the durable changes made by the preference switch: admission
    // is marked OFF, but only a still-pending attempt receives its own reason.
    await db.query("UPDATE app.b120_handoff_preferences SET handoff_action=false WHERE org_id=$1 AND persona='tenant' AND contact_id=$2", [ORG_ID, local.contact]);
    await db.query(`
      UPDATE app.b136_rent_admissions SET suppression_reason='suppressed_by_preference'
      WHERE org_id=$1 AND invoice_id=$2 AND contact_id=$3
    `, [ORG_ID, local.invoice, local.contact]);
    await db.query(`
      UPDATE app.b028_delivery_attempts d SET status='failed',suppression_reason='suppressed_by_preference'
      FROM app.b136_rent_admissions a
      WHERE a.org_id=$1 AND a.invoice_id=$2 AND a.contact_id=$3
        AND d.org_id=a.org_id AND d.source_kind='b136_rent' AND d.source_id=a.id
        AND d.status='queued'
    `, [ORG_ID, local.invoice, local.contact]);
    await asApiRole(db, "service_role");
    const outcome = await readB136RentStatusOn(db, ORG_ID, local.invoice, local.contact, "rent_due");
    assert.equal(outcome?.status, emailStatus === "queued" ? "suppressed_preference" : "not_sent");
    assert.equal(outcome?.scheduledDate, "2026-06-01");
    assert.equal(outcome?.acceptedAt, null);
    assert.deepEqual(outcome?.channels, []);
  }));
}

test("PLT-55 AC11 tenant OFF RPC suppresses queued rent due but preserves failed Email", async () => {
  for (const emailStatus of ["queued", "failed", "claimed"] as const) {
    await inTransaction(async db => {
      const principal = emailStatus === "claimed" ? USERS.tenant2 : USERS.tenant;
      const local = (await db.query<Bill>(`
        SELECT i.id AS invoice,i.lease_id AS lease,lp.contact_id AS contact
        FROM public.invoices i
        JOIN public.lease_parties lp ON lp.org_id=i.org_id AND lp.lease_id=i.lease_id AND lp.role='primary'
        JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
        WHERE i.org_id=$1 AND c.user_id=$2 AND c.is_tenant AND c.archived_at IS NULL
        ORDER BY i.id LIMIT 1
      `, [ORG_ID, principal])).rows[0];
      assert.ok(local);
      // Claim eligibility requires a current unpaid rent occurrence and enabled delivery gates.
      let current: { day: string; scheduled: string; occurrence: string; principal: string } | undefined;
      if (emailStatus === "claimed") {
        for (const flag of ["notification_delivery_v2", "handoff_notifications_v3", "rent_reminders_v2"]) {
          await db.query("INSERT INTO platform_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [flag, JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
          await db.query("UPDATE organizations SET feature_flags=feature_flags || jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID, flag]);
        }
        await db.query(`UPDATE organizations SET feature_flags=feature_flags || '{"brand_v2":true,"brand_v3":true}'::jsonb WHERE id=$1`, [ORG_ID]);
        const date = (await db.query<{ day: string; occurrence: string; scheduled: string }>(`
          UPDATE invoices i SET due_date=(clock_timestamp() AT TIME ZONE o.timezone)::date+3
          FROM organizations o WHERE o.id=i.org_id AND i.org_id=$1 AND i.id=$2
          RETURNING (i.due_date-3)::text AS day,i.due_date::text||':-3' AS occurrence,clock_timestamp()::text AS scheduled
        `, [ORG_ID, local.invoice])).rows[0];
        current = { ...date, principal };
      }
      const admission = await admit(db, ORG_ID, local, "rent_due", true, emailStatus === "claimed" ? "queued" : emailStatus, current);
      const hash = randomUUID().replaceAll("-", "").repeat(2);
      await db.query("INSERT INTO auth_sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')", [principal, hash]);
      await db.query("SELECT set_config('app.active_org_id',$1,true)", [ORG_ID]);
      await asApiRole(db, "service_role");
      const read = () => readB136RentStatusOn(db, ORG_ID, local.invoice, local.contact, "rent_due");
      const before = await db.query("SELECT app.b120_self_preferences_read($1,$2,'tenant') AS prefs", [hash, ORG_ID]);
      assert.equal(before.rows[0].prefs.handoffAction, true);
      if (emailStatus === "claimed") {
        const claims = await db.query("SELECT * FROM app.b028_delivery_claim($1,'email',100,300)", [ORG_ID]);
        assert.ok(claims.rows.some(row => row.source_kind === "b136_rent" && row.source_id === admission && row.recipient_key === "tenant:" + local.contact), "fixture Email must be claimed before OFF");
        // Leave the claim unstarted: only provider-start would cross the send fence.
        assert.equal((await read())?.status, "pending");
      }
      if (emailStatus === "failed") assert.equal((await read())?.status, "not_sent");
      const patched = await db.query("SELECT app.b120_self_preferences_patch($1,$2,'tenant',false,NULL,$3) AS prefs", [hash, ORG_ID, randomUUID()]);
      assert.equal(patched.rows[0].prefs.handoffAction, false);
      const outcome = await read();
      assert.equal(outcome?.status, emailStatus === "failed" ? "not_sent" : "suppressed_preference", emailStatus);
      assert.equal(outcome?.scheduledDate, current?.day ?? "2026-06-01");
      assert.equal(outcome?.acceptedAt, null);
      assert.deepEqual(outcome?.channels, []);
    });
  }
});

test("PLT-55 AC11 contact switches are exact and staff cannot patch", async () => inTransaction(async db => {
  const local = await bill(db, ORG_ID);
  const foreign = await bill(db, ORG2_ID);
  for (const persona of ["tenant","owner","vendor"]) {
    for (const action of [false,true]) {
      for (const result of [false,true]) {
        await db.query("INSERT INTO app.b120_handoff_preferences(org_id,persona,contact_id,handoff_action,handoff_result) VALUES($1,$2,$3,$4,$5) ON CONFLICT(org_id,persona,contact_id) DO UPDATE SET handoff_action=excluded.handoff_action,handoff_result=excluded.handoff_result", [ORG_ID,persona,local.contact,action,result]);
        await db.query("SAVEPOINT preference_read");
        await asApiRole(db, "service_role");
        assert.equal((await db.query("SELECT app.b120_category_allowed($1,$2,$3,'handoff_action') AS allowed", [ORG_ID,persona,local.contact])).rows[0].allowed, action);
        assert.equal((await db.query("SELECT app.b120_category_allowed($1,$2,$3,'handoff_action') AS allowed", [ORG2_ID,persona,foreign.contact])).rows[0].allowed, true);
        await db.query("ROLLBACK TO SAVEPOINT preference_read");
        await db.query("RELEASE SAVEPOINT preference_read");
      }
    }
  }
  const hash = randomUUID().replaceAll("-", "").repeat(2);
  await db.query("INSERT INTO auth_sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",[USERS.admin,hash]);
  await asApiRole(db, "service_role");
  await assert.rejects(db.query("SELECT app.b120_self_preferences_patch($1,$2,'tenant',false,true,$3)", [hash,ORG_ID,randomUUID()]), {code:"42501"});
}));

test("PLT-55 AC11 replacement overload preserves service-only privileges and owner", async () => inTransaction(async db => {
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
        await asApiRole(db, role);
        await assert.rejects(db.query(sql, [ORG_ID, local.invoice, local.contact, "rent_due"]), { code: "42501" });
      } finally {
        await db.query("ROLLBACK TO SAVEPOINT status_acl");
        await db.query("RELEASE SAVEPOINT status_acl");
      }
    }
  }
}));
