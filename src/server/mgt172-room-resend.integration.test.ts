/** MGT-174-AC2 / MGT-172: disposable DB only; no transport is invoked. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { query, tx } from "./db";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { portalResendControl } from "./portal-resend";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>;
const scope = { orgId: ORG_ID, environment: "live" as const };
const session: Session = { userId: USERS.admin, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", kind: "staff", role: "admin", sessionId: randomUUID(), email: "", name: "", locale: "en", calendar: "gregorian", leaseId: null };

async function flags(room = true, cotenant = false) {
  for (const [key, enabled] of [["INVITE_RESEND_RESULTS", true], ["room_invite_v1", room]] as const) {
    await query("UPDATE platform_settings SET value=$2::jsonb WHERE key=$1", [key, JSON.stringify({ enabled, allowed_org_ids: [ORG_ID, ORG2_ID] })]);
  }
  await query("UPDATE organizations SET feature_flags=feature_flags||$1::jsonb WHERE id IN ($2,$3)",
    [JSON.stringify({ INVITE_RESEND_RESULTS: true, room_invite_v1: room, cotenant_portal_invite: cotenant }), ORG_ID, ORG2_ID]);
}
async function target(byRoom = true) {
  const property = randomUUID(), unit = randomUUID(), room = byRoom ? randomUUID() : null;
  await query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'Synthetic resend','TW','TWD','Asia/Taipei')", [property, ORG_ID]);
  await query("INSERT INTO units(id,org_id,property_id,label,rental_mode) VALUES($1,$2,$3,'U',$4)", [unit, ORG_ID, property, byRoom ? "by_room" : "whole_unit"]);
  if (room) await query("INSERT INTO rooms(id,org_id,unit_id,label,room_type) VALUES($1,$2,$3,'R','suite')", [room, ORG_ID, unit]);
  return { property, unit, room, targetId: room ?? unit };
}
async function lease(space: Awaited<ReturnType<typeof target>>) {
  const id = randomUUID();
  await query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,target_room_id,status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,$5,$6,'active','2027-01-01','2027-12-31','TWD',100000)`,
    [id, ORG_ID, space.property, space.unit, space.room ? null : space.unit, space.room]);
  return id;
}
async function invite(space: Awaited<ReturnType<typeof target>>, leaseId: string | null = null, role?: "primary" | "co_tenant") {
  const contactId = randomUUID(), sourceId = randomUUID();
  await query("INSERT INTO contacts(id,org_id,display_name,is_tenant) VALUES($1,$2,'Synthetic tenant',true)", [contactId, ORG_ID]);
  if (leaseId && role) await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4)", [ORG_ID, leaseId, contactId, role]);
  await query(`INSERT INTO invitations(id,org_id,kind,contact_id,lease_id,target_room_id,target_unit_id,email,code_hash)
    VALUES($1,$2,'tenant',$3,$4,$5,$6,'synthetic@example.invalid',$7)`,
    [sourceId, ORG_ID, contactId, leaseId, leaseId ? null : space.room, leaseId || space.room ? null : space.unit, randomUUID()]);
  return { ...space, contactId, sourceId, requestId: randomUUID() };
}
type Claim = { status: string; claimed: boolean; deadline_at: Date | null };
async function claim(input: { sourceId: string; requestId: string }, actor: string = USERS.admin, orgId = ORG_ID, activeOrg = ORG_ID) {
  return (await tx(actor, c => c.query<Claim>("SELECT * FROM app.b005_resend_claim($1,$2,$3,30000)", [orgId, input.sourceId, input.requestId]), { ...scope, orgId: activeOrg })).rows[0];
}
async function noClaim(input: { sourceId: string; requestId: string }, actor?: string, orgId?: string, activeOrg?: string) {
  assert.deepEqual(await claim(input, actor, orgId, activeOrg), { status: "unavailable", claimed: false, deadline_at: null });
  assert.equal((await query("SELECT count(*)::int AS n FROM app.b005_resend_requests WHERE source_id=$1", [input.sourceId])).rows[0].n, 0);
}

test.before(async () => { clone = await cloneTestDatabase(); });
test.beforeEach(async () => { await flags(); });
test.after(async () => { await clone?.cleanup(); });

test("MGT-174-AC2 room and whole-unit claims reserve once, replay and settle", async () => {
  for (const byRoom of [true, false]) {
    const input = await invite(await target(byRoom));
    assert.equal((await portalResendControl(session, input.contactId, "tenant", undefined, input.targetId))?.id, input.sourceId);
    assert.equal(await portalResendControl(session, input.contactId, "tenant", undefined, randomUUID()), null);
    assert.equal(await portalResendControl(session, input.contactId, "tenant"), null);
    const first = await claim(input);
    assert.equal(first.status, "processing");
    assert.equal(first.claimed, true);
    assert.ok(first.deadline_at);
    assert.deepEqual(await claim(input), { ...first, claimed: false });
    assert.equal((await claim({ ...input, requestId: randomUUID() })).status, "conflict");
    const result = await tx(USERS.admin, c => c.query("SELECT app.b005_resend_settle($1,$2,'captured') AS status", [ORG_ID, input.requestId]), scope);
    assert.equal(result.rows[0].status, "captured");
    assert.deepEqual(await claim(input), { ...first, status: "captured", claimed: false });
    assert.equal((await query("SELECT count(*)::int AS n FROM app.b005_resend_requests WHERE source_id=$1", [input.sourceId])).rows[0].n, 1);
  }
});

test("MGT-174-AC2 room target participates in the persisted digest", async () => {
  const input = await invite(await target());
  assert.equal((await claim(input)).claimed, true);
  const other = await target();
  await query("UPDATE invitations SET target_room_id=$2 WHERE id=$1", [input.sourceId, other.room]);
  assert.equal((await claim(input)).status, "conflict");
});

test("MGT-174-AC2 whole-unit target participates in the persisted digest", async () => {
  const input = await invite(await target(false));
  assert.equal((await claim(input)).claimed, true);
  const other = await target(false);
  await query("UPDATE invitations SET target_unit_id=$2 WHERE id=$1", [input.sourceId, other.unit]);
  assert.equal((await claim(input)).status, "conflict");
});

test("MGT-174-AC2 org and role boundaries", async () => {
  const input = await invite(await target());
  await noClaim(input, USERS.coastAdmin, ORG2_ID, ORG2_ID);
  await noClaim(input, USERS.admin, ORG_ID, ORG2_ID);
  for (const actor of [USERS.accountant, USERS.maintenance, USERS.tenant]) await noClaim(input, actor);
  const acl = await query(`SELECT has_function_privilege('anon','app.b005_resend_claim(uuid,uuid,uuid,integer)','EXECUTE') AS anon,
    has_function_privilege('service_role','app.b005_resend_claim(uuid,uuid,uuid,integer)','EXECUTE') AS service,
    has_function_privilege('authenticated','app.b005_resend_claim(uuid,uuid,uuid,integer)','EXECUTE') AS authenticated`);
  assert.deepEqual(acl.rows[0], { anon: false, service: false, authenticated: true });
});

test("MGT-174-AC2 room flag, ancestry, contact and occupancy eligibility", async () => {
  const off = await invite(await target());
  await flags(false);
  await noClaim(off);
  assert.equal(await portalResendControl(session, off.contactId, "tenant", undefined, off.targetId), null);
  await flags();
  for (const [table, field, byRoom] of [["rooms", "room", true], ["units", "unit", false], ["properties", "property", true], ["contacts", "contactId", true]] as const) {
    const input = await invite(await target(byRoom));
    await query(`UPDATE ${table} SET archived_at=clock_timestamp() WHERE id=$1`, [input[field]]);
    await noClaim(input);
  }
  for (const byRoom of [true, false]) {
    const input = await invite(await target(byRoom));
    await lease(input);
    await noClaim(input);
  }
});

test("MGT-174-AC2 room occupancy is scoped to the target room", async () => {
  const space = await target(), sibling = randomUUID();
  await query("INSERT INTO rooms(id,org_id,unit_id,label,room_type) VALUES($1,$2,$3,'R2','suite')", [sibling, ORG_ID, space.unit]);
  await lease({ ...space, room: sibling, targetId: sibling });
  const vacant = await invite(space);
  assert.equal((await claim(vacant)).claimed, true);
  const occupied = await invite(space);
  await lease(space);
  await noClaim(occupied);
});

test("MGT-174-AC2 ended, terminated and cancelled leases do not block pre-lease claims", async () => {
  for (const byRoom of [true, false]) {
    for (const status of ["ended", "terminated", "cancelled"] as const) {
      const input = await invite(await target(byRoom));
      const leaseId = await lease(input);
      await query("UPDATE leases SET status=$2, terminated_on=$3 WHERE id=$1", [leaseId, status, status === "terminated" ? "2027-06-01" : null]);
      assert.equal((await claim(input)).claimed, true, status);
    }
  }
});

test("MGT-174-AC2 rental mode changes invalidate pre-lease claims", async () => {
  for (const byRoom of [true, false]) {
    const input = await invite(await target(byRoom));
    await query("UPDATE units SET rental_mode=$2 WHERE id=$1", [input.unit, byRoom ? "whole_unit" : "by_room"]);
    await noClaim(input);
  }
});

test("MGT-174-AC2 non-tenant contacts cannot claim room invitations", async () => {
  const input = await invite(await target());
  await query("UPDATE contacts SET is_tenant=false WHERE id=$1", [input.contactId]);
  await noClaim(input);
});

test("MGT-174-AC2 manager may claim a room invitation in their active org", async () => {
  const input = await invite(await target());
  await noClaim(input, USERS.coastAdmin, ORG_ID, ORG_ID);
  const result = await claim(input, USERS.manager, ORG_ID, ORG_ID);
  assert.equal(result.status, "processing");
  assert.equal(result.claimed, true);
});

test("MGT-174-AC2 lease primary/co-tenant eligibility and original digest are unchanged", async () => {
  const space = await target(false), leaseId = await lease(space);
  const primary = await invite(space, leaseId, "primary");
  const co = await invite(space, leaseId, "co_tenant");
  const nonParty = await invite(space, leaseId);
  await flags(false);
  assert.equal((await claim(primary)).claimed, true);
  await noClaim(co);
  await noClaim(nonParty);
  const digest = await query(`SELECT r.payload_digest=encode(sha256(convert_to(jsonb_build_array(i.kind,i.contact_id,i.lease_id,
    i.email,i.phone_e164,i.code_hash,i.expires_at)::text,'UTF8')),'hex') AS unchanged
    FROM app.b005_resend_requests r JOIN invitations i ON i.id=r.source_id WHERE r.request_id=$1`, [primary.requestId]);
  assert.equal(digest.rows[0].unchanged, true);
  await flags(false, true);
  assert.equal((await claim(co)).claimed, true);
  assert.equal((await claim(primary)).claimed, false);
  await noClaim(nonParty);
});
