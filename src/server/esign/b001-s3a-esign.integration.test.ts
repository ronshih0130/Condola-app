// B-001 slice B001-S3a: the 3.0 e-sign back end (design: condola-hub 20-build/receipts/b001-s3a/design-note-r1.md + r2).
// Stories MGT-158-AC1…AC19, TEN-60-AC1…AC8, OWN-37-AC1…AC4. Disposable DB only. Every test but the last runs in one
// rolled-back transaction; the last one (real issuePortalInvite, which opens its own transactions) commits synthetic rows.
import { disposableDbUrl } from "../test-disposable-db";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import type { Client } from "pg";
import { PDFDocument } from "pdf-lib";
import { buildStoredConsent } from "../consent";
import { query, withClient } from "../db";
import { ORG_ID, USERS } from "../ids";
import { updateLease } from "../domain";
import * as mail from "../mail";
import { updateOwner } from "../portfolio";
import type { MailMessage } from "../mail";
import { insertTestAuthSession } from "../test-auth-session";
import type { Session } from "../types";
import { EsignUnavailable } from "./access";
import { EsignFlow } from "./flow";
import { EsignRepo, type TransactionRunner } from "./repo";
import { sendSigning3 } from "./send3";
import { issuePortalInvite } from "../portal-invite";
import { EsignFlowV3 } from "./v3";
import { testMailCatalog } from "./mail-v3-fixture";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
process.env.ESIGN_ENABLED = "true";
process.env.ESIGN_V3_MAIL_ENABLED = "true";
const SECRET = "b001-s3a-synthetic-email-secret-0123456789abcdef";
let realMailCalls = 0;
// The real mail binding is replaced by a counting spy: any 3.0 path reaching sendMail would increment it.
mail.useEmailBinding({ send: async () => { realMailCalls++; return { ok: true } as never; } } as never);
const originalFetch = globalThis.fetch;
globalThis.fetch = (async () => { throw new Error("External HTTP forbidden in B001-S3a tests"); }) as typeof fetch;
test.after(() => { globalThis.fetch = originalFetch; mail.useEmailBinding(null); });
const FONT = readFile(new URL("../../../public/fonts/DroidSansFallback-subset.ttf", import.meta.url)).then((b) => new Uint8Array(b));

type Kind = Session["kind"];
type Fx = Awaited<ReturnType<typeof fixture>>;
async function fixture(c: Client, options: { bell?: boolean } = {}) {
  await c.query(`UPDATE organizations SET feature_flags=feature_flags || jsonb_build_object('esign',true,'brand_v2',true,'brand_v3',true,'esign_bell',$2::boolean,'notification_center_v2',$2::boolean) WHERE id=$1`,
    [ORG_ID, options.bell === true]);
  // Default to non-blocking unless a test requires ID before signing.
  await c.query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='id_sign_gate_v2'`, [ORG_ID]);
  await c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"id_sign_gate_v2":true}'::jsonb, settings=coalesce(settings,'{}'::jsonb) || '{"collect_id":false,"require_id_before_sign":false}'::jsonb WHERE id=$1`, [ORG_ID]);
  const mails: MailMessage[] = [];
  let clock: Date | null = null;
  const run: TransactionRunner = async (actor, work) => {
    await c.query(`SELECT set_config('request.jwt.claim.sub',$1,true), set_config('request.jwt.claim.role','service_role',true), set_config('app.active_org_id',$2,true), set_config('app.env','live',true)`, [actor, ORG_ID]);
    await c.query("SET LOCAL ROLE service_role");
    try { return await work(c); } finally { await c.query("RESET ROLE").catch(() => undefined); }
  };
  const deps = { catalog: { code: testMailCatalog.code, signing: null }, enabled: () => true, run, secret: SECRET, font: () => FONT, now: () => clock ?? new Date(),
    mail: async (m: MailMessage) => { mails.push(m); return { ok: true } as never; } };
  const v3 = new EsignFlowV3(deps);
  const v3NoMail = new EsignFlowV3({ ...deps, mail: undefined, catalog: { code: null, signing: null } });
  const legacy = new EsignFlow({ enabled: () => true, run, secret: SECRET, font: () => FONT });
  const legacyNoMail = new EsignFlow({ enabled: () => true, run, secret: SECRET });
  const user = async (name: string, email: string | null = `s3a.${randomUUID()}@example.com`) => {
    const id = randomUUID();
    // Someone who has signed in before. A login that was only created with a lease has no last_sign_in_at.
    await c.query(`INSERT INTO auth.users (id, email, raw_user_meta_data, email_confirmed_at, last_sign_in_at, role, aud) VALUES ($1, $2, '{}'::jsonb, now(), now(), 'authenticated', 'authenticated')`, [id, email]);
    await c.query(`INSERT INTO profiles (id, display_name) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name`, [id, name]);
    return id;
  };
  const session = async (userId: string, kind: Kind, role: Session["role"] = null): Promise<Session> => ({
    userId, sessionId: await insertTestAuthSession(c, userId), orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live",
    kind, role, email: "s3a@example.com", name: "S3a", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent: buildStoredConsent("reconsent"),
  });
  const member = async (role: "admin" | "manager" | "accountant" | "maintenance") => {
    const id = await user({ admin: "王管理", manager: "陳經理", accountant: "林會計", maintenance: "黃維修" }[role]);
    await c.query(`INSERT INTO org_members (org_id, user_id, role, status) VALUES ($1, $2, $3, 'active')`, [ORG_ID, id, role]);
    return { id, session: await session(id, "staff", role) };
  };
  const lease = async () => {
    const property = randomUUID(), unit = randomUUID(), id = randomUUID();
    await c.query(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES ($1,$2,'S3a 物件','TW','TWD','Asia/Taipei')`, [property, ORG_ID]);
    await c.query(`INSERT INTO units(id,org_id,property_id,label) VALUES ($1,$2,$3,'S3a')`, [unit, ORG_ID, property]);
    await c.query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,start_date,end_date,currency,rent_amount_minor,deposit_amount_minor) VALUES ($1,$2,$3,$4,$4,'2032-01-01','2033-01-31','TWD',0,0)`, [id, ORG_ID, property, unit]);
    return { id, property };
  };
  const contact = async (kind: "tenant" | "owner", joined: boolean, email: string | null = `c.${randomUUID()}@example.com`) => {
    const userId = joined ? await user(kind === "tenant" ? "張租客" : "李屋主", email) : null;
    const id = (await c.query<{ id: string }>(`INSERT INTO contacts(org_id,display_name,email,user_id,is_owner,is_tenant) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id::text`,
      [ORG_ID, `S3a ${kind}`, email, userId, kind === "owner", kind === "tenant"])).rows[0].id;
    return { id, userId, session: userId ? await session(userId, kind) : null };
  };
  const tenant = async (leaseId: string, joined = true, role: "primary" | "co_tenant" | "occupant" | "guarantor" = "primary") => {
    const t = await contact("tenant", joined);
    await c.query(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES ($1,$2,$3,$4::lease_party_role)`, [ORG_ID, leaseId, t.id, role]);
    return t;
  };
  const owner = async (property: string, joined = true, from = "2026-01-01", to: string | null = null) => {
    const o = await contact("owner", joined);
    await c.query(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from,effective_to) VALUES ($1,$2,$3,$4,$5)`, [ORG_ID, property, o.id, from, to]);
    return o;
  };
  const invitation = async (contactId: string, kind: "tenant" | "owner", leaseId: string | null) =>
    (await c.query<{ id: string }>(`INSERT INTO invitations (org_id, kind, contact_id, lease_id, email, code_hash, status, expires_at, invited_by)
      VALUES ($1, $2::invitation_kind, $3, $4, 'inv@example.com', $5, 'pending', now() + interval '14 days', $6) RETURNING id::text`,
      [ORG_ID, kind, contactId, kind === "tenant" ? leaseId : null, randomUUID().replace(/-/g, "").padEnd(64, "0"), USERS.admin])).rows[0].id;
  const pdf = async (pages = 1) => { const d = await PDFDocument.create(); for (let i = 0; i < pages; i++) d.addPage(); return new Uint8Array(await d.save()); };
  const savepoint = async <T>(work: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: Error & { code?: string; reason?: string } }> => {
    const name = "s3a_" + randomUUID().replace(/-/g, "");
    await c.query(`SAVEPOINT ${name}`);
    try { const value = await work(); await c.query(`RELEASE SAVEPOINT ${name}`); return { ok: true, value }; }
    catch (error) { await c.query(`ROLLBACK TO SAVEPOINT ${name}`); return { ok: false, error: error as Error & { code?: string; reason?: string } }; }
  };
  const signBy = (ms = 7 * 86_400_000) => new Date(Date.now() + ms).toISOString();
  const send = (s: Session, input: Partial<Parameters<EsignFlowV3["send"]>[1]> & { leaseId: string }, flow = v3) =>
    pdf().then((bytes) => flow.send(s, { pair: "company_tenant", pdf: bytes, foreign: [], ...input } as never));
  /** Steps 1–4 (TEN-60-AC2) for one signer through the 3.0 commands; Email code via the injected mail. */
  const signAll = async (s: Session, caseId: string, versionId: string) => {
    await v3.step(s, { type: "consent", caseId, versionId });
    await v3.step(s, { type: "email", caseId, versionId });
    const code = /TEST ([0-9]{6})/.exec(mails.at(-1)!.text!)![1];
    await v3.step(s, { type: "confirm", caseId, versionId, response: code });
    const pages = (await PDFDocument.load((await c.query<{ pdf_bytes: Buffer }>("SELECT pdf_bytes FROM esign_versions WHERE id=$1", [versionId])).rows[0].pdf_bytes)).getPageCount();
    for (let page = 1; page <= pages; page++) await legacy.pdf(s, caseId, versionId, false, page);
    await v3.step(s, { type: "review", caseId, versionId });
    const digest = (await c.query<{ d: string }>("SELECT content_digest AS d FROM esign_versions WHERE id=$1", [versionId])).rows[0].d;
    await v3.step(s, { type: "sign", caseId, versionId, digest, ip: "127.0.0.1", userAgent: "s3a-test",
      strokes: [[{ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 20, y: 5 }]] });
  };
  const version = async (id: string) => (await c.query<{ status: string; state: Record<string, unknown> & { pendingSigners?: unknown[]; halted?: string }; signing_pair: string; sign_by: Date | null; previous_version_id: string | null; final_pdf_bytes: Buffer | null }>(
    "SELECT status, state, signing_pair, sign_by, previous_version_id::text, final_pdf_bytes FROM esign_versions WHERE id=$1", [id])).rows[0];
  return { c, run, v3, v3NoMail, legacy, legacyNoMail, mails, user, session, member, lease, tenant, owner, invitation, pdf, savepoint, signBy, send, signAll, version,
    setClock: (d: Date | null) => { clock = d; } };
}
async function rolledBack(fn: (f: Fx) => Promise<void>, options: { bell?: boolean } = {}) {
  await withClient(async (c) => {
    await c.query("BEGIN");
    try { await fn(await fixture(c, options)); } finally { await c.query("ROLLBACK"); }
  });
}
const denied = (r: { ok: boolean; error?: Error & { reason?: string; code?: string } }, pattern: RegExp, label: string) => {
  assert.equal(r.ok, false, label + ": expected a refusal");
  const e = (r as { error: Error & { reason?: string } }).error;
  assert.match(e.reason ?? e.message, pattern, label);
};

test("MGT-158-AC1/AC6/AC15: company_tenant, the sender signs 代表{公司}; the lease activates; stamp label; 0 real mail", async () => {
  await rolledBack(async (f) => {
    const admin = await f.member("admin");
    const l = await f.lease();
    const t = await f.tenant(l.id);
    const sent = await f.send(admin.session, { leaseId: l.id, pair: "company_tenant" });
    const v = await f.version(sent.versionId);
    assert.equal(v.status, "sent");
    assert.equal(v.signing_pair, "company_tenant");
    assert.equal(v.state.v3, true);
    assert.ok(v.sign_by && v.sign_by.getTime() > Date.now());
    const roles = (await f.c.query<{ party_role: string; id: string }>("SELECT party_role, id::text FROM esign_signers WHERE version_id=$1 ORDER BY party_role", [sent.versionId])).rows;
    assert.deepEqual(roles.map((r) => r.party_role), ["company", "tenant"]);
    assert.equal(roles.find((r) => r.party_role === "company")!.id, admin.id, "MGT-158-AC6: defaults to the sender");
    await f.signAll(t.session!, sent.caseId, sent.versionId);
    await f.signAll(admin.session, sent.caseId, sent.versionId);
    const done = await f.version(sent.versionId);
    assert.equal(done.status, "fully_signed");
    const lease = (await f.c.query<{ status: string }>("SELECT status::text FROM leases WHERE id=$1", [l.id])).rows[0];
    assert.equal(lease.status, "active");
    const text = new TextDecoder("latin1").decode(done.final_pdf_bytes!);
    assert.ok(done.final_pdf_bytes!.length > 0 && text.startsWith("%PDF"));
    const company = (await f.c.query<{ state: { represents: { name: string } } }>("SELECT state FROM esign_signers WHERE version_id=$1 AND party_role='company'", [sent.versionId])).rows[0];
    assert.ok(company.state.represents.name.length > 0, "MGT-158-AC15: 代表{公司} snapshot");
    const methods = (await f.c.query<{ identity_method: string | null }>("SELECT identity_method FROM esign_signers WHERE version_id=$1", [sent.versionId])).rows;
    assert.deepEqual(methods.map((m) => m.identity_method), ["email", "email"], "MGT-158-AC16: the method is recorded");
    const opened = (await f.c.query("SELECT 1 FROM esign_audit_events WHERE version_id=$1 AND event_type='content_open'", [sent.versionId])).rowCount;
    assert.equal(opened, 2, "MGT-158-AC16: 開啟時間 once per signer");
    assert.equal(realMailCalls, 0);
  });
});

test("MGT-158-AC28: in-app signing still refuses completion without required tenant ID photos", async () => {
  await rolledBack(async f => {
    const require = (on: boolean) => f.c.query(`UPDATE organizations SET settings=settings
      || jsonb_build_object('collect_id',$2::boolean,'require_id_before_sign',$2::boolean) WHERE id=$1`, [ORG_ID, on]);
    const admin = await f.member("admin"), lease = await f.lease(), tenant = await f.tenant(lease.id);
    const { caseId, versionId } = await f.send(admin.session, { leaseId: lease.id, pair: "company_tenant" });
    // Spec-Change: TEN-62-AC2 — the tenant is stopped before signing. Completion still refuses when the rule is switched on after they signed.
    await require(true);
    const early = await f.savepoint(() => f.signAll(tenant.session!, caseId, versionId));
    assert.equal(early.ok, false);
    assert.equal(early.error.message, "errors.idDocRequired");
    await require(false);
    await f.signAll(tenant.session!, caseId, versionId);
    await require(true);
    const final = await f.savepoint(() => f.signAll(admin.session, caseId, versionId));
    assert.equal(final.ok, false);
    assert.equal(final.error.message, "errors.idDocRequired");
    assert.equal((await f.version(versionId)).status, "partially_signed");
    assert.equal((await f.c.query("SELECT 1 FROM leases WHERE id=$1 AND status='active'", [lease.id])).rowCount, 0);
    assert.equal((await f.c.query("SELECT 1 FROM invoices WHERE lease_id=$1 AND source='move_in'", [lease.id])).rowCount, 0);
  });
});

test("MGT-158-AC1/AC12/AC18: pair required; every primary and co_tenant signs, occupant and guarantor never; owners for owner_tenant", async () => {
  await rolledBack(async (f) => {
    const manager = await f.member("manager");
    const l = await f.lease();
    const primary = await f.tenant(l.id), co = await f.tenant(l.id, true, "co_tenant");
    await f.tenant(l.id, true, "occupant"); await f.tenant(l.id, true, "guarantor");
    const o1 = await f.owner(l.property), o2 = await f.owner(l.property);
    await f.owner(l.property, true, "2025-01-01", "2026-01-01"); // former owner
    await f.owner(l.property, true, new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10)); // starts later
    denied(await f.savepoint(() => f.send(manager.session, { leaseId: l.id, pair: undefined as never })), /Signing pair required/, "no pair");
    const sent = await f.send(manager.session, { leaseId: l.id, pair: "owner_tenant" });
    const ids = (await f.c.query<{ id: string; party_role: string }>("SELECT id::text, party_role FROM esign_signers WHERE version_id=$1", [sent.versionId])).rows;
    assert.deepEqual(new Set(ids.map((r) => r.id)), new Set([primary.userId, co.userId, o1.userId, o2.userId]));
    // The DB refuses a 3.0 send whose signer set misses a current co-tenant (composition at send, not only the server).
    const second = await f.lease();
    const p2 = await f.tenant(second.id); await f.tenant(second.id, true, "co_tenant");
    const repo = new EsignRepo({ check: async () => true }, f.run);
    const caseId = randomUUID(), versionId = randomUUID();
    // Code r1 SHOULD 5: the draft itself is valid (bound emails), so the refusal is the composition check at send.
    const emailOf = async (user: string) => (await f.c.query<{ e: string }>("SELECT lower(email::text) AS e FROM auth.users WHERE id=$1", [user])).rows[0].e;
    const signBy = f.signBy();
    const managerEmail = await emailOf(manager.id), tenantEmail = await emailOf(p2.userId!);
    const draft = await f.savepoint(() => repo.createCase3(manager.session, { caseId, newCase: true, leaseId: second.id, versionId, previousVersionId: null,
      body: "Composition", pdfBytes: Buffer.from("%PDF-1.7 composition"), signingPair: "company_tenant", signBy, pending: [],
      signers: [
        { id: manager.id, role: "company", email: managerEmail, documentCheckRequired: false, identityMethods: ["email"], represents: { orgId: ORG_ID, name: "S3a" } },
        { id: p2.userId!, role: "tenant", email: tenantEmail, documentCheckRequired: false, contactId: p2.id, identityMethods: ["email"] },
      ] }));
    assert.equal(draft.ok, true, "the draft (company + primary only) is a valid row set");
    const send = (state?: string) => f.savepoint(async () => {
      if (state) { await f.c.query("SET LOCAL ROLE service_role"); await f.c.query(state, [versionId]); await f.c.query("RESET ROLE"); }
      return repo.apply(manager.session, caseId, { type: "send", versionId, at: new Date().toISOString(), termsVersion: "esign-explicit-v1", presumedConsentDeadline: signBy });
    });
    denied(await send(), /Both parties must sign/, "the co-tenant is missing");
    // Code r1 BLOCKING 1: removing pendingSigners from the state cannot skip the composition check.
    denied(await send("UPDATE esign_versions SET state = state - 'pendingSigners' WHERE id=$1"), /Domain state mismatch/, "no pendingSigners key");
    denied(await send(`UPDATE esign_versions SET state = jsonb_set(state,'{pendingSigners}','null') WHERE id=$1`), /Domain state mismatch/, "pendingSigners null");
    denied(await send(`UPDATE esign_versions SET state = jsonb_set(state,'{v3}','"true"') WHERE id=$1`), /Domain state mismatch/, "v3 as a string");
    // Code r1 BLOCKING 3: a 3.0 signer row cannot be inserted with a completed identity step.
    const third = await f.lease(); const p3 = await f.tenant(third.id); const p4 = await f.tenant(third.id, true, "co_tenant");
    const managerMail = await emailOf(manager.id), p3Mail = await emailOf(p3.userId!), p4Mail = await emailOf(p4.userId!);
    const pre = await f.savepoint(async () => {
      const cid = randomUUID(), vid = randomUUID();
      await repo.createCase3(manager.session, { caseId: cid, newCase: true, leaseId: third.id, versionId: vid, previousVersionId: null,
        body: "Pre", pdfBytes: Buffer.from("%PDF-1.7 pre"), signingPair: "company_tenant", signBy: f.signBy(), pending: [],
        signers: [{ id: manager.id, role: "company", email: managerMail, documentCheckRequired: false, identityMethods: ["email"], represents: { orgId: ORG_ID, name: "S3a" } },
          { id: p3.userId!, role: "tenant", email: p3Mail, documentCheckRequired: false, contactId: p3.id, identityMethods: ["email"] }] });
      await f.c.query("SET LOCAL ROLE service_role");
      await f.c.query(`INSERT INTO esign_signers(version_id,id,party_role,email,state,email_step_state) VALUES ($1,$2,'tenant',$3,
        jsonb_build_object('id',$4::text,'role','tenant','status','pending_consent','documentCheckRequired',false,'contactId',$5::text,'identityMethods','["email"]'::jsonb),'completed')`,
        [vid, p4.userId, p4Mail, p4.userId, p4.id]);
    });
    await f.c.query("RESET ROLE");
    denied(pre, /Signer state mismatch/, "pre-completed identity step");
  });
});

test("company signer eligibility (MGT-158-AC6): another admin/manager ok; accountant, maintenance, paused, the tenant refused", async () => {
  await rolledBack(async (f) => {
    const admin = await f.member("admin");
    const other = await f.member("manager");
    const accountant = await f.member("accountant"), maintenance = await f.member("maintenance");
    const paused = await f.member("manager");
    for (const [label, signer] of [["accountant", accountant.id], ["maintenance", maintenance.id]] as const) {
      const l = await f.lease(); await f.tenant(l.id);
      denied(await f.savepoint(() => f.send(admin.session, { leaseId: l.id, companySignerId: signer })), /Signer not eligible/, label);
    }
    const l = await f.lease(); const t = await f.tenant(l.id);
    denied(await f.savepoint(() => f.send(admin.session, { leaseId: l.id, companySignerId: t.userId! })), /Signer not eligible|Duplicate signer/, "the tenant");
    // B-056 pause: trial ended, kept member = the sending admin, so the other manager is paused.
    const pausedTry = await f.savepoint(async () => {
      await f.c.query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='pricing_trial'`, [ORG_ID]);
      await f.c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"pricing_trial":true}'::jsonb WHERE id=$1`, [ORG_ID]);
      const kept = (await f.c.query<{ id: string }>("SELECT id::text FROM org_members WHERE org_id=$1 AND user_id=$2", [ORG_ID, admin.id])).rows[0].id;
      await f.c.query(`INSERT INTO app.b056_org_trials(org_id,trial_plan,trial_source,trial_started_at,trial_ends_at,kept_member_id) VALUES($1,'standard','settings',now()-interval '15 days',clock_timestamp()-interval '1 hour',$2)
        ON CONFLICT (org_id) DO UPDATE SET trial_ends_at=EXCLUDED.trial_ends_at, kept_member_id=EXCLUDED.kept_member_id, paid_plan=NULL`, [ORG_ID, kept]);
      assert.equal((await f.c.query<{ p: boolean }>("SELECT app.b056_member_paused($1,$2) p", [ORG_ID, paused.id])).rows[0].p, true, "fixture: paused");
      const pl = await f.lease(); await f.tenant(pl.id);
      return f.send(admin.session, { leaseId: pl.id, companySignerId: paused.id });
    });
    denied(pausedTry, /Signer not eligible/, "paused manager");
    const ok = await f.send(admin.session, { leaseId: l.id, companySignerId: other.id });
    const company = (await f.c.query<{ id: string }>("SELECT id::text FROM esign_signers WHERE version_id=$1 AND party_role='company'", [ok.versionId])).rows[0];
    assert.equal(company.id, other.id);
  });
});

test("legacy commands are closed for 3.0 (S3A-R01): v3 version, legacy version on a 3.0 org, 3.0 version after OFF; 0 mail", async () => {
  await rolledBack(async (f) => {
    const admin = await f.member("admin");
    const l = await f.lease(); const t = await f.tenant(l.id);
    const sent = await f.send(admin.session, { leaseId: l.id });
    const mailsAfterSend = f.mails.length;
    for (const step of ["consent", "email", "object", "review"] as const) {
      const r = await f.savepoint(() => f.legacyNoMail.execute(t.session!, { type: step, caseId: sent.caseId, versionId: sent.versionId }));
      assert.ok(!r.ok && r.error instanceof EsignUnavailable, `legacy ${step} on a 3.0 version`);
    }
    const legacyVoid = await f.savepoint(() => f.legacyNoMail.execute(admin.session, { type: "void", caseId: sent.caseId, versionId: sent.versionId, reason: "x" }));
    assert.ok(!legacyVoid.ok && legacyVoid.error instanceof EsignUnavailable);
    // Flipped OFF (brand_v3 off): both paths refuse every write (MGT-158-AC7 read only).
    await f.c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"brand_v3":false}'::jsonb WHERE id=$1`, [ORG_ID]);
    const off3 = await f.savepoint(() => f.v3.step(t.session!, { type: "consent", caseId: sent.caseId, versionId: sent.versionId }));
    assert.ok(!off3.ok && off3.error instanceof EsignUnavailable, "3.0 command after OFF");
    const offLegacy = await f.savepoint(() => f.legacyNoMail.execute(t.session!, { type: "email", caseId: sent.caseId, versionId: sent.versionId }));
    assert.ok(!offLegacy.ok && offLegacy.error instanceof EsignUnavailable, "legacy command on a 3.0 version after OFF");
    assert.equal(realMailCalls, 0);
    assert.equal(f.mails.length, mailsAfterSend, "no mail from a refused legacy command");
  });
});

test("unjoined tenant and owner (MGT-158-AC17/AC19): pending at send, lazy bind on the first command, completion", async () => {
  await rolledBack(async (f) => {
    const manager = await f.member("manager");
    const l = await f.lease();
    const t = await f.tenant(l.id);
    const co = await f.tenant(l.id, false, "co_tenant");
    const o = await f.owner(l.property, false);
    // No invitation yet: the send transaction refuses (phase 1 creates them in production).
    denied(await f.savepoint(() => f.send(manager.session, { leaseId: l.id, pair: "owner_tenant" })), /Invitation required/, "no invitation");
    await f.invitation(co.id, "tenant", l.id);
    await f.invitation(o.id, "owner", null);
    const sent = await f.send(manager.session, { leaseId: l.id, pair: "owner_tenant", foreign: [co.id] });
    const v = await f.version(sent.versionId);
    assert.equal((v.state.pendingSigners as unknown[]).length, 2);
    const view = await f.v3.view(manager.session, l.id);
    assert.equal(view.mode, "online");
    assert.equal((view as { signers: { status: string }[] }).signers.filter((s) => s.status === "pending_join").length, 2);
    // The co-tenant and the owner join (any accept path ends with contacts.user_id set).
    const coUser = await f.user("吳共同", `co.${randomUUID()}@example.com`), ownerUser = await f.user("周屋主", `ow.${randomUUID()}@example.com`);
    await f.c.query("UPDATE contacts SET user_id=$2 WHERE id=$1", [co.id, coUser]);
    await f.c.query("UPDATE contacts SET user_id=$2 WHERE id=$1", [o.id, ownerUser]);
    const coSession = await f.session(coUser, "tenant"), ownerSession = await f.session(ownerUser, "owner");
    assert.equal((await f.v3.tasks(coSession)).length, 1, "TEN-60-AC1: 待簽署的租約 before the bind");
    // A different joined user (another tenant of another lease) cannot bind it.
    const outsider = await f.tenant((await f.lease()).id);
    denied(await f.savepoint(() => f.v3.step(outsider.session!, { type: "consent", caseId: sent.caseId, versionId: sent.versionId })), /Signing context unavailable|Only the signer/, "outsider");
    await f.signAll(t.session!, sent.caseId, sent.versionId);
    await f.signAll(ownerSession, sent.caseId, sent.versionId);
    // 外籍人士 (MGT-158-AC9 / TEN-60-AC7): the co-tenant waits after step 2 until staff check the document.
    await f.v3.step(coSession, { type: "consent", caseId: sent.caseId, versionId: sent.versionId });
    const bound = await f.c.query<{ state: { documentCheckRequired: boolean; contactId: string } }>("SELECT state FROM esign_signers WHERE version_id=$1 AND id=$2", [sent.versionId, coUser]);
    assert.equal(bound.rows[0].state.documentCheckRequired, true, "the bind carries the pending entry's document flag");
    assert.equal(bound.rows[0].state.contactId, co.id);
    await f.v3.step(coSession, { type: "email", caseId: sent.caseId, versionId: sent.versionId });
    const code = /TEST ([0-9]{6})/.exec(f.mails.at(-1)!.text!)![1];
    await f.v3.step(coSession, { type: "confirm", caseId: sent.caseId, versionId: sent.versionId, response: code });
    await f.legacy.pdf(coSession, sent.caseId, sent.versionId, false, 1);
    denied(await f.savepoint(() => f.v3.step(coSession, { type: "review", caseId: sent.caseId, versionId: sent.versionId })), /Document check required/, "review before the check");
    await f.v3.step(manager.session, { type: "document", caseId: sent.caseId, versionId: sent.versionId, signerId: coUser, documentType: "passport" });
    await f.v3.step(coSession, { type: "review", caseId: sent.caseId, versionId: sent.versionId });
    const digest = (await f.c.query<{ d: string }>("SELECT content_digest AS d FROM esign_versions WHERE id=$1", [sent.versionId])).rows[0].d;
    await f.v3.step(coSession, { type: "sign", caseId: sent.caseId, versionId: sent.versionId, digest, ip: "127.0.0.1", userAgent: "s3a", strokes: [[{ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 20, y: 5 }]] });
    assert.equal((await f.version(sent.versionId)).status, "fully_signed");
    const final = await f.v3.ownerFinalPdf(ownerSession, l.id, sent.caseId, sent.versionId);
    assert.ok(final.bytes.length > 0, "OWN-37-AC2");
  });
});

test("bind forgeries (S3A-R03) and identity-method forgeries (S3A-R04) are refused in the DB", async () => {
  await rolledBack(async (f) => {
    const manager = await f.member("manager");
    const l = await f.lease();
    await f.tenant(l.id);
    const co = await f.tenant(l.id, false, "co_tenant");
    await f.invitation(co.id, "tenant", l.id);
    const sent = await f.send(manager.session, { leaseId: l.id, foreign: [co.id] });
    const coUser = await f.user("吳共同", `co.${randomUUID()}@example.com`);
    await f.c.query("UPDATE contacts SET user_id=$2 WHERE id=$1", [co.id, coUser]);
    await f.c.query("SET LOCAL ROLE service_role");
    const forged = (dcr: boolean, user = coUser) => f.savepoint(() => f.c.query(
      `INSERT INTO esign_signers(version_id,id,party_role,email,state) VALUES ($1,$2,'tenant',NULL,
        jsonb_build_object('id',$3::text,'role','tenant','status','pending_consent','documentCheckRequired',$4::boolean,'contactId',$5::text,'identityMethods','["email"]'::jsonb))`,
      [sent.versionId, user, user, dcr, co.id]));
    denied(await forged(false), /Signers can only be added to drafts|Signer not eligible/, "bind without the document flag");
    denied(await forged(true, manager.id), /Signers can only be added to drafts|Signer not eligible/, "bind for another user");
    // A bind half (signer row with the entry's attributes, version state untouched) fails the deferred check.
    const half = await f.savepoint(async () => {
      await f.c.query(`INSERT INTO esign_signers(version_id,id,party_role,email,state) VALUES ($1,$2,'tenant',$3,
        jsonb_build_object('id',$4::text,'role','tenant','status','pending_consent','documentCheckRequired',true,'contactId',$5::text,'identityMethods','["email"]'::jsonb))`,
        [sent.versionId, coUser, (await f.c.query<{ e: string }>("SELECT lower(email::text) AS e FROM contacts WHERE id=$1", [co.id])).rows[0].e, coUser, co.id]);
      await f.c.query("SET CONSTRAINTS esign_signer_v3_bound IMMEDIATE");
    });
    denied(half, /Signer not recorded in the signing/, "deferred bind check");
    // A kept pending entry cannot be edited (whole-element immutability).
    denied(await f.savepoint(() => f.c.query(`UPDATE esign_versions SET state=jsonb_set(state,'{pendingSigners,0,documentCheckRequired}','false') WHERE id=$1`, [sent.versionId])),
      /Domain state mismatch/, "edit a kept pending entry");
    // Identity methods are frozen: an email-only signer cannot add 'line' and complete with it.
    const tenantRow = (await f.c.query<{ id: string }>("SELECT id::text FROM esign_signers WHERE version_id=$1 AND party_role='tenant'", [sent.versionId])).rows[0];
    denied(await f.savepoint(() => f.c.query(`UPDATE esign_signers SET state=jsonb_set(state,'{identityMethods}','["email","line"]') WHERE version_id=$1 AND id=$2`, [sent.versionId, tenantRow.id])),
      /Signer identity is immutable/, "add line");
    denied(await f.savepoint(() => f.c.query(`UPDATE esign_signers SET state=jsonb_set(state,'{documentCheckRequired}','true') WHERE version_id=$1 AND id=$2`, [sent.versionId, tenantRow.id])),
      /Signer identity is immutable/, "flip the document flag");
    await f.c.query("RESET ROLE");
  });
});

test("MGT-158-AC8 expiry: steps refused after sign_by (server and DB); 重新送出 without a void; re-send while open refused", async () => {
  await rolledBack(async (f) => {
    const admin = await f.member("admin");
    const l = await f.lease(); const t = await f.tenant(l.id);
    // AC22 changes the public send input to a date. Keep this short expiry fixture at the internal
    // repository boundary (which still stores instants) to exercise the unchanged DB expiry guards.
    const sent = { caseId: randomUUID(), versionId: randomUUID() };
    const repo = new EsignRepo({ check: async () => true }, f.run);
    const emailOf = async (id: string) => (await f.c.query<{ email: string }>("SELECT email::text FROM auth.users WHERE id=$1", [id])).rows[0].email;
    const adminEmail = await emailOf(admin.id), tenantEmail = await emailOf(t.userId!);
    const signBy = new Date(Date.now() + 1500).toISOString();
    await repo.createCase3(admin.session, { ...sent, newCase: true, leaseId: l.id, previousVersionId: null,
      body: "Expiry fixture", pdfBytes: await f.pdf(), signingPair: "company_tenant", signBy, pending: [], signers: [
        { id: admin.id, role: "company", email: adminEmail, identityMethods: ["email"], documentCheckRequired: false, represents: { orgId: ORG_ID, name: "S3a" } },
        { id: t.userId!, role: "tenant", email: tenantEmail, identityMethods: ["email"], documentCheckRequired: false, contactId: t.id },
      ] });
    await repo.apply(admin.session, sent.caseId, { type: "send", versionId: sent.versionId, at: new Date().toISOString(),
      termsVersion: "esign-explicit-v1", presumedConsentDeadline: signBy });
    denied(await f.savepoint(() => f.send(admin.session, { leaseId: l.id })), /Online signing already open/, "re-send while open");
    await new Promise((r) => setTimeout(r, 1800));
    denied(await f.savepoint(() => f.v3.step(t.session!, { type: "consent", caseId: sent.caseId, versionId: sent.versionId })), /Signing expired/, "server");
    await f.c.query("SET LOCAL ROLE service_role");
    denied(await f.savepoint(() => f.c.query(`UPDATE esign_signers SET state=state WHERE version_id=$1`, [sent.versionId])), /Signing expired/, "DB signer update");
    await f.c.query("RESET ROLE");
    const view = await f.v3.view(admin.session, l.id) as { state: string; resend: { previousVersionId: string } | null };
    assert.equal(view.state, "expired");
    assert.equal(view.resend?.previousVersionId, sent.versionId);
    const again = await f.send(admin.session, { leaseId: l.id });
    assert.equal(again.caseId, sent.caseId);
    assert.equal((await f.version(again.versionId)).previous_version_id, sent.versionId);
  });
});

test("TEN-60-AC5 resend: 59 s refused, 60 s allowed, a new code kills the old, 6th of the day refused", async () => {
  await rolledBack(async (f) => {
    const admin = await f.member("admin");
    const l = await f.lease(); const t = await f.tenant(l.id);
    const sent = await f.send(admin.session, { leaseId: l.id });
    // Steps use the injected clock and must stay within one Asia/Taipei day (UTC+8, no DST): the 6th-resend
    // refusal is per org-local day. Started near Taipei midnight, the steps (~7 min) used to cross into a new day.
    const TAIPEI = 8 * 3_600_000, DAY = 86_400_000, SPAN = 10 * 60_000;
    let base = new Date(Date.now() + 60_000);
    const intoDay = (base.getTime() + TAIPEI) % DAY;
    if (intoDay + SPAN >= DAY) base = new Date(base.getTime() + (DAY - intoDay) + 60_000);
    const at = (s: number) => new Date(base.getTime() + s * 1000);
    f.setClock(at(0));
    await f.v3.step(t.session!, { type: "consent", caseId: sent.caseId, versionId: sent.versionId });
    await f.v3.step(t.session!, { type: "email", caseId: sent.caseId, versionId: sent.versionId });
    const first = /TEST ([0-9]{6})/.exec(f.mails.at(-1)!.text!)![1];
    f.setClock(at(59));
    denied(await f.savepoint(() => f.v3.step(t.session!, { type: "email", caseId: sent.caseId, versionId: sent.versionId })), /Resend too soon/, "59 s");
    let s = 60;
    for (let i = 0; i < 5; i++) { f.setClock(at(s)); await f.v3.step(t.session!, { type: "email", caseId: sent.caseId, versionId: sent.versionId }); s += 61; }
    f.setClock(at(s));
    denied(await f.savepoint(() => f.v3.step(t.session!, { type: "email", caseId: sent.caseId, versionId: sent.versionId })), /Resend limit/, "6th resend");
    await f.v3.step(t.session!, { type: "confirm", caseId: sent.caseId, versionId: sent.versionId, response: first });
    const row = (await f.c.query<{ email_step_state: string }>("SELECT email_step_state FROM esign_signers WHERE version_id=$1 AND party_role='tenant'", [sent.versionId])).rows[0];
    assert.equal(row.email_step_state, "failed", "the first code no longer matches");
    f.setClock(null);
  });
});

test("S3A-R02 RLS: a company signer reads only while current management; tenant reads unchanged", async () => {
  await rolledBack(async (f) => {
    const admin = await f.member("admin");
    const m = await f.member("manager");
    const l = await f.lease(); const t = await f.tenant(l.id);
    const sent = await f.send(admin.session, { leaseId: l.id, companySignerId: m.id });
    const reads = async (user: string) => {
      await f.c.query(`SELECT set_config('request.jwt.claim.sub',$1,true), set_config('request.jwt.claim.role','authenticated',true), set_config('app.active_org_id',$2,true), set_config('app.env','live',true)`, [user, ORG_ID]);
      await f.c.query("SET LOCAL ROLE authenticated");
      try {
        return {
          versions: (await f.c.query("SELECT id, pdf_bytes FROM esign_versions WHERE id=$1", [sent.versionId])).rowCount,
          cases: (await f.c.query("SELECT id FROM esign_cases WHERE id=$1", [sent.caseId])).rowCount,
          summary: (await f.c.query("SELECT * FROM app.esign_audit_summary($1)", [sent.caseId])).rowCount,
        };
      } finally { await f.c.query("RESET ROLE"); }
    };
    assert.equal((await reads(m.id)).versions, 1, "as current management");
    await f.c.query("UPDATE org_members SET role='accountant' WHERE org_id=$1 AND user_id=$2", [ORG_ID, m.id]);
    assert.deepEqual(await reads(m.id), { versions: 0, cases: 0, summary: 0 }, "demoted");
    const tr = await reads(t.userId!);
    assert.equal(tr.versions, 1); assert.equal(tr.cases, 1);
  });
});

test("bells (S3-bell writers): send rows for joined signers, none for the sender-signer; halted rows on objection; OFF writes none", async () => {
  await rolledBack(async (f) => {
    const manager = await f.member("manager");
    const l = await f.lease(); const t = await f.tenant(l.id);
    const sent = await f.send(manager.session, { leaseId: l.id });
    const kinds = async () => (await f.c.query<{ kind: string }>("SELECT kind FROM app.b001s3_esign_notices WHERE version_id=$1 ORDER BY kind", [sent.versionId])).rows.map((r) => r.kind);
    assert.deepEqual(await kinds(), ["esign_sign_requested"], "tenant only; the sender as company signer gets no bell");
    await f.v3.step(t.session!, { type: "object", caseId: sent.caseId, versionId: sent.versionId });
    assert.deepEqual(await kinds(), ["esign_objected", "esign_sign_requested"]);
    assert.equal((await f.c.query("SELECT 1 FROM app.b028_notification_events")).rowCount, (await query("SELECT 1 FROM app.b028_notification_events")).rowCount, "no transport rows");
  }, { bell: true });
  await rolledBack(async (f) => {
    const manager = await f.member("manager");
    const l = await f.lease(); await f.tenant(l.id);
    const sent = await f.send(manager.session, { leaseId: l.id });
    assert.equal((await f.c.query("SELECT 1 FROM app.b001s3_esign_notices WHERE version_id=$1", [sent.versionId])).rowCount, 0);
  });
});

test("readers and denials: accountant, maintenance and a cross-org admin read nothing; no mail adapter = in-app only", async () => {
  await rolledBack(async (f) => {
    const admin = await f.member("admin");
    const accountant = await f.member("accountant"), maintenance = await f.member("maintenance");
    const l = await f.lease(); const t = await f.tenant(l.id);
    const sent = await f.send(admin.session, { leaseId: l.id }, f.v3NoMail);
    assert.equal(f.mails.length, 0, "no deps.mail: the 3.0 send mails nobody");
    for (const s of [accountant.session, maintenance.session]) {
      assert.equal((await f.savepoint(() => f.v3.view(s, l.id))).ok, false);
      assert.equal((await f.savepoint(() => f.v3.sendForm(s, l.id))).ok, false);
      assert.equal((await f.savepoint(() => f.v3.log(s, sent.caseId, sent.versionId))).ok, false);
      assert.equal((await f.savepoint(() => f.send(s, { leaseId: l.id }))).ok, false);
    }
    const form = await f.v3.sendForm(admin.session, l.id);
    assert.equal(form.tenants.length, 1);
    assert.equal(form.defaultCompanySigner, admin.id);
    const log = await f.v3.log(admin.session, sent.caseId, sent.versionId);
    assert.equal(log.length, 2);
    assert.ok(!JSON.stringify(log).match(/[a-f0-9]{64}/), "MGT-158-AC4: no hash in 簽署紀錄");
    const codeless = await f.savepoint(() => f.v3NoMail.step(t.session!, { type: "email", caseId: sent.caseId, versionId: sent.versionId }));
    assert.equal(codeless.ok, false, "no deps.mail: the Email code step is unavailable");
    const coast = { ...admin.session, userId: USERS.coastAdmin, orgId: "10000000-0000-4000-8000-000000000002", liveOrgId: "10000000-0000-4000-8000-000000000002" };
    assert.equal((await f.savepoint(() => f.v3.view(coast, l.id))).ok, false, "cross-org");
    assert.equal(realMailCalls, 0);
  });
});

test("sendSigning3 phase 1 (committed rows): issuePortalInvite creates the unjoined co-tenant's and owner's invitations; a second attempt reuses them", async () => {
  // issuePortalInvite opens its own transactions, so this test commits synthetic rows (disposable DB only).
  const admin = randomUUID();
  await query(`INSERT INTO auth.users (id, email, raw_user_meta_data, email_confirmed_at, role, aud) VALUES ($1, $2, '{}'::jsonb, now(), 'authenticated', 'authenticated')`, [admin, `s3a.p1.${admin}@example.com`]);
  await query(`INSERT INTO org_members (org_id, user_id, role, status) VALUES ($1, $2, 'admin', 'active')`, [ORG_ID, admin]);
  // Committed flag change: restored in the finally below, so later suites see the seeded (non-3.0) org.
  const flagsBefore = (await query<{ f: unknown }>("SELECT feature_flags AS f FROM organizations WHERE id=$1", [ORG_ID])).rows[0].f;
  const billingBefore = (await query<{ v: unknown }>("SELECT value AS v FROM platform_settings WHERE key='billing_previews'")).rows[0].v;
  await query(`UPDATE organizations SET feature_flags=feature_flags || '{"esign":true,"brand_v2":true,"brand_v3":true,"cotenant_portal_invite":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  try {
  const property = randomUUID(), unit = randomUUID(), lease = randomUUID();
  await query(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES ($1,$2,'S3a p1','TW','TWD','Asia/Taipei')`, [property, ORG_ID]);
  await query(`INSERT INTO units(id,org_id,property_id,label) VALUES ($1,$2,$3,'S3a p1')`, [unit, ORG_ID, property]);
  await query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,start_date,end_date,currency,rent_amount_minor,deposit_amount_minor) VALUES ($1,$2,$3,$4,$4,'2032-01-01','2033-01-31','TWD',0,0)`, [lease, ORG_ID, property, unit]);
  const tenantUser = randomUUID();
  // The co-tenant's login was created with the lease; nobody has ever signed in with it (Design's walk, 2026-12-22).
  const leaseLogin = randomUUID();
  await query(`INSERT INTO auth.users (id, email, raw_user_meta_data, email_confirmed_at, last_sign_in_at, role, aud) VALUES ($1, $2, '{}'::jsonb, now(), now(), 'authenticated', 'authenticated'),
    ($3, $4, '{}'::jsonb, now(), NULL, 'authenticated', 'authenticated')`, [tenantUser, `s3a.p1t.${tenantUser}@example.com`, leaseLogin, `s3a.p1w.${leaseLogin}@example.com`]);
  const mk = async (kind: "tenant" | "owner", userId: string | null) => (await query<{ id: string }>(
    `INSERT INTO contacts(org_id,display_name,email,user_id,is_owner,is_tenant) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id::text`,
    [ORG_ID, "S3a p1 " + kind, `p1.${randomUUID()}@example.com`, userId, kind === "owner", kind === "tenant"])).rows[0].id;
  const primary = await mk("tenant", tenantUser), co = await mk("tenant", leaseLogin), owner = await mk("owner", null);
  await query(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES ($1,$2,$3,'primary'),($1,$2,$4,'co_tenant')`, [ORG_ID, lease, primary, co]);
  await query(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES ($1,$2,$3,'2026-01-01')`, [ORG_ID, property, owner]);
  const sessionId = (await query<{ id: string }>(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour') RETURNING id::text`,
    [randomUUID(), admin, randomUUID()])).rows[0].id;
  const session: Session = { userId: admin, sessionId, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", kind: "staff", role: "admin",
    email: "s3a@example.com", name: "S3a", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent: buildStoredConsent("reconsent") };
  const doc = await PDFDocument.create(); doc.addPage();
  const bytes = new Uint8Array(await doc.save());
  const flow = new EsignFlowV3({ enabled: () => true, secret: SECRET, font: () => FONT });
  const input = { leaseId: lease, pair: "owner_tenant" as const, pdf: bytes, signBy: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10), foreign: [] };
  assert.deepEqual((await flow.sendForm(session, lease)).tenants.map(p => [p.contactId, p.joined]).sort(), [[primary, true], [co, false]].sort(),
    "the form says 尚未加入 for a login nobody has used");
  const sent = await sendSigning3(session, input, "http://127.0.0.1:43123", { flow, enabled: () => true });
  const invites = await query<{ contact_id: string; kind: string; lease_id: string | null }>(
    "SELECT contact_id::text, kind::text, lease_id::text FROM invitations WHERE contact_id = ANY($1::uuid[]) AND status='pending' ORDER BY kind", [[co, owner]]);
  assert.deepEqual(invites.rows.map((r) => [r.contact_id, r.kind, r.lease_id]), [[owner, "owner", null], [co, "tenant", lease]]);
  // The owner's link asked for from the lease page is the same invitation. Someone who owns another property gets none.
  const stranger = await mk("owner", null), ask = (contactId: string) => issuePortalInvite(session, { kind: "owner", contactId, pageId: contactId, signingLeaseId: lease }, "http://127.0.0.1:43123");
  assert.equal((await ask(owner)).activated, false);
  await assert.rejects(ask(stranger), { key: "errors.portalMismatch" });
  await query("UPDATE property_owners SET effective_to=current_date-1 WHERE owner_contact_id=$1", [owner]);
  await assert.rejects(ask(owner), { key: "errors.portalMismatch" }, "nor does someone whose time as owner has ended");
  await query("UPDATE property_owners SET effective_to=NULL WHERE owner_contact_id=$1", [owner]);
  assert.equal((await query("SELECT 1 FROM invitations WHERE contact_id=$1", [stranger])).rowCount, 0);
  const pending = (await query<{ state: { pendingSigners: { contactId: string; role: string }[] } }>("SELECT state FROM esign_versions WHERE id=$1", [sent.versionId])).rows[0].state.pendingSigners;
  assert.deepEqual(pending.map((p) => [p.contactId, p.role]).sort(), [[co, "tenant"], [owner, "owner"]].sort());
  // A second attempt reuses both invitations (and is then refused because the signing is open).
  await assert.rejects(sendSigning3(session, input, "http://127.0.0.1:43123", { flow, enabled: () => true }));
  assert.equal((await query("SELECT 1 FROM invitations WHERE contact_id = ANY($1::uuid[])", [[co, owner]])).rowCount, 2, "reused, not rotated");
  // MGT-160-AC10: this open signing still needs the owner's link, so a corrected address is refused with its own message.
  const saved = (await query<{ name: string; email: string }>("SELECT display_name AS name, email::text FROM contacts WHERE id=$1", [owner])).rows[0];
  const correction = { ...saved, email: `p1.${randomUUID()}@example.com`, phone: "", propertyIds: [property] };
  const ownerNow = async () => (await query<{ status: string; email: string; name: string }>(
    "SELECT i.status::text, c.email::text, c.display_name AS name FROM invitations i JOIN contacts c ON c.id=i.contact_id WHERE i.contact_id=$1", [owner])).rows;
  const manager: Session = { ...session, userId: USERS.manager, role: "manager", sessionId: await withClient((c) => insertTestAuthSession(c, USERS.manager)) };
  await assert.rejects(updateOwner(session, owner, correction), { key: "errors.ownerSigningOpen" });
  await assert.rejects(updateOwner(manager, owner, correction), { key: "errors.ownerSigningOpenAskAdmin" });
  assert.deepEqual(await ownerNow(), [{ status: "pending", email: saved.email, name: saved.name }]);
  await updateOwner(session, owner, { ...correction, email: saved.email, name: "Renamed" });
  assert.deepEqual(await ownerNow(), [{ status: "pending", email: saved.email, name: "Renamed" }], "a name change alone still saves");
  // The parties are signing these exact terms, so rent and deposit stay as sent until the signing is closed.
  const terms = async () => (await query<{ rent: string; deposit: string; at: string }>(
    "SELECT rent_amount_minor::text AS rent, deposit_amount_minor::text AS deposit, updated_at::text AS at FROM leases WHERE id=$1", [lease])).rows[0];
  const asSent = await terms();
  const latest = async () => (await query<{ caseId: string; versionId: string }>(`SELECT ec.id::text AS "caseId", v.id::text AS "versionId"
    FROM esign_versions v JOIN esign_cases ec ON ec.id=v.case_id WHERE ec.lease_id=$1 AND v.status='sent'`, [lease])).rows[0];
  const change = { leaseId: lease, rentMajor: 20000, depositMonths: 1, depositReason: "" };
  await assert.rejects(updateLease(session, { ...change, updatedAt: asSent.at }), { key: "errors.leaseSigningOpen" });
  await assert.rejects(updateLease(manager, { ...change, updatedAt: asSent.at }), { key: "errors.leaseSigningOpenAskAdmin" });
  assert.deepEqual(await terms(), asSent, "nothing changed");
  // Voiding closes the signing. The same edit then saves.
  await flow.step(session, { type: "void", caseId: sent.caseId, versionId: sent.versionId, reason: "Wrong rent" });
  // Voiding also withdrew the owner's link at once. The corrected address then saves.
  assert.equal((await ownerNow())[0].status, "revoked");
  await updateOwner(session, owner, correction);
  assert.equal((await ownerNow())[0].email, correction.email);
  await updateLease(session, { ...change, updatedAt: asSent.at });
  const corrected = await terms();
  assert.deepEqual([corrected.rent, corrected.deposit], ["2000000", "2000000"]);
  // Sending again invites the unjoined parties again by itself, and the corrected amounts are then held in turn.
  const live = async () => (await query<{ id: string }>("SELECT id::text FROM invitations WHERE contact_id=ANY($1::uuid[]) AND status='pending'", [[co, owner]])).rows.map((r) => r.id);
  assert.deepEqual(await live(), [], "voiding withdrew both links");
  await sendSigning3(session, input, "http://127.0.0.1:43123", { flow, enabled: () => true });
  assert.equal((await live()).length, 2);
  await assert.rejects(updateLease(session, { ...change, rentMajor: 21000, updatedAt: corrected.at }), { key: "errors.leaseSigningOpen" });
  // MGT-188-AC6. A void allows recapture. A disposal tombstone still locks the source.
  await flow.step(session, { type: "void", ...(await latest()), reason: "Wrong rent again" });
  await query("UPDATE organizations SET feature_flags=feature_flags || jsonb_build_object('billing_previews',true) WHERE id=$1", [ORG_ID]);
  await query("UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='billing_previews'", [ORG_ID]);
  await updateLease(session, { ...change, rentMajor: 21000, firstPeriodProrate: false, updatedAt: corrected.at });
  const billed = await terms();
  await query("INSERT INTO esign_disposals(case_id,org_id,lease_id,effective_retention,final_digests) VALUES ($1,$2,$3,now(),'{}')", [randomUUID(), ORG_ID, lease]);
  await assert.rejects(updateLease(session, { ...change, rentMajor: 22000, updatedAt: billed.at }), { key: "errors.leaseLocked" });
  assert.deepEqual(await terms(), billed, "nothing changed");
  assert.equal(realMailCalls, 0);
  } finally {
    await query("UPDATE organizations SET feature_flags=$2::jsonb WHERE id=$1", [ORG_ID, JSON.stringify(flagsBefore)]);
    await query("UPDATE platform_settings SET value=$1::jsonb WHERE key='billing_previews'", [JSON.stringify(billingBefore)]);
  }
});

test("a signing sent before 3.0 has no deadline: it holds the lease terms until it is voided", async () => {
  const { leaseSigningOpenOn } = await import("../portal-invite");
  await rolledBack(async (f) => {
    const admin = await f.member("admin");
    const l = await f.lease(), t = await f.tenant(l.id), o = await f.owner(l.property);
    await f.c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"brand_v3":false}'::jsonb WHERE id=$1`, [ORG_ID]);
    const open = async () => { const answer = await leaseSigningOpenOn(f.c, ORG_ID, l.id); await f.c.query("RESET ROLE"); return answer; };
    assert.equal(await open(), false);
    const older = new EsignFlow({ enabled: () => true, run: f.run, secret: SECRET, font: () => FONT, mail: async () => ({ ok: true }) as never });
    await older.execute(admin.session, { type: "create", leaseId: l.id, pdf: await f.pdf(), ownerId: o.userId!, tenantId: t.userId!,
      ownerDocument: false, tenantDocument: false, order: "parallel", deadline: new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10) });
    const v = (await f.c.query<{ caseId: string; versionId: string; sign_by: Date | null }>(`SELECT ec.id::text AS "caseId", v.id::text AS "versionId", v.sign_by
      FROM esign_versions v JOIN esign_cases ec ON ec.id=v.case_id WHERE ec.lease_id=$1`, [l.id])).rows[0];
    assert.equal(v.sign_by, null);
    assert.equal(await open(), true);
    await older.execute(admin.session, { type: "void", caseId: v.caseId, versionId: v.versionId, reason: "Wrong rent" });
    assert.equal(await open(), false);
  });
});

test("contract B (code r1 BLOCKING 2): a revoked session neither acts nor reads; phase 0 refuses before any invitation", async () => {
  await rolledBack(async (f) => {
    const admin = await f.member("admin");
    const l = await f.lease(); const t = await f.tenant(l.id);
    const sent = await f.send(admin.session, { leaseId: l.id });
    await f.c.query("UPDATE auth_sessions SET revoked_at=clock_timestamp() WHERE id=$1", [t.session!.sessionId]);
    denied(await f.savepoint(() => f.v3.step(t.session!, { type: "object", caseId: sent.caseId, versionId: sent.versionId })), /Session ended/, "object");
    denied(await f.savepoint(() => f.v3.tasks(t.session!)), /Session ended/, "tasks");
    denied(await f.savepoint(() => f.v3.signerView(t.session!, sent.caseId, sent.versionId)), /Session ended/, "signerView");
    assert.equal((await f.version(sent.versionId)).state.halted, undefined, "unchanged");
    // Phase 0: an empty PDF, or an ineligible company signer, is refused before any invitation is issued.
    const l2 = await f.lease(); await f.tenant(l2.id, false);
    let invites = 0;
    const invite = (async () => { invites++; return {} as never; }) as never;
    const accountant = (await f.member("accountant")).id;
    for (const [input, reason] of [[{ pdf: new Uint8Array() }, /PDF size/], [{ pdf: await f.pdf(), companySignerId: accountant }, /Signer not eligible/]] as const) {
      const r = await f.savepoint(() => sendSigning3(admin.session, { leaseId: l2.id, pair: "company_tenant", foreign: [], ...input } as never,
        "http://127.0.0.1", { flow: f.v3, invite, enabled: () => true, run: f.run as never }));
      denied(r, reason, "phase 0");
    }
    assert.equal(invites, 0, "no invitation before a phase-0 refusal");
  });
});

test("bind race (two connections): an archive that commits while the bind waits on the contact lock refuses the bind", async () => {
  // Committed synthetic rows (two connections); the org flags are restored in the finally.
  const flagsBefore = (await query<{ f: unknown }>("SELECT feature_flags AS f FROM organizations WHERE id=$1", [ORG_ID])).rows[0].f;
  await query(`UPDATE organizations SET feature_flags=feature_flags || '{"esign":true,"brand_v2":true,"brand_v3":true,"cotenant_portal_invite":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  try {
    const mkUser = async (name: string) => {
      const id = randomUUID();
      await query(`INSERT INTO auth.users (id, email, raw_user_meta_data, email_confirmed_at, role, aud) VALUES ($1, $2, '{}'::jsonb, now(), 'authenticated', 'authenticated')`, [id, `race.${id}@example.com`]);
      await query(`INSERT INTO profiles (id, display_name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`, [id, name]);
      return id;
    };
    const admin = await mkUser("王管理");
    await query(`INSERT INTO org_members (org_id, user_id, role, status) VALUES ($1, $2, 'admin', 'active')`, [ORG_ID, admin]);
    const property = randomUUID(), unit = randomUUID(), lease = randomUUID();
    await query(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES ($1,$2,'S3a race','TW','TWD','Asia/Taipei')`, [property, ORG_ID]);
    await query(`INSERT INTO units(id,org_id,property_id,label) VALUES ($1,$2,$3,'S3a race')`, [unit, ORG_ID, property]);
    await query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,start_date,end_date,currency,rent_amount_minor,deposit_amount_minor) VALUES ($1,$2,$3,$4,$4,'2032-01-01','2033-01-31','TWD',0,0)`, [lease, ORG_ID, property, unit]);
    const tenantUser = await mkUser("張租客");
    const contact = async (user: string | null) => (await query<{ id: string }>(`INSERT INTO contacts(org_id,display_name,email,user_id,is_tenant) VALUES ($1,'S3a race',$2,$3,true) RETURNING id::text`,
      [ORG_ID, user ? `race.${user}@example.com` : `race.${randomUUID()}@example.com`, user])).rows[0].id;
    await query("UPDATE auth.users SET last_sign_in_at=now() WHERE id=$1", [tenantUser]); // joined; the co-tenant joins below
    const primary = await contact(tenantUser), co = await contact(null);
    await query(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES ($1,$2,$3,'primary'),($1,$2,$4,'co_tenant')`, [ORG_ID, lease, primary, co]);
    await query(`INSERT INTO invitations (org_id, kind, contact_id, lease_id, email, code_hash, status, expires_at, invited_by)
      VALUES ($1, 'tenant', $2, $3, 'race@example.com', $4, 'pending', now() + interval '1 day', $5)`, [ORG_ID, co, lease, randomUUID().replace(/-/g, "").padEnd(64, "0"), admin]);
    const sess = async (user: string, kind: Kind, role: Session["role"]): Promise<Session> => ({
      userId: user, sessionId: (await query<{ id: string }>(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour') RETURNING id::text`, [randomUUID(), user, randomUUID()])).rows[0].id,
      orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", kind, role, email: "s3a@example.com", name: "S3a", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent: buildStoredConsent("reconsent") });
    const flow = new EsignFlowV3({ enabled: () => true, secret: SECRET, font: () => FONT });
    const doc = await PDFDocument.create(); doc.addPage();
    const sent = await flow.send(await sess(admin, "staff", "admin"), { leaseId: lease, pair: "company_tenant", pdf: new Uint8Array(await doc.save()), signBy: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10), foreign: [] });
    const coUser = await mkUser("吳共同");
    await query("UPDATE contacts SET user_id=$2 WHERE id=$1", [co, coUser]);
    const coSession = await sess(coUser, "tenant", null);
    await withClient(async (blocker) => {
      await blocker.query("BEGIN");
      await blocker.query("UPDATE contacts SET archived_at=now() WHERE id=$1", [co]); // holds the row lock
      const blockerPid = (await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const bind = flow.step(coSession, { type: "consent", caseId: sent.caseId, versionId: sent.versionId }).then(() => "bound", (e: Error & { cause?: { code?: string } }) => `${e.message}:${e.cause?.code ?? ""}`);
      // Commit the archive only once the bind is actually waiting on the blocker's row lock (code r2 SHOULD 5).
      let waiting = false;
      for (let i = 0; i < 100 && !waiting; i++) {
        waiting = (await query<{ n: number }>(
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type='Lock' AND $1 = ANY(pg_blocking_pids(pid))", [blockerPid])).rows[0].n > 0;
        if (!waiting) await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(waiting, "the bind reached the contact-lock wait");
      await blocker.query("COMMIT");
      const outcome = await bind;
      // The DB guard's refusal (esign_child_guard: 'Signers can only be added to drafts', SQLSTATE 23514), mapped by svc.
      assert.equal(outcome, "errors.generic:23514", "the archive committed during the wait: the bind is refused after the lock");
    });
    assert.equal((await query("SELECT 1 FROM esign_signers WHERE version_id=$1 AND id=$2", [sent.versionId, coUser])).rowCount, 0);
  } finally {
    await query("UPDATE organizations SET feature_flags=$2::jsonb WHERE id=$1", [ORG_ID, JSON.stringify(flagsBefore)]);
  }
});

test("Privacy E invitation FK blocks only the linked case", async () => {
  await rolledBack(async (f) => {
    const admin = await f.member("admin");
    const linked = await f.lease();
    const free = await f.lease();
    for (const lease of [linked, free]) {
      await f.c.query("UPDATE leases SET start_date='1990-01-01',end_date='1991-01-01' WHERE id=$1", [lease.id]);
    }
    await f.tenant(linked.id);
    const pending = await f.tenant(linked.id, false, "co_tenant");
    const invitation = await f.invitation(pending.id, "tenant", linked.id);
    const blocked = await f.send(admin.session, { leaseId: linked.id, foreign: [pending.id] });
    await f.tenant(free.id);
    const eligible = await f.send(admin.session, { leaseId: free.id });
    for (const lease of [linked, free]) {
      await f.c.query("UPDATE leases SET status='ended', moved_out_on='1991-01-01' WHERE id=$1", [lease.id]);
    }
    assert.equal((await f.c.query("SELECT signing_version_id=$2 AS ok FROM invitations WHERE id=$1", [invitation, blocked.versionId])).rows[0].ok, true);
    const count = async () => (await f.c.query("SELECT count(*)::int AS n FROM esign_audit_events WHERE case_id=$1", [blocked.caseId])).rows[0].n;
    const before = await count();
    const preview = (await f.c.query("SELECT * FROM public.esign_disposal_batch(true)")).rows[0];
    assert.ok(preview.blocked >= 1);
    await f.c.query("INSERT INTO platform_settings(key,value) VALUES('esign_disposal_enabled','true') ON CONFLICT(key) DO UPDATE SET value=excluded.value");
    const result = await f.c.query("SELECT * FROM public.esign_dispose_expired(false,10000)");
    assert.ok(result.rows.some(r => r.case_id === eligible.caseId && r.disposed));
    assert.ok(!result.rows.some(r => r.case_id === blocked.caseId));
    assert.equal(await count(), before);
    assert.equal((await f.c.query("SELECT count(*)::int AS n FROM esign_disposals WHERE case_id=$1", [blocked.caseId])).rows[0].n, 0);
  });
});
