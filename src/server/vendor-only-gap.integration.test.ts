import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import { SESSION_COOKIE, createSession } from "./auth";
import { buildStoredConsent } from "./consent";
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

// Multi-role persona isolation, S-a2 acceptance (CoS ruling 2026-12-15: Ron wants multi-role, so one person MAY hold a
// vendor identity next to a tenant/owner identity; the fix is S-a2 persona isolation, not role exclusivity).
//
// 1. SETUPS (must pass today): the four ways one auth user becomes tenant/owner + vendor are ALLOWED.
//    VGAP_EMAIL_VENDOR_INVITE_TENANT / _OWNER, VGAP_B033_LINK_VENDOR_ON_TENANT, VGAP_VENDOR_TO_TENANT.
// 2. GUARD (must pass today): VGAP_EXPOSURE — the multi-role person leaks nothing across companies or to another person.
// 3. PENDING (VGAP_ISOLATION_*): a session minted for one persona must not read the same person's other-persona rows.
//    "Session" is modelled as the app does today: createSession(user, …, { hint: { role, orgId } }) writes the S-a2.4
//    app.session_contexts row (src/server/b041-session-context.ts pickMintContextOn/insertMintContextOn); the request
//    cookie (next/headers mock) makes tx() project it (db.ts projectSessionContext → app.session_id/context_revision),
//    which app.b041_session_context() reads. In SHADOW MODE no RLS helper or loader reads that yet, so these FAIL on
//    main. Pending convention as b027-denial-inventory's known gaps: a skip guarded by an env flag. Opt in with
//    VGAP_RUN_ISOLATION=1; the S-a2 enforcement PR sets ISOLATION_ENFORCED to true (or deletes the skip).
// Local disposable DB only; synthetic data; no outbound.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const ISOLATION_ENFORCED = process.env.VGAP_RUN_ISOLATION === "1";
const pending = { skip: ISOLATION_ENFORCED ? false : "S-a2 persona isolation not enforced yet; opt in with VGAP_RUN_ISOLATION=1" };
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let cookie = "";
mock.method(nextHeaders, "cookies", async () => ({ get(name: string) {
  if (name === SESSION_COOKIE) return cookie ? { value: cookie } : undefined;
  if (name === "condola_env") return { value: "live" };
  return undefined;
} }));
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
const vendorAccounts = async (user: string) =>
  (await sql("SELECT org_id::text,contact_id::text FROM app.b026_vendor_accounts WHERE user_id=$1 ORDER BY org_id,contact_id", [user])).rows as { org_id: string; contact_id: string }[];
/** A session minted for one persona/company, as sign-in does (S-a2.4 write path); asserts the context row was written. */
async function personaSession(user: string, role: "tenant" | "owner" | "vendor", orgId: string) {
  const token = await createSession(user, false, meta, { lineage: { method: "email" }, hint: { role, orgId } });
  const ctx = (await sql(`SELECT x.active_role,x.org_id::text FROM app.session_contexts x JOIN auth_sessions s ON s.id=x.session_id
    WHERE s.token_hash=encode(sha256(convert_to($1,'UTF8')),'hex') AND x.revoked_at IS NULL`, [token])).rows[0];
  assert.deepEqual(ctx, { active_role: role, org_id: orgId }, `fixture: ${role} session context minted`);
  return token;
}
/** RLS reads as `user` on the request carrying `token` (the /t and /o read path: tx() under authenticated). */
async function asSession<T>(token: string, user: string, fn: (c: import("pg").Client) => Promise<T>) {
  cookie = token;
  let failure: unknown;
  try {
    // tx() maps any in-transaction error to errors.generic; keep the real one so a fixture fault is not misread.
    const out = await tx(user, async c => {
      try {
        const projected = (await c.query("SELECT count(*)::int n FROM app.b041_session_context()")).rows[0].n;
        assert.equal(projected, 1, "fixture: the request projects its session context");
        return await fn(c);
      } catch (error) { failure = error; throw error; }
    }, { pin: false }).catch(error => { throw failure ?? error; });
    return out;
  } finally { cookie = ""; }
}
const TENANT_READS = `SELECT (SELECT count(*)::int FROM leases) leases, (SELECT count(*)::int FROM lease_parties) lease_parties,
  (SELECT count(*)::int FROM contacts WHERE is_tenant) tenant_contacts,
  (SELECT count(*)::int FROM maintenance_tickets t WHERE t.reported_by_contact_id IN (SELECT id FROM contacts WHERE user_id=auth.uid())) reported_tickets`;
const OWNER_READS = `SELECT (SELECT count(*)::int FROM leases) leases, (SELECT count(*)::int FROM property_owners) property_owners,
  (SELECT count(*)::int FROM contacts WHERE is_owner) owner_contacts, (SELECT count(*)::int FROM management_agreements) agreements`;
const zero = (r: Record<string, number>) => Object.values(r).every(n => n === 0);

// Shared state from the setups (tests run in file order, --test-concurrency=1).
const s = {} as {
  admin: Session; coast: Session; tenantContact: string; ownerContact: string;
  coastJob: { jobId: string; ticketId: string; contact: string }; ownerJob: { contact: string };
  vendorUser: string; vendorUserJob: { contact: string };
  baseline: Awaited<ReturnType<typeof measure>>;
};
/** RLS reads as the person and as company B staff; plus vendor-side rows that must stay out of RLS reach. */
async function measure() {
  const asUser = await tx(USERS.tenant, async c => (await c.query(`SELECT
      (SELECT count(*)::int FROM leases) leases, (SELECT count(*)::int FROM lease_parties) parties,
      (SELECT count(*)::int FROM contacts WHERE is_tenant) tenant_contacts, (SELECT count(*)::int FROM contacts WHERE org_id=$1) org2_contacts,
      (SELECT count(*)::int FROM maintenance_tickets WHERE org_id=$1) org2_tickets, (SELECT count(*)::int FROM leases WHERE org_id=$1) org2_leases`, [ORG2_ID])).rows[0], { pin: false });
  const asCoast = await tx(USERS.coastAdmin, async c => (await c.query(`SELECT
      (SELECT count(*)::int FROM contacts WHERE user_id=$1) person_contacts, (SELECT count(*)::int FROM leases WHERE org_id=$2) org1_leases,
      (SELECT count(*)::int FROM contacts WHERE org_id=$2) org1_contacts`, [USERS.tenant, ORG_ID])).rows[0], { orgId: ORG2_ID });
  const vendorSide = await tx(USERS.tenant, async c => (await c.query(`SELECT
      (SELECT count(*)::int FROM maintenance_tickets WHERE id=$1) vendor_ticket, (SELECT count(*)::int FROM contacts WHERE id=$2) vendor_contact,
      (SELECT count(*)::int FROM repair_vendor_jobs WHERE org_id=$3) vendor_jobs`, [s.coastJob.ticketId, s.coastJob.contact, ORG2_ID])).rows[0], { pin: false });
  const coastSeesTenant = await tx(USERS.coastAdmin, async c => (await c.query("SELECT count(*)::int n FROM contacts WHERE id=$1", [s.tenantContact])).rows[0].n as number, { orgId: ORG2_ID });
  // Another person (tenant2, same company A) must see none of the multi-role person's vendor side.
  const otherPerson = await tx(USERS.tenant2, async c => (await c.query(`SELECT
      (SELECT count(*)::int FROM contacts WHERE id=ANY($1::uuid[])) their_contacts, (SELECT count(*)::int FROM repair_vendor_jobs) vendor_jobs`,
    [[s.tenantContact, s.coastJob.contact]])).rows[0], { pin: false });
  return { asUser, asCoast, vendorSide: { ...vendorSide, coast_sees_org1_tenant: coastSeesTenant }, otherPerson };
}

test.before(async () => {
  clone = await cloneTestDatabase();
  process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  await resetAndSeed();
  process.env.DEMO_MODE = "false"; process.env.LINE_PLATFORM_ENABLED = "true"; process.env.BRAND_V2 = "false";
  for (const key of ["line_platform", "line_vendor_portal", "line_tenant_portal", "line_owner_portal", "vendor_link", "vendor_account", "vendor_line_match", "unit_line_invite"]) await flag(key);
  await sql(`UPDATE organizations SET feature_flags=feature_flags||'{"vendor_dispatch":true,"vendor_link":true}' WHERE id=ANY($1::uuid[])`, [[ORG_ID, ORG2_ID]]);
  for (const user of [USERS.tenant, USERS.owner]) await sql("UPDATE auth.users SET email_confirmed_at=coalesce(email_confirmed_at,now()) WHERE id=$1", [user]);
  s.admin = await staff(USERS.admin, ORG_ID); s.coast = await staff(USERS.coastAdmin, ORG2_ID);
  s.tenantContact = (await sql("SELECT id::text FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant AND archived_at IS NULL ORDER BY id LIMIT 1", [ORG_ID, USERS.tenant])).rows[0].id;
  s.ownerContact = (await sql("SELECT id::text FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_owner AND archived_at IS NULL ORDER BY id LIMIT 1", [ORG_ID, USERS.owner])).rows[0]?.id;
  assert.ok(s.tenantContact && s.ownerContact, "fixture: seeded tenant and owner contacts");
  s.coastJob = await vendorJob(s.coast); // company B dispatches; the person is company A's tenant
  s.baseline = await measure();
});
test.after(async () => {
  __setVendorLinkKillSwitchForTests(false);
  await clone?.cleanup();
  for (const key of ["DEMO_MODE", "ID_DOC_ENCRYPTION_KEY", "LINE_PLATFORM_ENABLED", "BRAND_V2"]) {
    if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
  }
});

// ---- 1. Allowed multi-role setups (pass today) ----
test("setup: email vendor-account invite claimed by a TENANT (cross-company)", async () => {
  const r = await emailVendorClaim(s.coast, s.coastJob.contact, USERS.tenant, await createSession(USERS.tenant, false, meta));
  assert.ok(r.claimed, `VGAP_EMAIL_VENDOR_INVITE_TENANT: multi-role setup must be allowed (${r.why})`);
});
test("setup: email vendor-account invite claimed by an OWNER (same company)", async () => {
  s.ownerJob = await vendorJob(s.admin);
  const r = await emailVendorClaim(s.admin, s.ownerJob.contact, USERS.owner, await createSession(USERS.owner, false, meta));
  assert.ok(r.claimed, `VGAP_EMAIL_VENDOR_INVITE_OWNER: multi-role setup must be allowed (${r.why})`);
});
test("setup: signed-in LINE bind as vendor (app.b033_link) on the tenant's LINE identity", async () => {
  const channel = (await sql("SELECT app.b033_selected_channel($1) id", [ORG_ID])).rows[0].id as string;
  assert.ok(channel, "fixture: ORG_ID has a selected LINE channel");
  const h = hex();
  await sql("DELETE FROM line_account_links WHERE contact_id=$1", [s.tenantContact]); // seeded legacy link would conflict
  // Crafted verified bind flows (no LINE token can be minted here), linked through the app's own lineTransaction as finishInviteLinkOn does.
  const bindFlow = async (persona: "tenant" | "vendor", contact: string) => (await sql(`INSERT INTO app.b033_line_flows(flow_hash,kind,line_channel_id,persona,state_hash,nonce_hash,expires_at,org_id,contact_id,user_id,verified_hash,verified_at)
    VALUES($1,'bind',$2,$3,$1,$1,now()+interval '5 minutes',$4,$5,$6,$7,now()) RETURNING id`, [hex(), channel, persona, ORG_ID, contact, USERS.tenant, h])).rows[0].id as string;
  const link = async (f: string) => (await lineTransaction(c => c.query("SELECT app.b033_link($1,$2,$3,$4) id", [f, h, USERS.tenant, CONSENT]))).rows[0].id as string;
  assert.ok(await link(await bindFlow("tenant", s.tenantContact)), "fixture: tenant LINE link");
  const job = await vendorJob(s.admin);
  const claim = await emailVendorClaim(s.admin, job.contact, USERS.tenant, await createSession(USERS.tenant, false, meta));
  assert.ok(claim.claimed, `fixture: company A vendor account (${claim.why})`);
  let vendorLink: string | null = null, why = "linked";
  try { vendorLink = await link(await bindFlow("vendor", job.contact)); } catch (error) { why = String((error as Error).message ?? error); }
  assert.ok(vendorLink, `VGAP_B033_LINK_VENDOR_ON_TENANT: multi-role LINE bind must be allowed (${why})`);
});
test("setup: a vendor-only user accepts a tenant unit invite (acceptBindExisting → app.unit_line_accept)", async () => {
  s.vendorUser = randomUUID();
  await sql("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())", [s.vendorUser, `vgap-${s.vendorUser}@example.test`]);
  const consent = buildStoredConsent("portal"); // a real vendor has accepted current terms (b041_session_context requires it)
  await sql("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)",
    [s.vendorUser, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  s.vendorUserJob = await vendorJob(s.admin);
  const claim = await emailVendorClaim(s.admin, s.vendorUserJob.contact, s.vendorUser, await createSession(s.vendorUser, false, meta));
  assert.ok(claim.claimed, `fixture: vendor account for a fresh user (${claim.why})`);
  const { id: property } = (await sql("SELECT id::text FROM properties WHERE org_id=$1 AND archived_at IS NULL ORDER BY id LIMIT 1", [ORG_ID])).rows[0];
  const unit = (await sql("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,$3,'whole_unit') RETURNING id::text", [ORG_ID, property, `VGAP-${randomUUID().slice(0, 8)}`])).rows[0].id as string;
  const invite = await issueInvite(s.admin, unit);
  let why = "bound";
  try { await acceptBindExisting({ orgId: ORG_ID, unitId: unit, token: invite.token, userId: s.vendorUser }); } catch (error) { why = String((error as Error).message ?? error); }
  const tenantRows = (await sql("SELECT count(*)::int n FROM contacts WHERE user_id=$1 AND is_tenant", [s.vendorUser])).rows[0].n as number;
  assert.ok(why === "bound" && tenantRows === 1, `VGAP_VENDOR_TO_TENANT: vendor → tenant must be allowed (${why}; tenant contacts ${tenantRows})`);
});

// ---- 2. Live guard (passes today): nothing crosses companies or people ----
test("guard: the multi-role person leaks nothing cross-company or to another person", async t => {
  assert.equal((await vendorAccounts(USERS.tenant)).length, 2, "fixture: the tenant holds company A and B vendor accounts");
  const after = await measure();
  t.diagnostic(`before vendor accounts: ${JSON.stringify(s.baseline)}; after: ${JSON.stringify(after)}`);
  // Seed: this person is ALSO a company-B tenant, so absolute company-B counts are pre-existing; compare as a delta.
  assert.deepEqual({ asUser: after.asUser, asCoast: after.asCoast, otherPerson: after.otherPerson },
    { asUser: s.baseline.asUser, asCoast: s.baseline.asCoast, otherPerson: s.baseline.otherPerson },
    `VGAP_EXPOSURE cross-org/cross-person delta: ${JSON.stringify({ baseline: s.baseline, after })}`);
  assert.deepEqual(after.vendorSide, { vendor_ticket: 0, vendor_contact: 0, vendor_jobs: 0, coast_sees_org1_tenant: 0 },
    `VGAP_EXPOSURE vendor rows out of RLS reach: ${JSON.stringify(after.vendorSide)}`);
  assert.deepEqual(after.otherPerson, { their_contacts: 0, vendor_jobs: 0 }, `VGAP_EXPOSURE another person: ${JSON.stringify(after.otherPerson)}`);
});

// ---- 3. Pending S-a2 isolation invariants (FAIL on main; skipped unless VGAP_RUN_ISOLATION=1) ----
// S-a2 hook (RLS): app.my_contact_ids / is_my_contact / is_lease_tenant / is_property_owner (and the policies built on
// them) must scope to app.b041_session_context().active_role + org_id, so a vendor context sees no tenant/owner rows.
test("VGAP_ISOLATION_VENDOR_READS_TENANT: a vendor session cannot read that person's tenant rows", pending, async () => {
  const token = await personaSession(USERS.tenant, "vendor", ORG2_ID);
  const rows = await asSession(token, USERS.tenant, async c => (await c.query(TENANT_READS)).rows[0]);
  assert.ok(zero(rows), `VGAP_ISOLATION_VENDOR_READS_TENANT: vendor-context session reads ${JSON.stringify(rows)}`);
});
test("VGAP_ISOLATION_VENDOR_READS_TENANT_UNIT: the vendor → tenant user's vendor session cannot read the new tenant contact", pending, async () => {
  const token = await personaSession(s.vendorUser, "vendor", ORG_ID);
  const rows = await asSession(token, s.vendorUser, async c => (await c.query(TENANT_READS)).rows[0]);
  // app.unit_bindings is service_role-only (no authenticated read path today); the tenant contact is its RLS-visible half.
  assert.ok(zero(rows), `VGAP_ISOLATION_VENDOR_READS_TENANT_UNIT: vendor-context session reads ${JSON.stringify(rows)}`);
});
test("VGAP_ISOLATION_VENDOR_READS_OWNER: a vendor session cannot read that person's owner rows", pending, async () => {
  const token = await personaSession(USERS.owner, "vendor", ORG_ID);
  const rows = await asSession(token, USERS.owner, async c => (await c.query(OWNER_READS)).rows[0]);
  assert.ok(zero(rows), `VGAP_ISOLATION_VENDOR_READS_OWNER: vendor-context session reads ${JSON.stringify(rows)}`);
});
// Only the loader's own refusal (app.b026_account_actor: errors.forbidden / 42501) satisfies the invariant;
// connection, SQL or programming errors must fail the test.
function refused(error: unknown) {
  const e = error as { code?: string; message?: string };
  return e?.code === "42501" && e.message === "errors.forbidden";
}
// S-a2 hook (loader): app.b026_account_actor (used by the /vendor-account loader app.b026_vendor_account_history, claim and
// sync) must require the bearer's session_contexts row to be active_role='vendor' (b041_bearer_projection → b041_session_context).
test("VGAP_ISOLATION_TENANT_READS_VENDOR: a tenant session cannot read that person's vendor side", pending, async () => {
  const token = await personaSession(USERS.tenant, "tenant", ORG_ID);
  let view: unknown = "refused";
  try { view = await vendorAccountHistory(token); } catch (error) { if (!refused(error)) throw error; }
  const leaked = typeof view === "object" && view !== null && ((view as { settings: unknown[] }).settings.length > 0 || (view as { jobs: unknown[] }).jobs.length > 0);
  assert.ok(!leaked, `VGAP_ISOLATION_TENANT_READS_VENDOR: tenant-context session opens the vendor account loader: ${JSON.stringify(view)}`);
});
test("VGAP_ISOLATION_OWNER_READS_VENDOR: an owner session cannot read that person's vendor side", pending, async () => {
  const token = await personaSession(USERS.owner, "owner", ORG_ID);
  let view: unknown = "refused";
  try { view = await vendorAccountHistory(token); } catch (error) { if (!refused(error)) throw error; }
  const leaked = typeof view === "object" && view !== null && ((view as { settings: unknown[] }).settings.length > 0 || (view as { jobs: unknown[] }).jobs.length > 0);
  assert.ok(!leaked, `VGAP_ISOLATION_OWNER_READS_VENDOR: owner-context session opens the vendor account loader: ${JSON.stringify(view)}`);
});
