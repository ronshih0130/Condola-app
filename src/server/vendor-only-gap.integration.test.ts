import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { createSession } from "./auth";
import { query, tx, withClient } from "./db";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { lineTransaction } from "./line/login-link";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { insertTestAuthSession } from "./test-auth-session";
import type { Session } from "./types";
import { acceptBindExisting, issueInvite } from "./unit-line-invite";
import { claimVendorAccount, inviteVendorAccount, vendorAccountHistory } from "./vendor-accounts";
import { approveVendorSharing, dispatchVendor, __setVendorLinkKillSwitchForTests } from "./vendor-repair";

// Vendor-only invariant probe (B-101 / MGT-136): one auth user must never hold a vendor identity next to a
// tenant/owner identity. app.b101_vendor_only enforces that only inside the B-101 LINE vendor sign-in; this file
// drives the OTHER writers the way the app does and asserts the same invariant. A failing subtest = a real gap.
// Local disposable DB only; synthetic data; no outbound.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
const origin = "http://127.0.0.1:43123", meta = { ua: "vendor-only-gap", ip: null }, previous = { ...process.env };
const CONSENT = "line.binding.v1";
const hex = () => randomBytes(32).toString("hex");
const sql = (q: string, values: unknown[] = []) => query(q, values);

async function staff(user: string, org: string): Promise<Session> {
  const sessionId = await withClient(c => insertTestAuthSession(c, user));
  return { userId: user, sessionId, orgId: org, liveOrgId: org, kind: "staff", role: "admin", environment: "live",
    locale: "zh-TW", calendar: "gregorian", leaseId: null, email: "synthetic@example.test", name: "Synthetic" };
}
async function flag(key: string, extra: Record<string, unknown> = {}) {
  await sql("INSERT INTO platform_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    [key, JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID, ORG2_ID], ...extra })]);
  await sql("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=ANY($1::uuid[])", [[ORG_ID, ORG2_ID], key]);
}
/** A case-collaboration vendor job (sharing approved) on a fresh vendor contact of `s.orgId`. */
async function vendorJob(s: Session) {
  const ticketId = randomUUID();
  await sql(`INSERT INTO maintenance_tickets(id,org_id,property_id,ticket_number,category,title,description,status)
    SELECT $1,$2,id,(SELECT coalesce(max(ticket_number),0)+1 FROM maintenance_tickets WHERE org_id=$2),'plumbing','VGAP vendor ticket','VGAP vendor description','open'
    FROM properties WHERE org_id=$2 AND archived_at IS NULL ORDER BY id LIMIT 1`, [ticketId, s.orgId]);
  __setVendorLinkKillSwitchForTests(true);
  try {
    const job = await dispatchVendor(s, ticketId, { vendorName: `VGAP-${randomUUID()}`, vendorPhone: "0912111222", vendorTrade: "plumbing", contactWindow: "Monday" }, origin);
    await approveVendorSharing(s, ticketId, job.jobId, { description: "VGAP approved repair", attachmentIds: [] });
    const contact = (await sql("SELECT vendor_contact_id FROM repair_vendor_jobs WHERE id=$1", [job.jobId])).rows[0].vendor_contact_id as string;
    return { jobId: job.jobId, ticketId, contact };
  } finally { __setVendorLinkKillSwitchForTests(false); }
}
/** The app's email vendor-account path: staff invite (POST /api/vendor-account-staff) then the user's claim (POST /api/vendor-account). */
async function emailVendorClaim(s: Session, contact: string, user: string, credential: string) {
  try {
    const invited = await inviteVendorAccount(s, contact, user);
    if (invited.status !== "invited" || !invited.invitation) return { claimed: false, why: `invite ${invited.status}` };
    const claimed = await claimVendorAccount(credential, invited.invitation);
    return { claimed: claimed.status === "claimed", why: `claim ${claimed.status}` };
  } catch (error) {
    return { claimed: false, why: `refused: ${String((error as Error).message ?? error)}` };
  }
}
const vendorOnly = async (user: string, org: string, contact: string) =>
  (await sql("SELECT app.b101_vendor_only($1,$2,$3) ok", [user, org, contact])).rows[0].ok as boolean;
const vendorAccounts = async (user: string) =>
  (await sql("SELECT org_id::text,contact_id::text FROM app.b026_vendor_accounts WHERE user_id=$1 ORDER BY org_id,contact_id", [user])).rows as { org_id: string; contact_id: string }[];
async function confirmed(user: string) {
  await sql("UPDATE auth.users SET email_confirmed_at=coalesce(email_confirmed_at,now()) WHERE id=$1", [user]);
}

test.before(async () => {
  clone = await cloneTestDatabase();
  process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  await resetAndSeed();
  process.env.DEMO_MODE = "false"; process.env.LINE_PLATFORM_ENABLED = "true"; process.env.BRAND_V2 = "false";
  for (const key of ["line_platform", "line_vendor_portal", "line_tenant_portal", "line_owner_portal", "vendor_link", "vendor_account", "vendor_line_match", "unit_line_invite"]) await flag(key);
  await sql(`UPDATE organizations SET feature_flags=feature_flags||'{"vendor_dispatch":true,"vendor_link":true}' WHERE id=ANY($1::uuid[])`, [[ORG_ID, ORG2_ID]]);
  for (const user of [USERS.tenant, USERS.owner]) await confirmed(user);
});
test.after(async () => {
  __setVendorLinkKillSwitchForTests(false);
  await clone?.cleanup();
  for (const key of ["DEMO_MODE", "ID_DOC_ENCRYPTION_KEY", "LINE_PLATFORM_ENABLED", "BRAND_V2"]) {
    if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
  }
});

test("vendor-only invariant outside B-101", async t => {
  const admin = await staff(USERS.admin, ORG_ID), coast = await staff(USERS.coastAdmin, ORG2_ID);
  const tenantCredential = await createSession(USERS.tenant, false, meta);
  const ownerCredential = await createSession(USERS.owner, false, meta);
  const tenantContact = (await sql("SELECT id::text FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant AND archived_at IS NULL ORDER BY id LIMIT 1", [ORG_ID, USERS.tenant])).rows[0].id as string;
  const ownerContact = (await sql("SELECT id::text FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_owner AND archived_at IS NULL ORDER BY id LIMIT 1", [ORG_ID, USERS.owner])).rows[0]?.id as string;
  assert.ok(tenantContact && ownerContact, "fixture: seeded tenant and owner contacts");
  // Cross-org vendor job: company B (ORG2) dispatches; the invitee is company A's (ORG_ID) tenant.
  const coastJob = await vendorJob(coast);
  /** RLS reads as the person (their single session) and as company B staff; plus vendor-side rows that must stay unreachable. */
  const measure = async () => {
    const asUser = await tx(USERS.tenant, async c => (await c.query(`SELECT
        (SELECT count(*)::int FROM leases) leases,
        (SELECT count(*)::int FROM lease_parties) parties,
        (SELECT count(*)::int FROM contacts WHERE is_tenant) tenant_contacts,
        (SELECT count(*)::int FROM contacts WHERE org_id=$1) org2_contacts,
        (SELECT count(*)::int FROM maintenance_tickets WHERE org_id=$1) org2_tickets,
        (SELECT count(*)::int FROM leases WHERE org_id=$1) org2_leases`, [ORG2_ID])).rows[0], { pin: false });
    const asCoast = await tx(USERS.coastAdmin, async c => (await c.query(`SELECT
        (SELECT count(*)::int FROM contacts WHERE user_id=$1) person_contacts,
        (SELECT count(*)::int FROM leases WHERE org_id=$2) org1_leases,
        (SELECT count(*)::int FROM contacts WHERE org_id=$2) org1_contacts`, [USERS.tenant, ORG_ID])).rows[0], { orgId: ORG2_ID });
    const vendorUser = await tx(USERS.tenant, async c => (await c.query(`SELECT
        (SELECT count(*)::int FROM maintenance_tickets WHERE id=$1) vendor_ticket,
        (SELECT count(*)::int FROM contacts WHERE id=$2) vendor_contact,
        (SELECT count(*)::int FROM repair_vendor_jobs WHERE org_id=$3) vendor_jobs`, [coastJob.ticketId, coastJob.contact, ORG2_ID])).rows[0], { pin: false });
    const coastTenant = await tx(USERS.coastAdmin, async c => (await c.query("SELECT count(*)::int n FROM contacts WHERE id=$1", [tenantContact])).rows[0].n as number, { orgId: ORG2_ID });
    return { asUser, asCoast, vendorSide: { ...vendorUser, coast_sees_org1_tenant: coastTenant } };
  };
  const baseline = await measure();

  await t.test("Path 1a: email vendor-account invite claimed by a TENANT", async () => {
    assert.equal(await vendorOnly(USERS.tenant, ORG2_ID, coastJob.contact), false, "fixture: B-101 would refuse this user");
    const r = await emailVendorClaim(coast, coastJob.contact, USERS.tenant, tenantCredential);
    const accounts = await vendorAccounts(USERS.tenant);
    t.diagnostic(`tenant claim: ${r.why}; vendor accounts now ${JSON.stringify(accounts)}`);
    assert.ok(!r.claimed && accounts.length === 0,
      `VGAP_EMAIL_VENDOR_INVITE_TENANT: a user with a tenant contact (${tenantContact}) claimed an ORG2 vendor account (${r.why}); ` +
      `b026_claim_vendor_account never runs b101_vendor_only`);
  });

  await t.test("Path 1b: email vendor-account invite claimed by an OWNER", async () => {
    const job = await vendorJob(admin);
    assert.equal(await vendorOnly(USERS.owner, ORG_ID, job.contact), false, "fixture: B-101 would refuse this user");
    const r = await emailVendorClaim(admin, job.contact, USERS.owner, ownerCredential);
    const accounts = await vendorAccounts(USERS.owner);
    t.diagnostic(`owner claim: ${r.why}; vendor accounts now ${JSON.stringify(accounts)}`);
    assert.ok(!r.claimed && accounts.length === 0,
      `VGAP_EMAIL_VENDOR_INVITE_OWNER: a user with an owner contact (${ownerContact}) claimed a vendor account (${r.why})`);
  });

  await t.test("Path 2: signed-in LINE bind as vendor (app.b033_link) on a tenant's LINE identity", async () => {
    const channel = (await sql("SELECT app.b033_selected_channel($1) id", [ORG_ID])).rows[0].id as string;
    assert.ok(channel, "fixture: ORG_ID has a selected LINE channel");
    const h = hex();
    await sql("DELETE FROM line_account_links WHERE contact_id=$1", [tenantContact]); // seeded legacy link would conflict
    const bindFlow = async (persona: "tenant" | "vendor", contact: string) => (await sql(`INSERT INTO app.b033_line_flows(flow_hash,kind,line_channel_id,persona,state_hash,nonce_hash,expires_at,org_id,contact_id,user_id,verified_hash,verified_at)
      VALUES($1,'bind',$2,$3,$1,$1,now()+interval '5 minutes',$4,$5,$6,$7,now()) RETURNING id`, [hex(), channel, persona, ORG_ID, contact, USERS.tenant, h])).rows[0].id as string;
    // The tenant binds LINE to their tenant contact (normal B-033 bind; same call as finishInviteLinkOn).
    const link = (f: string) => lineTransaction(c => c.query("SELECT app.b033_link($1,$2,$3,$4) id", [f, h, USERS.tenant, CONSENT]));
    const tenantLink = (await link(await bindFlow("tenant", tenantContact))).rows[0].id as string;
    assert.ok(tenantLink, "fixture: tenant LINE link");
    // The tenant also holds an ORG_ID vendor account (reached through Path 1; B-101 is the only other writer).
    const job = await vendorJob(admin);
    const claim = await emailVendorClaim(admin, job.contact, USERS.tenant, tenantCredential);
    if (!claim.claimed) { t.diagnostic(`Path 2 unreachable: vendor account claim ${claim.why}`); return; }
    // App precondition for POST /api/line/flows {purpose:'bind',persona:'vendor'} and acceptLineLink('bind'):
    const owner = (await sql("SELECT app.b033_contact_user($1,$2,'vendor') id", [ORG_ID, job.contact])).rows[0].id;
    assert.equal(owner, USERS.tenant, "fixture: createLineFlowOn/acceptLineLink bind check passes for persona vendor");
    let outcome = "linked", vendorLink: string | null = null;
    try { vendorLink = (await link(await bindFlow("vendor", job.contact))).rows[0].id as string; }
    catch (error) { outcome = `refused: ${String((error as Error).message ?? error)}`; }
    const rows = (await sql(`SELECT l.persona,l.contact_id::text,i.persona identity_persona FROM line_account_links l
      JOIN app.b033_line_identities i ON i.id=l.login_identity_id WHERE i.provider_user_hash=$1 AND l.status='linked' ORDER BY l.persona`, [h])).rows;
    t.diagnostic(`vendor bind: ${outcome}; links on one LINE identity: ${JSON.stringify(rows)}`);
    assert.ok(vendorLink === null && !rows.some(r => r.persona === "vendor"),
      `VGAP_B033_LINK_VENDOR_ON_TENANT: b033_link created vendor link ${vendorLink} on the same LINE identity/user as tenant link ${tenantLink}; ` +
      `b101_vendor_only never ran (now ${await vendorOnly(USERS.tenant, ORG_ID, job.contact)})`);
  });

  await t.test("Reverse: a vendor-only user accepts a tenant unit invite (acceptBindExisting → app.unit_line_accept)", async () => {
    const vendor = randomUUID();
    await sql("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())", [vendor, `vgap-${vendor}@example.test`]);
    const credential = await createSession(vendor, false, meta);
    const job = await vendorJob(admin);
    const claim = await emailVendorClaim(admin, job.contact, vendor, credential);
    assert.ok(claim.claimed, `fixture: vendor account for a fresh user (${claim.why})`);
    assert.equal(await vendorOnly(vendor, ORG_ID, job.contact), true, "fixture: the user is vendor-only before the invite");
    const { id: property } = (await sql("SELECT id::text FROM properties WHERE org_id=$1 AND archived_at IS NULL ORDER BY id LIMIT 1", [ORG_ID])).rows[0];
    const unit = (await sql("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,$3,'whole_unit') RETURNING id::text", [ORG_ID, property, `VGAP-${randomUUID().slice(0, 8)}`])).rows[0].id as string;
    const invite = await issueInvite(admin, unit);
    let outcome = "bound";
    try { await acceptBindExisting({ orgId: ORG_ID, unitId: unit, token: invite.token, userId: vendor }); }
    catch (error) { outcome = `refused: ${String((error as Error).message ?? error)}`; }
    const tenantRows = (await sql("SELECT count(*)::int n FROM contacts WHERE user_id=$1 AND is_tenant", [vendor])).rows[0].n as number;
    const bindings = (await sql("SELECT count(*)::int n FROM app.unit_bindings WHERE user_id=$1", [vendor])).rows[0].n as number;
    t.diagnostic(`vendor → tenant: ${outcome}; tenant contacts ${tenantRows}; unit bindings ${bindings}; vendor_only now ${await vendorOnly(vendor, ORG_ID, job.contact)}`);
    assert.ok(outcome !== "bound" && tenantRows === 0 && bindings === 0,
      `VGAP_VENDOR_TO_TENANT: vendor-only user ${vendor} gained ${tenantRows} tenant contact(s) and ${bindings} unit binding(s) via acceptBindExisting`);
  });

  await t.test("Exposure: what the tenant+vendor user's vendor credential opens", async () => {
    const accounts = await vendorAccounts(USERS.tenant);
    if (accounts.length === 0) { t.diagnostic("no mixed user exists (Path 1 refused); nothing crosses"); return; }
    // 1) The vendor side works with this credential.
    const history = await vendorAccountHistory(tenantCredential);
    const vendorJobs = history.jobs.map(j => j.jobId);
    // 2) The credential is ONE auth session; persona isolation is not enforced, so it is the tenant's session too.
    const sessionUser = (await sql("SELECT user_id::text FROM auth_sessions WHERE token_hash=$1", [createHash("sha256").update(tenantCredential).digest("hex")])).rows[0].user_id;
    const after = await measure();
    t.diagnostic(`vendor accounts ${JSON.stringify(accounts)}; vendor jobs via /vendor-account ${JSON.stringify(vendorJobs)}`);
    t.diagnostic(`same credential as user ${sessionUser} under RLS, before vendor claim: ${JSON.stringify(baseline.asUser)}; after: ${JSON.stringify(after.asUser)}`);
    t.diagnostic(`ORG2 staff under RLS about this person, before: ${JSON.stringify(baseline.asCoast)}; after: ${JSON.stringify(after.asCoast)}`);
    // Cross-org: the vendor account adds no other-company rows in either direction (seed: this user is ALSO an ORG2 tenant,
    // so absolute ORG2 counts are pre-existing and compared as a delta), and the vendor-side rows stay out of RLS reach.
    assert.deepEqual({ asUser: after.asUser, asCoast: after.asCoast }, { asUser: baseline.asUser, asCoast: baseline.asCoast },
      `VGAP_EXPOSURE cross-org delta: ${JSON.stringify({ baseline, after })}`);
    assert.deepEqual(after.vendorSide, { vendor_ticket: 0, vendor_contact: 0, vendor_jobs: 0, coast_sees_org1_tenant: 0 },
      `VGAP_EXPOSURE cross-org vendor rows: ${JSON.stringify(after.vendorSide)}`);
    const asUser = after.asUser;
    // Same-person: the vendor credential must not open tenant rows.
    assert.ok(sessionUser !== USERS.tenant || (asUser.leases === 0 && asUser.parties === 0 && asUser.tenant_contacts === 0),
      `VGAP_EXPOSURE same-person: the vendor credential (vendor jobs ${JSON.stringify(vendorJobs)}) is user ${sessionUser}'s session and reads ` +
      `${asUser.leases} lease(s), ${asUser.parties} lease_parties row(s), ${asUser.tenant_contacts} tenant contact(s) of that same person`);
  });
});
