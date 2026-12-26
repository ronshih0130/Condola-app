// PLT-77-AC4: a signing asks for the contact's own Email before anybody is invited. A private disposable clone; no mail leaves it.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { PDFDocument } from "pdf-lib";
import { makeT } from "../i18n";
import { plt77 } from "../i18n/lanes/brand-v3-plt77";
import { refusalSentence } from "../components/v3/m/leases/esign-model";
import { fixture, setup, staff, web, type Fixture } from "./b005-s2b-test-fixture";
import { buildStoredConsent } from "./consent";
import { prepareInvitationMail } from "./b129-invitation-mail";
import { query, svc } from "./db";
import { createLease, type LeaseInput } from "./domain";
import { signingFailure } from "./esign/failure-v3";
import { testMailCatalog } from "./esign/mail-v3-fixture";
import { sendSigning3 } from "./esign/send3";
import { EsignFlowV3 } from "./esign/v3";
import { ORG_ID } from "./ids";
import { cancelJoin } from "./join-cancel";
import { joinByCode } from "./join-by-code";
import { joinCard } from "./join-card";
import { askForCode } from "./join-code-test-helper";
import { hashInviteToken, issuePortalInvite } from "./portal-invite";
import { cloneTestDatabase } from "./test-database-clone";

let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, cleanup: Awaited<ReturnType<typeof setup>>;
const env = { esign: process.env.ESIGN_ENABLED, mail: process.env.ESIGN_V3_MAIL_ENABLED, site: process.env.CONDOLA_ENV };
const origin = "https://app.condola.app", mailed: string[] = [];
const flow = new EsignFlowV3({ enabled: () => true, secret: randomUUID(), catalog: testMailCatalog, mail: async message => {
  mailed.push(message.to);
  return { ok: true, provider: "cloudflare", messageId: randomUUID() };
} });
const one = async (sql: string, values: unknown[] = []) => (await query(sql, values)).rows[0];
const restore = (key: string, value: string | undefined) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; };
test.before(async () => {
  clone = await cloneTestDatabase();
  cleanup = await setup();
  process.env.ESIGN_ENABLED = "true"; process.env.ESIGN_V3_MAIL_ENABLED = "true"; process.env.CONDOLA_ENV = "staging";
  staff.consent = buildStoredConsent("reconsent");
  await query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true,"esign":true,"room_invite_v1":true}' WHERE id=$1`, [ORG_ID]);
  await query(`INSERT INTO platform_settings(key,value) VALUES('room_invite_v1',$1::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
    [JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
});
test.beforeEach(() => { mailed.length = 0; });
test.after(async () => {
  restore("ESIGN_ENABLED", env.esign); restore("ESIGN_V3_MAIL_ENABLED", env.mail); restore("CONDOLA_ENV", env.site);
  try { await cleanup?.(); } finally { await clone?.cleanup(); }
});

const address = () => `${randomUUID()}@example.com`;
/** Somebody joined with the address that is on the record, and an administrator cancelled it. Nothing was left behind. */
async function cancelled(kind: Fixture["kind"] = "tenant") {
  const f = await fixture(kind);
  assert.equal((await web(f)).ok, true);
  const offer = (await joinCard(staff, f.contact))!.joined!.offer!;
  const done = await cancelJoin(staff, { contactId: f.contact, reason: "Fixture", idempotencyKey: randomUUID(), version: offer.version });
  assert.equal(done.inviteClosed, false);
  return f;
}
const unused = async (contact: string) => (await one("UPDATE contacts SET user_id=app.provision_portal_user($2,'Fixture',NULL) WHERE id=$1 RETURNING user_id::text",
  [contact, `portal-${randomUUID()}@demo.condola.local`])).user_id as string;
const waiting = async (kind: Fixture["kind"] = "tenant") => {
  const email = address();
  return { email, contact: (await one("INSERT INTO contacts(org_id,is_owner,is_tenant,display_name,email) VALUES($1,$2,$3,'Fixture',$4) RETURNING id::text",
    [ORG_ID, kind === "owner", kind === "tenant", email])).id as string };
};
async function home(tenants: string[], owner?: string) {
  const property = randomUUID(), unit = randomUUID(), lease = randomUUID();
  await query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'Fixture','TW','TWD','Asia/Taipei')", [property, ORG_ID]);
  await query("INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,'A')", [unit, ORG_ID, property]);
  if (tenants.length) await query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,start_date,end_date,currency,rent_amount_minor,deposit_amount_minor,due_day)
    VALUES($1,$2,$3,$4,$4,'pending_signature',current_date,current_date+365,'TWD',1000,0,1)`, [lease, ORG_ID, property, unit]);
  for (const [n, contact] of tenants.entries())
    await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4)", [ORG_ID, lease, contact, n ? "co_tenant" : "primary"]);
  if (owner) await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,current_date-1)", [ORG_ID, property, owner]);
  return { lease, unit };
}
const pdf = async () => { const doc = await PDFDocument.create(); doc.addPage(); return new Uint8Array(await doc.save()); };
const send = async (leaseId: string, pair: "company_tenant" | "owner_tenant" = "company_tenant", more: Partial<Parameters<typeof sendSigning3>[3]> = {}) =>
  sendSigning3(staff, { leaseId, pair, foreign: [], pdf: await pdf() }, origin, { flow, enabled: () => true, ...more });
const refused = (reason: string) => (error: unknown) => { assert.equal(signingFailure(error).reason, reason, String(error)); return true; };
const open = async (contacts: string[]) => (await one("SELECT count(*)::int n FROM invitations WHERE contact_id=ANY($1::uuid[]) AND status='pending'", [contacts])).n;
const signings = async (lease: string) => (await one("SELECT count(*)::int n FROM esign_cases WHERE lease_id=$1", [lease])).n;

for (const account of ["none", "unused"] as const)
  test(`PLT-77-AC4: a signing waits for the tenant's own Email, then sends one mail (account on the record: ${account})`, async () => {
    const f = await cancelled(), { lease } = await home([f.contact]);
    // A new lease gives its tenant an account before anybody joins.
    if (account === "unused") await unused(f.contact);
    assert.equal((await joinCard(staff, f.contact))!.emailTaken, true, "the page says it");
    await assert.rejects(send(lease), refused("join_email_tenant"));
    assert.deepEqual([await open([f.contact]), await signings(lease), mailed], [0, 0, []]);
    const email = address();
    await query("UPDATE contacts SET email=$2 WHERE id=$1", [f.contact, email]);
    assert.equal((await joinCard(staff, f.contact))!.emailTaken, false);
    await send(lease);
    assert.deepEqual([await open([f.contact]), await signings(lease), mailed], [1, 1, [email]]);
  });

/** Joined by LINE on the unused login that a lease gave: that login never had the Email on the record. */
async function cancelledLine() {
  const f = await fixture(), login = await unused(f.contact);
  await query("UPDATE invitations SET status='accepted',accepted_by=$2,accepted_at=now() WHERE contact_id=$1 AND status='pending'", [f.contact, login]);
  const offer = (await joinCard(staff, f.contact))!.joined!.offer!;
  await cancelJoin(staff, { contactId: f.contact, reason: "Fixture", idempotencyKey: randomUUID(), version: offer.version });
  return f;
}

test("PLT-77-AC4: after a cancelled join by LINE the Email on the record is still the tenant's own", async () => {
  const f = await cancelledLine(), { lease } = await home([f.contact]);
  assert.equal((await joinCard(staff, f.contact))!.emailTaken, false);
  await unused(f.contact);
  assert.equal((await joinCard(staff, f.contact))!.emailTaken, false);
  await send(lease);
  assert.deepEqual(mailed, [f.email]);
});

test("PLT-77-AC4: the login itself counts, also when no accepted invitation tells its address", async () => {
  const f = await cancelled(), { lease } = await home([f.contact]);
  await query("UPDATE invitations SET email=NULL WHERE contact_id=$1", [f.contact]);
  await unused(f.contact);
  assert.equal((await joinCard(staff, f.contact))!.emailTaken, true);
  await assert.rejects(send(lease), refused("join_email_tenant"));
  assert.deepEqual(mailed, []);
});

test("PLT-77-AC4: the same for an owner, and the tenant of that signing isn't invited either", async () => {
  const owner = await cancelled("owner"), tenant = await waiting(), { lease } = await home([tenant.contact], owner.contact);
  await assert.rejects(send(lease, "owner_tenant"), refused("join_email_owner"));
  assert.deepEqual([await open([owner.contact, tenant.contact]), await signings(lease), mailed], [0, 0, []]);
  // Between the company and the tenant the owner doesn't sign.
  await send(lease);
  assert.deepEqual(mailed, [tenant.email]);
});

test("PLT-77-AC4: of two tenants one has the earlier Email: nobody gets anything", async () => {
  const f = await cancelled(), mate = await waiting(), { lease } = await home([mate.contact, f.contact]);
  await assert.rejects(send(lease), refused("join_email_tenant"));
  assert.deepEqual([await open([f.contact, mate.contact]), await signings(lease), mailed], [0, 0, []]);
});

test("PLT-77-AC4: an earlier invitation that was accepted, without a cancelled join, changes nothing", async () => {
  const f = await fixture();
  assert.equal((await web(f)).ok, true);
  await query("UPDATE contacts SET user_id=NULL WHERE id=$1", [f.contact]);
  const { lease } = await home([f.contact]);
  await send(lease);
  assert.deepEqual(mailed, [f.email]);
});

test("PLT-77-AC4: the Email changes back between the invitations and the send: the signing is not made", async () => {
  const f = await cancelled(), { lease } = await home([f.contact]);
  await query("UPDATE contacts SET email=$2 WHERE id=$1", [f.contact, address()]);
  await assert.rejects(send(lease, "company_tenant", { invite: async (...args) => {
    const issued = await issuePortalInvite(...args);
    await query("UPDATE contacts SET email=$2 WHERE id=$1", [f.contact, f.email]);
    return issued;
  } }), refused("join_email_tenant"));
  assert.deepEqual([await signings(lease), mailed], [0, []]);
});

test("PLT-77-AC4: the invitation itself refuses when it is made for a signing", async () => {
  const f = await cancelled(), { lease } = await home([f.contact]);
  await assert.rejects(issuePortalInvite(staff, { kind: "tenant", contactId: f.contact, pageId: lease, leaseId: lease, signing: true }, origin),
    (error: { key?: string }) => error.key === "errors.joinEmailTakenTenant");
  assert.equal(await open([f.contact]), 0);
});

test("PLT-77-AC4: staff can still hand over a new link, and no mail takes it to the earlier address", async () => {
  const f = await cancelled(), link = async (rotate = false) => {
    const issued = await issuePortalInvite(staff, { kind: "tenant", contactId: f.contact, pageId: f.lease, leaseId: f.lease, rotate }, origin);
    assert.equal(issued.activated, false);
    const { id } = await one("SELECT id::text FROM invitations WHERE contact_id=$1 AND status='pending'", [f.contact]);
    return svc(null, async client => {
      await client.query("SELECT set_config('app.active_org_id',$1,true)", [ORG_ID]);
      return prepareInvitationMail(client, { orgId: ORG_ID, sourceKind: "invitation", sourceId: id, origin, now: new Date(), envV2: false, mode: "resend" });
    });
  };
  assert.deepEqual(await link(), { state: "unavailable" });
  const email = address();
  await query("UPDATE contacts SET email=$2 WHERE id=$1", [f.contact, email]);
  const prepared = await link(true);
  assert.equal(prepared.state === "ready" && prepared.message.to, email);
});

test("PLT-77-AC4: the new-lease form refuses before the lease is written", async () => {
  const f = await cancelled(), owner = await cancelled("owner");
  const input = async (tenant: string, unit: string, pair: "company_tenant" | "owner_tenant"): Promise<LeaseInput> => ({ roomId: unit, tenantContactId: tenant,
    tenantName: "", tenantPhone: "", tenantEmail: "", lineUserId: "", startDate: "2027-03-01", endDate: "2028-02-29", rentMajor: 9000, depositMonths: 2,
    depositReason: "", dueDay: 5, splitMethod: "even", periodStart: "2027-03-01", periodEnd: "2027-03-31", billTotalMajor: null, usageKwh: null, rateMajor: null,
    rateSource: "fixed_rate", overrideReason: "", subUsages: [], idempotencyKey: randomUUID(), signing: { pdf: await pdf(), pair, foreign: [], coTenantContactIds: [] } });
  const clean = await waiting();
  for (const [tenant, pair, reason] of [[f.contact, "company_tenant", "join_email_tenant"], [clean.contact, "owner_tenant", "join_email_owner"]] as const) {
    const { unit } = await home([], owner.contact), before = await one("SELECT count(*)::int n FROM leases");
    await assert.rejects(async () => createLease(staff, await input(tenant, unit, pair)), refused(reason));
    assert.deepEqual([await one("SELECT count(*)::int n FROM leases"), await open([f.contact, owner.contact, clean.contact])], [before, 0]);
  }
  assert.equal((await one("SELECT user_id FROM contacts WHERE id=$1", [f.contact])).user_id, null, "no account was attached");
});

test("PLT-77-AC4: staff read the sentence of the tenant's and of the owner's page, with the ending of a signing", () => {
  for (const [reason, said] of [["join_email_tenant", plt77.emailTaken.tenant], ["join_email_owner", plt77.emailTaken.owner]] as const) {
    assert.ok(said.endsWith("再重新邀請。")); assert.equal(refusalSentence(reason), said.replace("再重新邀請。", "再送出簽署。"));
  }
  for (const key of ["i_join_email_taken_tenant", "i_join_email_taken_owner", "i_join_email_signing_tenant", "i_join_email_signing_owner"]) assert.doesNotMatch(makeT("en")(key), /[一-鿿]|^i_/);
});

test("PLT-77-AC3: a link that was still open and the code mailed for it are dead after the cancel", async () => {
  const f = await fixture();
  assert.equal((await web(f)).ok, true);
  // A second link for the same person, and its code already in the mailbox.
  const token = randomUUID(), email = address(), link = randomUUID();
  await query(`INSERT INTO invitations(id,org_id,kind,contact_id,lease_id,email,code_hash,expires_at,invited_by)
    VALUES($1,$2,'tenant',$3,$4,$5,$6,now()+interval '1 day',$7)`, [link, ORG_ID, f.contact, f.lease, email, hashInviteToken(token), staff.userId]);
  const asked = await askForCode(token, { email });
  assert.ok(asked.hold && asked.code, JSON.stringify(asked.sent));
  const state = () => one(`SELECT i.status::text AS link, c.voided_at IS NOT NULL AS void, c.consumed_at IS NOT NULL AS used
    FROM invitations i JOIN app.plt59_email_codes c ON c.invitation_id=i.id WHERE i.id=$1`, [link]);
  assert.deepEqual(await state(), { link: "pending", void: false, used: false });
  const offer = (await joinCard(staff, f.contact))!.joined!.offer!;
  await cancelJoin(staff, { contactId: f.contact, reason: "Fixture", idempotencyKey: randomUUID(), version: offer.version });
  assert.deepEqual(await state(), { link: "revoked", void: true, used: false });
  // The right code on the page that is still open, and the link opened again.
  assert.deepEqual(await joinByCode({ ...asked.request, step: "join", code: asked.code }, { ...asked.context, held: asked.hold }), { closed: true });
  assert.deepEqual((await askForCode(token, { email })).sent, { closed: true });
  assert.equal((await one("SELECT user_id FROM contacts WHERE id=$1", [f.contact])).user_id, null);
});
