// B-005 S2a (Ron PR-075, PR-077; MGT-158-AC18; MGT-160-AC1…AC4): co-tenant portal invites through the one invite
// writer and the mock resend claim, the resend "used" reader, and the 3.0 invite card reader, on a disposable DB.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { query, tx } from "./db";
import { FlowError } from "./errors";
import { ORG2_ID, ORG_ID, USERS } from "./ids";
import { inviteCardV3, leaseInviteCardsV3, tenantPageInviteV3 } from "./invite-card";
import { issuePortalInvite } from "./portal-invite";
import { resendPortalInvite } from "./portal-resend";
import { resetAndSeed } from "./seed";
import type { Session } from "./types";

disposableGuard();
function disposableGuard() {
  if (process.env.CONDOLA_RLS_DISPOSABLE !== "YES") throw new Error("CONDOLA_RLS_DISPOSABLE=YES is required");
}
const origin = "http://127.0.0.1:43123";
function staff(userId: string, role: Session["role"], orgId = ORG_ID): Session {
  return {
    userId, sessionId: "b005-s2a", email: "staff@example.com", name: "Staff", kind: "staff", role,
    orgId, liveOrgId: orgId, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null,
  };
}
const admin = () => staff(USERS.admin, "admin");

let lease: string;
let foreignLease: string;
async function party(role: "co_tenant" | "occupant" | "guarantor", options: { archived?: boolean; email?: string | null; phone?: string | null; org?: string; lease?: string } = {}) {
  const org = options.org ?? ORG_ID;
  const contact = (await query<{ id: string }>(
    `INSERT INTO contacts (org_id, is_tenant, display_name, email, phone_e164, locale, archived_at)
     VALUES ($1, true, $2, $3, $4, 'zh-TW', CASE WHEN $5 THEN now() END) RETURNING id::text`,
    [org, `S2a ${role} ${randomUUID().slice(0, 6)}`, options.email === undefined ? `s2a-${randomUUID().slice(0, 8)}@local.test` : options.email,
      options.phone ?? null, options.archived === true],
  )).rows[0].id;
  await query(`INSERT INTO lease_parties (org_id, lease_id, contact_id, role) VALUES ($1, $2, $3, $4::lease_party_role)`,
    [org, options.lease ?? lease, contact, role]);
  return contact;
}
async function issue(contactId: string, session = admin(), leaseId = lease, rotate = false) {
  return issuePortalInvite(session, { kind: "tenant", contactId, leaseId, pageId: leaseId, rotate }, origin);
}
async function errorOf(run: () => Promise<unknown>) {
  try { await run(); return "ok"; } catch (error) { return error instanceof FlowError ? error.message : String(error); }
}
async function pendingId(contactId: string) {
  return (await query<{ id: string }>(`SELECT id::text FROM invitations WHERE contact_id = $1 AND status = 'pending' ORDER BY created_at DESC LIMIT 1`, [contactId])).rows[0]?.id;
}
/** An invitation inserted directly (not through the writer), so resend proofs never depend on the writer's rule. */
async function rawInvite(contactId: string, org = ORG_ID, leaseId = lease) {
  const id = randomUUID();
  await query(`INSERT INTO invitations (id, org_id, kind, contact_id, lease_id, email, code_hash, status, expires_at, invited_by)
    VALUES ($1, $2, 'tenant', $3, $4, 's2a@local.test', $5, 'pending', now() + interval '1 day', $6)`,
    [id, org, contactId, leaseId, randomUUID().replace(/-/g, "").padEnd(64, "0"), org === ORG_ID ? USERS.admin : USERS.coastAdmin]);
  return id;
}
async function resendOn(on = true) {
  await query(`UPDATE platform_settings SET value = $1 WHERE key = 'INVITE_RESEND_RESULTS'`,
    [JSON.stringify({ enabled: on, allowed_org_ids: [ORG_ID] })]);
  await query(`UPDATE organizations SET feature_flags = coalesce(feature_flags, '{}'::jsonb) || jsonb_build_object('INVITE_RESEND_RESULTS', $2::boolean) WHERE id = $1`, [ORG_ID, on]);
}
async function resend(sourceId: string, session = admin()) {
  return (await resendPortalInvite(session, { sourceId, requestId: randomUUID() })).status;
}

test.before(async () => {
  await resetAndSeed();
  // #324: existing co-tenant-positive cases are explicit ON in this disposable fixture only.
  await query(`UPDATE organizations SET feature_flags=feature_flags || '{"cotenant_portal_invite":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("External HTTP forbidden in B-005 S2a tests"); };
  test.after(() => { globalThis.fetch = originalFetch; });
  lease = (await query<{ lease_id: string }>(
    `SELECT lp.lease_id::text FROM lease_parties lp JOIN contacts c ON c.id = lp.contact_id
      WHERE c.org_id = $1 AND c.user_id = $2 AND lp.role = 'primary' LIMIT 1`, [ORG_ID, USERS.tenant])).rows[0].lease_id;
  foreignLease = (await query<{ id: string }>(`SELECT id::text FROM leases WHERE org_id = $1 LIMIT 1`, [ORG2_ID])).rows[0].id;
});

test("MGT-158-AC18 / PR-075 issue: a co_tenant gets a link (base refused it as portalMismatch)", async () => {
  const contact = await party("co_tenant");
  const issued = await issue(contact);
  assert.equal(issued.activated, false);
  if (issued.activated) return;
  assert.match(issued.url, /\/accept\//);
  assert.ok(await pendingId(contact));
});

test("MGT-158-AC18 issue denials: occupant, guarantor, archived co_tenant, a foreign org's co_tenant", async () => {
  assert.equal(await errorOf(async () => issue(await party("occupant"))), "errors.portalMismatch");
  assert.equal(await errorOf(async () => issue(await party("guarantor"))), "errors.portalMismatch");
  assert.equal(await errorOf(async () => issue(await party("co_tenant", { archived: true }))), "errors.notFound");
  const foreign = await party("co_tenant", { org: ORG2_ID, lease: foreignLease });
  assert.equal(await errorOf(() => issue(foreign, admin(), foreignLease)), "errors.notFound");
  assert.equal(await errorOf(() => issue(foreign)), "errors.notFound");
});

test("MGT-158-AC18 resend claim: a co_tenant invitation is captured once, then conflict (base answered unavailable)", async () => {
  await resendOn();
  try {
    const contact = await party("co_tenant");
    const id = await rawInvite(contact);
    assert.equal(await resend(id), "captured");
    assert.equal(await resend(id), "conflict");
  } finally { await resendOn(false); }
});

test("MGT-158-AC18 resend denials: occupant, guarantor, archived, foreign org", async () => {
  await resendOn();
  try {
    assert.equal(await resend(await rawInvite(await party("occupant"))), "unavailable");
    assert.equal(await resend(await rawInvite(await party("guarantor"))), "unavailable");
    assert.equal(await resend(await rawInvite(await party("co_tenant", { archived: true }))), "unavailable");
    const foreign = await party("co_tenant", { org: ORG2_ID, lease: foreignLease });
    assert.equal(await resend(await rawInvite(foreign, ORG2_ID, foreignLease)), "unavailable");
  } finally { await resendOn(false); }
});

async function used(session: Session, source: string, pin: string | null = session.orgId) {
  return tx(session.userId, async (client) => {
    if (pin === null) await client.query(`SELECT set_config('app.active_org_id', '', true)`);
    else if (pin !== session.orgId) await client.query(`SELECT set_config('app.active_org_id', $1, true)`, [pin]);
    return (await client.query<{ used: boolean }>(`SELECT app.b005_resend_used($1, $2) AS used`, [session.orgId, source])).rows[0].used;
  }, { orgId: session.orgId, environment: "live" });
}

test("MGT-160-AC4 app.b005_resend_used: true only for the caller's org, admin/manager, flag ON and a non-rejected request", async () => {
  await resendOn();
  try {
    const id = await rawInvite(await party("co_tenant"));
    assert.equal(await used(admin(), id), false, "no request yet");
    assert.equal(await resend(id), "captured");
    assert.equal(await used(admin(), id), true);
    assert.equal(await used(staff(USERS.manager, "manager"), id), true);
    assert.equal(await used(staff(USERS.accountant, "accountant"), id), false, "accountant");
    assert.equal(await used(admin(), id, null), false, "missing active-org pin");
    assert.equal(await used(admin(), id, ORG2_ID), false, "mismatched pin");
    assert.equal(await used(staff(USERS.coastAdmin, "admin", ORG2_ID), id), false, "foreign org");
    await resendOn(false);
    assert.equal(await used(admin(), id), false, "flag OFF");
    await resendOn();
    const rejected = await rawInvite(await party("co_tenant"));
    const outcome = await resendPortalInvite(admin(), { sourceId: rejected, requestId: randomUUID() }, { transport: async () => "rejected" });
    assert.equal(outcome.status, "rejected");
    assert.equal(await used(admin(), rejected), false, "only rejected history");
    const nobody = (await query<{ used: boolean }>(`SELECT app.b005_resend_used($1, $2) AS used`, [ORG_ID, id])).rows[0].used;
    assert.equal(nobody, false, "no auth.uid()");
  } finally { await resendOn(false); }
  const grants = (await query<{ grantee: string }>(
    `SELECT grantee FROM information_schema.routine_privileges WHERE routine_schema = 'app' AND routine_name = 'b005_resend_used' ORDER BY grantee`)).rows.map(r => r.grantee);
  assert.ok(grants.includes("authenticated"));
  for (const role of ["PUBLIC", "anon", "service_role"]) assert.equal(grants.includes(role), false, role);
});

async function cardOf(contactId: string, leaseId = lease, session = admin()) {
  const cards = await leaseInviteCardsV3(session, leaseId);
  return cards === null ? null : cards.find((card) => card.contactId === contactId)?.data ?? "absent";
}

test("MGT-160-AC1…AC4, AC8 lease card reader: none → pending (email first / phone) → used → regenerated", async () => {
  const contact = await party("co_tenant", { email: "chen@gmail.com", phone: "+886912345678" });
  assert.deepEqual(await cardOf(contact), { state: "none" });
  assert.deepEqual((await tenantPageInviteV3(admin(),contact,lease))?.data,{state:"none"});
  await issue(contact);
  const pending = await cardOf(contact);
  assert.ok(pending !== null && pending !== "absent" && pending.state === "pending");
  assert.deepEqual((await tenantPageInviteV3(admin(),contact,lease))?.data,pending,"MGT-174 same invitation");
  assert.equal(pending.to, "c***@gmail.com", "email first when both exist (MGT-160-AC8)");
  assert.equal(pending.channel, "email");
  assert.match(pending.sentAt, /^\d\d\/\d\d \d\d:\d\d$/);
  assert.equal(pending.resend, null, "INVITE_RESEND_RESULTS OFF");
  const phoneOnly = await party("co_tenant", { email: null, phone: "+886912345678" });
  await issue(phoneOnly);
  const phone = await cardOf(phoneOnly);
  assert.ok(phone !== null && phone !== "absent" && phone.state === "pending" && phone.channel === "phone" && phone.to === "09**-***-678");
  await resendOn();
  try {
    const before = await cardOf(contact);
    assert.ok(before !== null && before !== "absent" && before.state === "pending" && before.resend?.used === false);
    assert.equal(await resend(pending.inviteId), "captured");
    const after = await cardOf(contact);
    assert.ok(after !== null && after !== "absent" && after.state === "pending" && after.resend?.used === true);
    assert.deepEqual((await tenantPageInviteV3(admin(),contact,lease))?.data,after,"MGT-174 same durable resend usage");
    await issue(contact, admin(), lease, true);
    const rotated = await cardOf(contact);
    assert.ok(rotated !== null && rotated !== "absent" && rotated.state === "pending" && rotated.inviteId !== pending.inviteId && rotated.resend?.used === false,
      "a regenerated invitation can be resent once again");
  } finally { await resendOn(false); }
});

test("MGT-160-AC7 lease card list: primary first, co-tenants in party order; joined, occupant, guarantor, archived get no card", async () => {
  const primary = (await query<{ id: string }>(`SELECT id::text FROM contacts WHERE org_id = $1 AND user_id = $2`, [ORG_ID, USERS.tenant])).rows[0].id;
  await query(`UPDATE invitations SET status = 'revoked' WHERE contact_id = $1 AND status = 'pending'`, [primary]);
  assert.equal(await cardOf(primary), "absent", "a joined primary has no card");
  const first = await party("co_tenant"), second = await party("co_tenant");
  const occupant = await party("occupant"), guarantor = await party("guarantor"), archived = await party("co_tenant", { archived: true });
  await rawInvite(primary);
  const ids = (await leaseInviteCardsV3(admin(), lease))!.map((card) => card.contactId);
  assert.equal(ids[0], primary, "primary first (a ready login with a pending invitation still has a card)");
  assert.ok(ids.indexOf(first) > 0 && ids.indexOf(first) < ids.indexOf(second), "co-tenants in party order");
  for (const absent of [occupant, guarantor, archived]) assert.equal(ids.includes(absent), false);
  const cards = (await leaseInviteCardsV3(admin(), lease))!;
  assert.equal(cards.find((card) => card.contactId === primary)?.role, "primary");
  assert.equal(cards.find((card) => card.contactId === first)?.role, "co_tenant");
  await query(`UPDATE invitations SET status = 'revoked' WHERE contact_id = $1 AND status = 'pending'`, [primary]);
});

test("MGT-160-AC9 elsewhere: a pending invitation for another lease or role yields the line data only, never revoked", async () => {
  const contact = await party("co_tenant");
  await issue(contact);
  const other = (await query<{ id: string }>(`SELECT id::text FROM leases WHERE org_id = $1 AND id <> $2 ORDER BY id LIMIT 1`, [ORG_ID, lease])).rows[0].id;
  await query(`INSERT INTO lease_parties (org_id, lease_id, contact_id, role) VALUES ($1, $2, $3, 'co_tenant')`, [ORG_ID, other, contact]);
  const elsewhere = await cardOf(contact, other);
  assert.ok(elsewhere !== null && elsewhere !== "absent" && elsewhere.state === "elsewhere");
  assert.equal(elsewhere.role, "tenant");
  assert.equal(elsewhere.href, `/m/leases/${lease}`);
  assert.ok(elsewhere.place.length > 0);
  assert.ok(await pendingId(contact), "the other invitation stays pending");
  // An owner who is also a not-joined tenant with a pending owner invitation.
  await query(`UPDATE contacts SET is_owner = true WHERE id = $1`, [contact]);
  assert.deepEqual(await inviteCardV3(admin(), { kind: "owner", contactId: contact }),
    { state: "elsewhere", role: "tenant", place: elsewhere.place, href: `/m/leases/${lease}` });
});

test("MGT-160 lease card denials: accountant and maintenance get null; a foreign org's lease lists nothing", async () => {
  const contact = await party("co_tenant");
  assert.equal(await leaseInviteCardsV3(staff(USERS.accountant, "accountant"), lease), null);
  assert.equal(await leaseInviteCardsV3(staff(USERS.maintenance, "maintenance"), lease), null);
  const foreign = await party("co_tenant", { org: ORG2_ID, lease: foreignLease });
  const listed = await leaseInviteCardsV3(admin(), foreignLease);
  assert.equal(listed?.length, 0);
  assert.equal((listed ?? []).some((card) => card.contactId === foreign), false);
  assert.equal(await inviteCardV3(admin(), { kind: "owner", contactId: contact }), null, "a tenant contact is not an owner");
});

test("MGT-160-AC1 owner card reader: the seeded owner without a pending invitation is joined; a new owner is none", async () => {
  const owner = (await query<{ id: string }>(
    `INSERT INTO contacts (org_id, is_owner, display_name, email, locale) VALUES ($1, true, 'S2a owner', 'owner-s2a@local.test', 'zh-TW') RETURNING id::text`, [ORG_ID])).rows[0].id;
  assert.deepEqual(await inviteCardV3(admin(), { kind: "owner", contactId: owner }), { state: "none" });
  await issuePortalInvite(admin(), { kind: "owner", contactId: owner, pageId: owner }, origin);
  const card = await inviteCardV3(staff(USERS.manager, "manager"), { kind: "owner", contactId: owner });
  assert.equal(card?.state === "pending" && card.to, "o***@local.test");
});

test("#324 explicit OFF/missing/malformed opt-in leaves synthetic co-tenant issue and resend write-free", async () => {
  for (const flag of [false, null, "true"]) {
    await query(`UPDATE organizations SET feature_flags=(feature_flags-'cotenant_portal_invite')
      || jsonb_strip_nulls(jsonb_build_object('cotenant_portal_invite',$2::jsonb)) WHERE id=$1`,
      [ORG_ID, JSON.stringify(flag)]);
    try {
      const contact = await party("co_tenant");
      const auditBefore = (await query<{ n: string }>("SELECT count(*)::text n FROM audit_log WHERE org_id=$1", [ORG_ID])).rows[0].n;
      assert.equal(await errorOf(() => issue(contact)), "errors.portalMismatch");
      assert.equal(await pendingId(contact), undefined);
      assert.equal((await query<{ n: string }>("SELECT count(*)::text n FROM audit_log WHERE org_id=$1", [ORG_ID])).rows[0].n, auditBefore);
      const source = await rawInvite(contact);
      await resendOn();
      assert.equal(await resend(source), "unavailable");
      assert.equal((await query<{ n: string }>("SELECT count(*)::text n FROM app.b005_resend_requests WHERE source_id=$1", [source])).rows[0].n, "0");
    } finally {
      await resendOn(false);
      await query(`UPDATE organizations SET feature_flags=feature_flags || '{"cotenant_portal_invite":true}'::jsonb WHERE id=$1`, [ORG_ID]);
    }
  }
});

test("an invitation that ran out is told apart from a person nobody has invited", async () => {
  const card = async (contact: string) => (await leaseInviteCardsV3(admin(), lease))!.find((item) => item.contactId === contact)!.data;
  const never = await party("co_tenant"), late = await party("co_tenant");
  assert.deepEqual(await card(never), { state: "none" });
  const invitation = await rawInvite(late);
  assert.equal((await card(late)).state, "pending");
  await query(`UPDATE invitations SET created_at = now() - interval '9 days', expires_at = now() - interval '1 minute' WHERE id = $1`, [invitation]);
  assert.deepEqual(await card(late), { state: "none", lapsed: true });
  assert.deepEqual(await card(never), { state: "none" }, "nobody else's card changes");
  await issue(late);
  assert.equal((await card(late)).state, "pending", "a new invitation stands before the old one");
});
