// MGT-158-AC22/AC24. Disposable DB only; all fixtures roll back; no mail adapter.
// Standalone base-compatible DB regression; no deadline3, v3 flow, or send3 imports.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { PDFDocument } from "pdf-lib";
import { disposableDbUrl } from "../test-disposable-db";
import { withClient } from "../db";
import { ORG_ID } from "../ids";
import { buildStoredConsent } from "../consent";
import { insertTestAuthSession } from "../test-auth-session";
import type { Session } from "../types";
import { EsignRepo, type TransactionRunner } from "./repo";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
process.env.ESIGN_ENABLED = "true";

async function fixture(work: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  await withClient(async c => {
    await c.query("BEGIN");
    try { await work(await setup(c)); } finally { await c.query("ROLLBACK"); }
  });
}
async function setup(c: import("pg").Client) {
  await c.query(`UPDATE organizations SET timezone='Asia/Taipei', feature_flags=feature_flags || '{"esign":true,"brand_v2":true,"brand_v3":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  const user = async (name: string) => {
    const id = randomUUID(), email = `${id}@example.com`;
    await c.query(`INSERT INTO auth.users(id,email,email_confirmed_at,raw_user_meta_data,role,aud) VALUES($1,$2,now(),'{}','authenticated','authenticated')`, [id, email]);
    await c.query(`INSERT INTO profiles(id,display_name) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET display_name=excluded.display_name`, [id, name]);
    return { id, email };
  };
  const admin = await user("30d admin"), tenant = await user("30d tenant");
  const contact = randomUUID();
  await c.query(`INSERT INTO contacts(id,org_id,display_name,email,user_id,is_tenant) VALUES($1,$2,'30d tenant',$3,$4,true)`, [contact, ORG_ID, tenant.email, tenant.id]);
  await c.query(`INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active')`, [ORG_ID, admin.id]);
  const session: Session = { userId: admin.id, sessionId: await insertTestAuthSession(c, admin.id), orgId: ORG_ID, liveOrgId: ORG_ID,
    environment: "live", kind: "staff", role: "admin", email: admin.email, name: "30d", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent: buildStoredConsent("reconsent") };
  const run: TransactionRunner = async (actor, fn) => {
    await c.query(`SELECT set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claim.role','service_role',true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)`, [actor, ORG_ID]);
    await c.query("SET LOCAL ROLE service_role");
    try { return await fn(c); } finally { await c.query("RESET ROLE").catch(() => undefined); }
  };
  const lease = async () => {
    const property = randomUUID(), unit = randomUUID(), id = randomUUID();
    await c.query(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'30d','TW','TWD','Asia/Taipei')`, [property, ORG_ID]);
    await c.query(`INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,'30d')`, [unit, ORG_ID, property]);
    await c.query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$4,$4,'2032-01-01','2033-01-31','TWD',0)`, [id, ORG_ID, property, unit]);
    await c.query(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')`, [ORG_ID, id, contact]);
    return { id, contact };
  };
  const doc = await PDFDocument.create(); doc.addPage(); const pdf = new Uint8Array(await doc.save());
  const dates = async (at: string, offset = 30) => (await c.query<{ day: string; date: string; expiry: Date }>(
    `SELECT ($1::timestamptz AT TIME ZONE timezone)::date::text AS day,
      (($1::timestamptz AT TIME ZONE timezone)::date + $2::int)::text AS date,
      ((($1::timestamptz AT TIME ZONE timezone)::date + $2::int + 1)::timestamp AT TIME ZONE timezone) AS expiry
      FROM organizations WHERE id=$3`, [at, offset, ORG_ID])).rows[0];
  const attempt = async (fn: () => Promise<unknown>) => {
    await c.query("SAVEPOINT deadline_attempt");
    try { await fn(); return null; } catch (e) { return e as Error & { code?: string; reason?: string }; }
    finally { await c.query("ROLLBACK TO SAVEPOINT deadline_attempt"); }
  };
  const draft = async (at: string, offset: number) => {
    const l = await lease(), caseId = randomUUID(), versionId = randomUUID();
    const signBy = (await dates(at, offset)).expiry.toISOString();
    const repo = new EsignRepo({ check: async () => true }, run);
    await repo.createCase3(session, { caseId, versionId, leaseId: l.id, newCase: true, previousVersionId: null,
      body: "30d", pdfBytes: pdf, signingPair: "company_tenant", signBy, pending: [], signers: [
        { id: admin.id, role: "company", email: admin.email, identityMethods: ["email"], documentCheckRequired: false, represents: { orgId: ORG_ID, name: "30d" } },
        { id: tenant.id, role: "tenant", email: tenant.email, identityMethods: ["email"], documentCheckRequired: false, contactId: l.contact },
      ] });
    return { caseId, versionId, signBy, repo };
  };
  return { c, session, run, attempt, draft };
}

// MGT-158-AC22/AC24: use the DB clock and organization calendar, bypassing app validation.
// Each case is independently red on base because the UPDATE succeeds there.
for (const timezone of ["Asia/Taipei", "America/Los_Angeles"]) {
  test(`MGT-158-AC22/AC24: direct SQL refuses sending beyond D0+30 in ${timezone}`, async () => fixture(async f => {
    await f.c.query("UPDATE organizations SET timezone=$2 WHERE id=$1", [ORG_ID, timezone]);
    const at = (await f.c.query<{ at: Date }>("SELECT clock_timestamp() AS at")).rows[0].at.toISOString();
    // First prove the legal boundary can reach sent through exactly the same SQL path.
    for (const offset of [30, 31]) {
      const d = await f.draft(at, offset);
      const error = await f.attempt(() => f.run(f.session.userId, c => c.query(`UPDATE esign_versions SET status='sent',
        state=jsonb_set(state,'{status}','"sent"') || jsonb_build_object('sentNotice',jsonb_build_object('sentAt',$2::text))
        WHERE id=$1 RETURNING status`, [d.versionId, at]).then(result => {
        assert.equal(result.rowCount, 1);
        assert.equal(result.rows[0].status, "sent");
      })));
      if (offset === 30) assert.equal(error, null);
      else {
        // Only successful acceptance emits the proof marker; unrelated DB errors are not proof.
        assert.notEqual(error, null, "B001S3A30-RED: DB accepted a 3.0 draft reaching sent with sign_by beyond end of D0+30");
        assert.equal(error?.code, "23514");
        assert.equal(error?.message, "Signing deadline over 30 days");
      }
    }
  }));
}
