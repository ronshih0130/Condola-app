// B-001 slice B001-S3a red-on-base proofs (design note r1 §8, r2 §2 and §9). Every proof below fails on the base
// (origin/main 0b35dc3a + S3-bell) and passes on head. Only modules that exist on the base are imported.
// Marker: S3A-RED (each failing base assertion message starts with it).
import { disposableDbUrl } from "../test-disposable-db";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { Client } from "pg";
import { buildStoredConsent } from "../consent";
import { withClient } from "../db";
import { ORG_ID, ORG2_ID, USERS } from "../ids";
import { insertTestAuthSession } from "../test-auth-session";
import type { Session } from "../types";
import { EsignFlow } from "./flow";
import { EsignRepo, type TransactionRunner } from "./repo";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
process.env.ESIGN_ENABLED = "true";

/** One rolled-back transaction per test; svc-shaped runner (claim = actor, then SET LOCAL ROLE service_role). */
async function rolledBack(fn: (c: Client, run: TransactionRunner) => Promise<void>) {
  await withClient(async (c) => {
    await c.query("BEGIN");
    try {
      const run: TransactionRunner = async (actor, work) => {
        await c.query(`SELECT set_config('request.jwt.claim.sub',$1,true), set_config('request.jwt.claim.role','service_role',true)`, [actor]);
        await c.query("SET LOCAL ROLE service_role");
        try { return await work(c); } finally { await c.query("RESET ROLE").catch(() => undefined); }
      };
      await fn(c, run);
    } finally { await c.query("ROLLBACK"); }
  });
}
async function lease(c: Client, org: string) {
  const property = randomUUID(), unit = randomUUID(), id = randomUUID();
  await c.query(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES ($1,$2,'S3a red','TW','TWD','Asia/Taipei')`, [property, org]);
  await c.query(`INSERT INTO units(id,org_id,property_id,label) VALUES ($1,$2,$3,'S3a red')`, [unit, org, property]);
  await c.query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,start_date,end_date,currency,rent_amount_minor) VALUES ($1,$2,$3,$4,$4,'2032-01-01','2033-01-31','TWD',0)`, [id, org, property, unit]);
  return id;
}
const actor = (userId: string, sessionId: string, org: string, role: "admin" | "manager") =>
  ({ userId, sessionId, orgId: org, liveOrgId: org, environment: "live", kind: "staff", role }) as const;
const signers = [
  { id: USERS.owner, role: "owner" as const, email: "owner@example.com" },
  { id: USERS.tenant, role: "tenant" as const, email: "tenant@example.com" },
];
const pdf = new TextEncoder().encode("%PDF synthetic S3a red");

test("S3A-RED-ONEOPEN: a second open signing for one lease is refused in the DB (base accepts it)", async () => {
  await rolledBack(async (c, run) => {
    const org = ORG2_ID; // not a 3.0 org: legacy-shaped drafts on both sides
    const session = await insertTestAuthSession(c, USERS.coastAdmin);
    await c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"esign":true}'::jsonb WHERE id=$1`, [org]);
    const id = await lease(c, org);
    const repo = new EsignRepo({ check: async () => true }, run);
    const admin = actor(USERS.coastAdmin, session, org, "admin");
    await repo.createCase(admin, { caseId: randomUUID(), leaseId: id, versionId: randomUUID(), body: "First", pdfBytes: pdf, signers });
    let error: unknown = null;
    try {
      await c.query("SAVEPOINT second");
      await repo.createCase(admin, { caseId: randomUUID(), leaseId: id, versionId: randomUUID(), body: "Second", pdfBytes: pdf, signers });
    } catch (e) { error = e; await c.query("ROLLBACK TO SAVEPOINT second"); }
    assert.ok(error, "S3A-RED-ONEOPEN: the second open signing for the lease was accepted");
    assert.match(String((error as Error).message), /Online signing already open/);
  });
});

test("S3A-RED-V2-ON-V3: the v2 create command is refused on a 3.0 org (base creates the signing)", async () => {
  await rolledBack(async (c, run) => {
    const session = await insertTestAuthSession(c, USERS.admin);
    await c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"esign":true,"brand_v2":true,"brand_v3":true}'::jsonb WHERE id=$1`, [ORG_ID]);
    const id = await lease(c, ORG_ID);
    const owner = randomUUID(), tenant = randomUUID();
    const ownerUser = randomUUID(), tenantUser = randomUUID();
    for (const u of [ownerUser, tenantUser]) {
      await c.query(`INSERT INTO auth.users (id, email, raw_user_meta_data, email_confirmed_at, role, aud) VALUES ($1, $2, '{}'::jsonb, now(), 'authenticated', 'authenticated')`, [u, `s3a.${u}@example.com`]);
    }
    // Linked contacts so the v2 candidates() list offers them (same as the v2 send form).
    const property = (await c.query<{ id: string }>("SELECT property_id::text AS id FROM leases WHERE id=$1", [id])).rows[0].id;
    for (const [contact, user, kind] of [[owner, ownerUser, "owner"], [tenant, tenantUser, "tenant"]] as const) {
      await c.query(`INSERT INTO contacts(id,org_id,display_name,email,user_id,is_owner,is_tenant) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [contact, ORG_ID, "S3a " + kind, kind + "@example.com", user, kind === "owner", kind === "tenant"]);
    }
    await c.query(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES ($1,$2,$3,'primary')`, [ORG_ID, id, tenant]);
    await c.query(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES ($1,$2,$3,'2026-01-01')`, [ORG_ID, property, owner]);
    const mails: string[] = [];
    const flow = new EsignFlow({ enabled: () => true, run, mail: async (m) => { mails.push(m.to); return { ok: true } as never; } });
    const admin: Session = { ...actor(USERS.admin, session, ORG_ID, "admin"), email: "admin@example.com", name: "Admin",
      locale: "zh-TW", calendar: "gregorian", leaseId: null, consent: buildStoredConsent("reconsent") };
    const { PDFDocument } = await import("pdf-lib");
    const doc = await PDFDocument.create(); doc.addPage();
    let error: unknown = null;
    try {
      await flow.execute(admin, { type: "create", leaseId: id, pdf: new Uint8Array(await doc.save()), ownerId: ownerUser, tenantId: tenantUser,
        ownerDocument: false, tenantDocument: false, order: "parallel", deadline: new Date(Date.now() + 86_400_000).toISOString() });
    } catch (e) { error = e; }
    assert.ok(error, "S3A-RED-V2-ON-V3: the v2 create command created a signing on a 3.0 org");
    assert.equal((error as { reason?: string }).reason, "Use the 3.0 signing path");
    assert.equal(mails.length, 0);
  });
});

test("S3A-RED-COMPANY-RLS: a demoted company signer reads no e-sign rows (base: the self-signer branch admits them)", async () => {
  await rolledBack(async (c, run) => {
    const session = await insertTestAuthSession(c, USERS.admin);
    await c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"esign":true}'::jsonb WHERE id=$1`, [ORG2_ID]);
    // A manager M of ORG2 is the company signer on a version; the company role is emulated the way the S3-bell suite does
    // on the base (CHECK widened inside this rolled-back transaction); on head the CHECK already admits it.
    const m = randomUUID();
    await c.query(`INSERT INTO auth.users (id, email, raw_user_meta_data, email_confirmed_at, role, aud) VALUES ($1, $2, '{}'::jsonb, now(), 'authenticated', 'authenticated')`, [m, `s3a.${m}@example.com`]);
    await c.query(`INSERT INTO org_members (org_id, user_id, role, status) VALUES ($1, $2, 'manager', 'active')`, [ORG2_ID, m]);
    const adminSession = await insertTestAuthSession(c, USERS.coastAdmin);
    const id = await lease(c, ORG2_ID);
    const repo = new EsignRepo({ check: async () => true }, run);
    const caseId = randomUUID(), versionId = randomUUID();
    await repo.createCase(actor(USERS.coastAdmin, adminSession, ORG2_ID, "admin"), { caseId, leaseId: id, versionId, body: "RLS", pdfBytes: pdf, signers });
    await c.query(`ALTER TABLE esign_signers DROP CONSTRAINT esign_signers_party_role_check`);
    await c.query(`ALTER TABLE esign_signers ADD CONSTRAINT esign_signers_party_role_check CHECK (party_role IN ('owner','tenant','company')) NOT VALID`);
    await c.query(`SET LOCAL ROLE service_role`);
    await c.query(`INSERT INTO esign_signers(version_id,id,party_role,email,state) VALUES ($1,$2,'company',$3,jsonb_build_object('id',$4::text,'role','company','status','pending_consent','documentCheckRequired',false))`,
      [versionId, m, `s3a.${m}@example.com`, m]);
    await c.query(`RESET ROLE`);
    await c.query(`UPDATE org_members SET role='accountant' WHERE org_id=$1 AND user_id=$2`, [ORG2_ID, m]); // demoted
    await c.query(`SELECT set_config('request.jwt.claim.sub',$1,true), set_config('request.jwt.claim.role','authenticated',true), set_config('app.active_org_id',$2,true), set_config('app.env','live',true)`, [m, ORG2_ID]);
    await c.query(`SET LOCAL ROLE authenticated`);
    const versions = (await c.query(`SELECT id, pdf_bytes FROM esign_versions WHERE id=$1`, [versionId])).rowCount;
    const cases = (await c.query(`SELECT id FROM esign_cases WHERE id=$1`, [caseId])).rowCount;
    await c.query(`RESET ROLE`);
    void session;
    assert.equal(versions, 0, "S3A-RED-COMPANY-RLS: a demoted company signer still reads the version and its PDF");
    assert.equal(cases, 0, "S3A-RED-COMPANY-RLS: a demoted company signer still reads the case");
  });
});
