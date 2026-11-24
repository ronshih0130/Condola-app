// MGT-158-AC22/AC24. Disposable DB only; all fixtures roll back; no mail adapter.
// Imports exist on origin/main so the direct-DB proof runs there (B001S3A30-RED).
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
import { EsignFlowV3 } from "./v3";
import { sendSigning3 } from "./send3";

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
    await c.query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$4,$4,'2026-01-01','2027-01-31','TWD',0)`, [id, ORG_ID, property, unit]);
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
  const flow = (at?: string) => new EsignFlowV3({ run, enabled: () => true, ...(at ? { now: () => new Date(at) } : {}) });
  const input = (leaseId: string, signBy?: string) => ({ leaseId, pair: "company_tenant" as const, pdf, signBy, foreign: [] });
  const draft = async (at: string, offset: number, v3 = true) => {
    const l = await lease(), caseId = randomUUID(), versionId = randomUUID();
    const signBy = (await dates(at, offset)).expiry.toISOString();
    const repo = new EsignRepo({ check: async () => true }, run);
    if (v3) await repo.createCase3(session, { caseId, versionId, leaseId: l.id, newCase: true, previousVersionId: null,
      body: "30d", pdfBytes: pdf, signingPair: "company_tenant", signBy, pending: [], signers: [
        { id: admin.id, role: "company", email: admin.email, identityMethods: ["email"], documentCheckRequired: false, represents: { orgId: ORG_ID, name: "30d" } },
        { id: tenant.id, role: "tenant", email: tenant.email, identityMethods: ["email"], documentCheckRequired: false, contactId: l.contact },
      ] });
    else await repo.createCase(session, { caseId, versionId, leaseId: l.id, body: "30d", pdfBytes: pdf, order: "parallel", signers: [
      { id: admin.id, role: "owner", email: admin.email }, { id: tenant.id, role: "tenant", email: tenant.email },
    ] });
    return { caseId, versionId, signBy, repo };
  };
  return { c, session, run, lease, dates, attempt, flow, input, draft };
}

test("MGT-158-AC22: default, D0 and D0+30 map to exclusive local midnight", async () => fixture(async f => {
  const clock = new Date().toISOString(), d = await f.dates(clock);
  for (const date of [undefined, d.date, d.day]) {
    const l = await f.lease(), sent = await f.flow(clock).send(f.session, f.input(l.id, date));
    const row = (await f.c.query<{ sign_by: Date; state: { signBy: string; sentNotice: { sentAt: string } } }>("SELECT sign_by,state FROM esign_versions WHERE id=$1", [sent.versionId])).rows[0];
    const expected = (await f.dates(clock, date === d.day ? 0 : 30)).expiry;
    assert.equal(row.sign_by.toISOString(), expected.toISOString());
    assert.equal(row.state.signBy, expected.toISOString());
    assert.equal(row.state.sentNotice.sentAt, clock);
  }
}));

test("MGT-158-AC22: Taipei mapping uses the local date when the UTC date differs", async () => fixture(async f => {
  // Dynamic import keeps the independent DB red-on-base proof runnable without this new helper on base.
  const { signingDeadline3 } = await import("./deadline3");
  const clock = "2026-11-24T23:30:00.000Z";
  assert.equal(await signingDeadline3(f.c, ORG_ID, undefined, clock), "2026-12-25T16:00:00.000Z");
  assert.equal(await signingDeadline3(f.c, ORG_ID, "2026-11-25", clock), "2026-11-25T16:00:00.000Z");
  await assert.rejects(signingDeadline3(f.c, ORG_ID, "2026-11-24", clock), { reason: "Signing deadline must be in the future" });
}));

test("MGT-158-AC22/24: both app phases refuse D0+31, before D0 and invalid inputs before invitations", async () => fixture(async f => {
  const at = new Date().toISOString(), l = await f.lease(); let invites = 0;
  const invite = (async () => { invites++; throw new Error("unexpected invitation"); }) as never;
  for (const [date, reason] of [[(await f.dates(at, 31)).date, "Signing deadline over 30 days"],
    [(await f.dates(at, -1)).date, "Signing deadline must be in the future"], ["2026-02-30", "Signing deadline must be in the future"],
    [at, "Signing deadline must be in the future"]]) {
    for (const send of [() => f.flow(at).send(f.session, f.input(l.id, date)),
      () => sendSigning3(f.session, f.input(l.id, date), "http://127.0.0.1", { run: f.run as never, enabled: () => true, invite })]) {
      const error = await f.attempt(send); assert.equal(error?.reason, reason);
    }
  }
  assert.equal(invites, 0);
}));

test("MGT-158-AC22/24: direct DB update caps D0+30; legacy remains unaffected", async () => fixture(async f => {
  const at = new Date().toISOString();
  for (const [offset, v3] of [[30, true], [31, true], [90, false]] as const) {
    const d = await f.draft(at, offset, v3);
    // Direct SQL bypasses both app validation phases and the domain reducer. Draft creation time is irrelevant.
    const error = await f.attempt(() => f.run(f.session.userId, c => c.query(`UPDATE esign_versions SET status='sent',
      state=jsonb_set(state,'{status}','"sent"') || jsonb_build_object('sentNotice',jsonb_build_object('sentAt',$2::text)) WHERE id=$1`, [d.versionId, at])));
    if (v3 && offset === 31) {
      assert.equal(error?.code, "23514", "B001S3A30-RED: direct DB accepted D0+31");
      assert.equal(error?.message, "Signing deadline over 30 days");
    } else assert.equal(error, null);
  }
}));

test("MGT-158-AC24: insert sent over cap gets the deadline refusal before the existing draft-only guard", async () => fixture(async f => {
  const at = new Date().toISOString(), d = await f.draft(at, 31);
  const error = await f.attempt(() => f.run(f.session.userId, c => c.query(`INSERT INTO esign_versions
    (id,case_id,status,body,pdf_bytes,content_digest,state,retention_until,signing_pair,sign_by)
    SELECT $2,case_id,'sent',body,pdf_bytes,content_digest,
      jsonb_set(state,'{status}','"sent"') || jsonb_build_object('sentNotice',jsonb_build_object('sentAt',$3::text)),
      retention_until,signing_pair,sign_by FROM esign_versions WHERE id=$1`, [d.versionId, randomUUID(), at])));
  assert.equal(error?.code, "23514"); assert.equal(error?.message, "Signing deadline over 30 days");
}));

test("MGT-158-AC22: Los Angeles spring/fall DST uses next local midnight, not elapsed 24-hour days", async () => fixture(async f => {
  await f.c.query("UPDATE organizations SET timezone='America/Los_Angeles' WHERE id=$1", [ORG_ID]);
  const { signingDeadline3 } = await import("./deadline3");
  const year = new Date().getUTCFullYear() + 1;
  // US transitions: second Sunday in March and first Sunday in November.
  for (const [month, nth, expectedHour] of [[2, 2, "07"], [10, 1, "08"]] as const) {
    const first = new Date(Date.UTC(year, month, 1)), sunday = 1 + (7 - first.getUTCDay()) % 7 + (nth - 1) * 7;
    const day = new Date(Date.UTC(year, month, sunday)).toISOString().slice(0, 10);
    const at = day + "T09:30:00.000Z";
    const expiry = await signingDeadline3(f.c, ORG_ID, day, at);
    const tomorrow = new Date(Date.UTC(year, month, sunday + 1)).toISOString().slice(0, 10);
    assert.equal(expiry, tomorrow + "T" + expectedHour + ":00:00.000Z");
  }
}));

test("MGT-158-AC24: DB transition without a send notice falls back to its clock", async () => fixture(async f => {
  const d = await f.draft(new Date().toISOString(), 31);
  const error = await f.attempt(() => f.run(f.session.userId, c => c.query(
    `UPDATE esign_versions SET status='sent',state=jsonb_set(state,'{status}','"sent"') WHERE id=$1`, [d.versionId])));
  assert.equal(error?.code, "23514"); assert.equal(error?.message, "Signing deadline over 30 days");
}));

test("MGT-158-AC24: a forged future send notice cannot enlarge the DB cap", async () => fixture(async f => {
  const d = await f.draft(new Date().toISOString(), 31);
  const forged = new Date(Date.now() + 90 * 86400000).toISOString();
  const error = await f.attempt(() => f.run(f.session.userId, c => c.query(`UPDATE esign_versions SET status='sent',
    state=jsonb_set(state,'{status}','"sent"') || jsonb_build_object('sentNotice',jsonb_build_object('sentAt',$2::text)) WHERE id=$1`, [d.versionId, forged])));
  assert.equal(error?.code, "23514"); assert.equal(error?.message, "Signing deadline over 30 days");
}));
