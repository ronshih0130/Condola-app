// MGT-191-AC1 to AC3: which leases still need a step on 今天. Synthetic rows in a disposable clone.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { buildStoredConsent } from "./consent";
import { query, withClient } from "./db";
import { ORG_ID } from "./ids";
import { tenantPageInviteV3 } from "./invite-card";
import { insertTestAuthSession } from "./test-auth-session";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { inRequest } from "./test-request-cache";
import { readLeaseSteps } from "./today-lease-steps";
import { readTodayPage } from "./today-page-load";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, admin: Session;
const one = async (sql: string, values: unknown[]) => (await query<{ id: string }>(sql, values)).rows[0].id;
async function login(signedIn: boolean) {
  const id = randomUUID();
  await query(`INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,last_sign_in_at,role,aud)
    VALUES($1,$2,'{}',now(),CASE WHEN $3 THEN now() END,'authenticated','authenticated')`, [id, `${id}@example.invalid`, signedIn]);
  return id;
}
async function staff(role: NonNullable<Session["role"]>, orgId = ORG_ID): Promise<Session> {
  const userId = await login(true);
  await query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,$3,'active')", [orgId, userId, role]);
  return { userId, sessionId: await withClient(c => insertTestAuthSession(c, userId)), orgId, liveOrgId: orgId, environment: "live", email: "", name: "Fixture",
    locale: "zh-TW", calendar: "gregorian", leaseId: null, kind: "staff", role, consent: buildStoredConsent("reconsent") };
}
/** A lease gives its tenant a login before they join, so `joined` is about the sign-in, not the login. */
async function tenant(name: string, joined: boolean, orgId = ORG_ID) {
  const userId = await login(joined);
  return { userId, name, id: await one("INSERT INTO contacts(org_id,user_id,is_tenant,display_name) VALUES($1,$2,true,$3) RETURNING id::text", [orgId, userId, name]) };
}
async function room(orgId = ORG_ID) {
  const property = await one("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'信義路','TW','TWD','Asia/Taipei') RETURNING id::text", [orgId]);
  const unit = await one("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'2 樓','by_room') RETURNING id::text", [orgId, property]);
  return { property, unit, id: await one("INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,'A 室') RETURNING id::text", [orgId, unit]) };
}
type Room = Awaited<ReturnType<typeof room>>;
type Person = Awaited<ReturnType<typeof tenant>>;
async function lease(people: Person[], status = "pending_signature", esign = "not_sent", signedAt: string | null = null, at?: Room, orgId = ORG_ID) {
  const where = at ?? await room(orgId);
  const id = await one(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,signed_at,start_date,end_date,currency,rent_amount_minor,deposit_amount_minor)
    VALUES($1,$2,$3,$4,$5,$6,now()-$7::interval,current_date,current_date+365,'TWD',0,0) RETURNING id::text`, [orgId, where.property, where.unit, where.id, status, esign, signedAt]);
  for (const [i, person] of people.entries()) await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4)", [orgId, id, person.id, i ? "co_tenant" : "primary"]);
  return id;
}
const invite = (person: Person, at: { lease?: string; room?: string }, status = "pending", expires = "1 day") => one(`INSERT INTO invitations(org_id,kind,contact_id,lease_id,target_room_id,code_hash,status,expires_at,accepted_at,accepted_by,invited_by)
  VALUES($1,'tenant',$2,$3,$4,$5,$6::invitation_status,now()+$7::interval,CASE WHEN $6='accepted' THEN now() END,CASE WHEN $6='accepted' THEN $8::uuid END,$9) RETURNING id::text`,
  [ORG_ID, person.id, at.lease ?? null, at.room ?? null, randomUUID().replaceAll("-", "").repeat(2), status, expires, person.userId, admin.userId]);
const steps = async (session = admin) => { const read = await inRequest(() => readLeaseSteps(session)); return read.state === "ready" ? read.rows : read.state; };
/** The one row of a lease or a person: kind, name, and whether the invitation lapsed. */
async function step(of: { lease?: string; person?: string }) {
  const rows = await steps(); assert.ok(typeof rows !== "string");
  const mine = rows.filter(row => of.lease ? row.leaseId === of.lease : row.leaseId === null && row.contactId === of.person);
  assert.ok(mine.length <= 1, "one row per lease");
  return mine[0] ? [mine[0].kind, mine[0].name, mine[0].lapsed] : null;
}

test.before(async () => {
  clone = await cloneTestDatabase();
  await query(`UPDATE organizations SET feature_flags=feature_flags || '{"brand_v2":true,"brand_v3":true,"room_invite_v1":true,"esign":false}' WHERE id=$1`, [ORG_ID]);
  await query(`INSERT INTO platform_settings(key,value) VALUES('room_invite_v1',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [ORG_ID]);
  admin = await staff("admin");
});
test.after(async () => { await clone?.cleanup(); });

test("from the invitation to the signature: one row that changes with every step, and none after the last", async () => {
  const person = await tenant("陳怡君", false), id = await lease([person]);
  assert.deepEqual(await step({ lease: id }), ["invite", "陳怡君", false], "a login made with the lease is no invitation");
  const link = await invite(person, { lease: id });
  assert.deepEqual(await step({ lease: id }), ["join", "陳怡君", false]);
  await query("UPDATE invitations SET expires_at=now()-interval '1 minute' WHERE id=$1", [link]);
  assert.deepEqual(await step({ lease: id }), ["invite", "陳怡君", true], "an invitation nobody can use any more");
  await query("UPDATE auth.users SET last_sign_in_at=now() WHERE id=$1", [person.userId]);
  assert.deepEqual(await step({ lease: id }), ["sign", "陳怡君", false]);
  await query("UPDATE leases SET status='active',esign_status='fully_signed',signed_at=now() WHERE id=$1", [id]);
  assert.equal(await step({ lease: id }), null);
});

test("several tenants: first who was never invited, then who has not joined, and the main tenant when all are in", async () => {
  const main = await tenant("主租客", true), second = await tenant("第二位", false), third = await tenant("第三位", false), id = await lease([main, second, third]);
  await invite(second, { lease: id });
  assert.deepEqual(await step({ lease: id }), ["invite", "第三位", false]);
  await invite(third, { lease: id });
  assert.deepEqual(await step({ lease: id }), ["join", "第二位", false]);
  await query("UPDATE auth.users SET last_sign_in_at=now() WHERE id=ANY($1::uuid[])", [[second.userId, third.userId]]);
  assert.deepEqual(await step({ lease: id }), ["sign", "主租客", false]);
});

test("somebody who can't be invited again for now has no row, and holds back 簽約; another tenant's step stays", async () => {
  const gone = await tenant("不能再邀請", false), alone = await lease([gone]);
  const join = await one(`INSERT INTO app.plt77_contact_joins(org_id,contact_id,user_id,method,source,recorded_at,joined_at) VALUES($1,$2,$3,'line','invitation',now()-interval '2 days',now()-interval '2 days') RETURNING id::text`, [ORG_ID, gone.id, gone.userId]);
  await query(`INSERT INTO app.plt77_join_cancellations(org_id,contact_id,join_id,user_id,cancelled_by,reason,cancelled_at,request_id,left_kinds)
    VALUES($1,$2,$3,$4,$5,'加錯人',now()-interval '1 day',$6,ARRAY['message'])`, [ORG_ID, gone.id, join, gone.userId, admin.userId, randomUUID()]);
  assert.equal(await step({ lease: alone }), null);
  const joined = await tenant("已加入", true), late = await tenant("還沒邀請", false);
  assert.equal(await step({ lease: await lease([gone, joined]) }), null, "that lease can't be sent for signing yet");
  assert.deepEqual(await step({ lease: await lease([gone, late, joined]) }), ["invite", "還沒邀請", false]);
});

test("after signing, only the invitation rows stay, for 14 days; cancelled, imported and old active leases have none", async () => {
  const out = await tenant("未加入", false), asked = await tenant("已邀請", false), joined = await tenant("已加入", true);
  const recent = await lease([out], "active", "fully_signed", "13 days"), waiting = await lease([asked], "active", "fully_signed", "13 days");
  await invite(asked, { lease: waiting });
  assert.deepEqual(await step({ lease: recent }), ["invite", "未加入", false]); assert.deepEqual(await step({ lease: waiting }), ["join", "已邀請", false]);
  for (const [people, status, esign, signed] of [[[out], "active", "fully_signed", "15 days"], [[joined], "active", "fully_signed", "1 day"], [[out], "active", "imported", null],
    [[out], "active", "not_sent", null], [[out], "cancelled", "not_sent", null], [[out], "ended", "fully_signed", "1 day"]] as const)
    assert.equal(await step({ lease: await lease([...people], status, esign, signed) }), null, `${status} ${esign} ${signed}`);
  assert.deepEqual(await step({ lease: await lease([joined], "active", "not_sent", "20 days") }), ["sign", "已加入", false], "the paper contract was voided");
  // Recorded again after that: signed_at keeps the first day, the contract's own signatures have the new one.
  const again = await lease([out], "active", "fully_signed", "40 days");
  await query("INSERT INTO lease_signatures(org_id,lease_id,signer_role,contact_id,status,signed_at,document_sha256) VALUES($1,$2,'tenant',$3,'signed',now()-interval '30 days',$4)", [ORG_ID, again, out.id, "a".repeat(64)]);
  assert.equal(await step({ lease: again }), null);
  await query("UPDATE lease_signatures SET signed_at=now()-interval '1 day' WHERE lease_id=$1", [again]);
  assert.deepEqual(await step({ lease: again }), ["invite", "未加入", false]);
});

test("a tenant who joined a room: the row names the room, and a lease for them there answers it, also once it is cancelled", async () => {
  const at = await room(), person = await tenant("林先生", true);
  await invite(person, { room: at.id });
  assert.equal(await step({ person: person.id }), null, "invited to the room only");
  await query("UPDATE invitations SET status='accepted',accepted_at=now(),accepted_by=$2 WHERE contact_id=$1", [person.id, person.userId]);
  const rows = await steps(); assert.ok(typeof rows !== "string");
  const row = rows.find(x => x.contactId === person.id)!;
  assert.deepEqual([row.kind, row.targetId, row.place, row.room, row.leaseId], ["create", at.id, "信義路 2 樓 A 室", "A 室", null]);
  const id = await lease([person], "pending_signature", "not_sent", null, at);
  assert.equal(await step({ person: person.id }), null); assert.deepEqual(await step({ lease: id }), ["sign", "林先生", false]);
  await query("UPDATE leases SET status='cancelled' WHERE id=$1", [id]);
  assert.equal(await step({ lease: id }), null); assert.equal(await step({ person: person.id }), null);
  // Joined through the older LINE link of a room.
  const other = await room(), bound = await tenant("LINE 租客", true);
  await query("INSERT INTO app.unit_bindings(org_id,unit_id,room_id,contact_id,user_id,line_identity_hash,status) VALUES($1,$2,$3,$4,$5,$6,'pending')", [ORG_ID, other.unit, other.id, bound.id, bound.userId, randomUUID()]);
  assert.deepEqual(await step({ person: bound.id }), ["create", "LINE 租客", false]);
  await query("UPDATE organizations SET feature_flags=feature_flags || '{\"room_invite_v1\":false}' WHERE id=$1", [ORG_ID]);
  try { assert.equal(await step({ person: bound.id }), null, "without room invitations there is no such row"); assert.ok(Array.isArray(await steps())); }
  finally { await query("UPDATE organizations SET feature_flags=feature_flags || '{\"room_invite_v1\":true}' WHERE id=$1", [ORG_ID]); }
});

test("a room somebody has a lease for, and a tenant whose last lease ended after they joined, ask for no new lease", async () => {
  const at = await room(), first = await tenant("先簽的人", true), second = await tenant("另一位", true);
  for (const person of [first, second]) await query(`INSERT INTO invitations(org_id,kind,contact_id,target_room_id,code_hash,status,expires_at,accepted_at,accepted_by,invited_by)
    VALUES($1,'tenant',$2,$3,$4,'accepted',now()+interval '1 day',now()-interval '30 days',$5,$6)`, [ORG_ID, person.id, at.id, randomUUID().replaceAll("-", "").repeat(2), person.userId, admin.userId]);
  assert.deepEqual([await step({ person: first.id }), await step({ person: second.id })], [["create", "先簽的人", false], ["create", "另一位", false]]);
  const id = await lease([first], "active", "fully_signed", "20 days", at);
  assert.equal(await step({ person: second.id }), null, "the room is let");
  // The lease is older than the day they joined the room, and is over.
  await query("UPDATE leases SET status='ended',created_at=now()-interval '60 days',start_date=current_date-400,end_date=current_date-1 WHERE id=$1", [id]);
  assert.equal(await step({ person: first.id }), null, "a former tenant");
  assert.deepEqual(await step({ person: second.id }), ["create", "另一位", false]);
  // Changing rooms: their lease elsewhere ends after they joined here; this room still has none.
  await lease([second], "ended", "fully_signed", "300 days");
  assert.deepEqual(await step({ person: second.id }), ["create", "另一位", false]);
});

test("a tenant who joined a room whose present tenant has a recorded move-out day needs a lease; whoever still lives there doesn't", async () => {
  const at = await room(), living = await tenant("現住租客", true), coming = await tenant("下一位租客", true);
  for (const person of [living, coming]) await invite(person, { room: at.id }, "accepted");
  const id = await lease([living], "active", "fully_signed", "300 days", at);
  assert.equal(await step({ person: coming.id }), null, "no day is recorded");
  await query("UPDATE leases SET created_at=now()-interval '300 days',start_date='2025-01-01',moved_out_on='2032-06-30',end_date='2033-01-01' WHERE id=$1", [id]);
  assert.deepEqual(await step({ person: coming.id }), ["create", "下一位租客", false], "the day is recorded");
  assert.equal(await step({ person: living.id }), null);
  await query("UPDATE leases SET moved_out_on=NULL WHERE id=$1", [id]);
  assert.equal(await step({ person: coming.id }), null, "the day is removed again");
});

test("changing rooms inside one unit: a running lease for room A doesn't answer for room B, on 今天 and on the tenant's page", async () => {
  const a = await room(), mover = await tenant("換房的租客", true), page = () => inRequest(() => tenantPageInviteV3(admin, mover.id)).then(read => read?.targetId ?? null);
  const b = { ...a, id: await one("INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,'B 室') RETURNING id::text", [ORG_ID, a.unit]) };
  const old = await lease([mover], "active", "fully_signed", "300 days", a);
  await query("UPDATE leases SET created_at=now()-interval '300 days',start_date='2025-01-01',end_date='2033-01-01' WHERE id=$1", [old]);
  await invite(mover, { room: b.id }, "accepted");
  for (const day of [null, "2032-06-30"]) {
    await query("UPDATE leases SET moved_out_on=$2 WHERE id=$1", [old, day]);
    const rows = await steps(); assert.ok(typeof rows !== "string");
    assert.deepEqual(rows.filter(x => x.contactId === mover.id).map(x => [x.kind, x.targetId, x.room]), [["create", b.id, "B 室"]], `room B, move-out day of A: ${day}`);
    assert.equal(await page(), b.id);
  }
  // The room they leave, and a whole unit they leave: whoever still has a lease there is not the next tenant.
  await query("UPDATE invitations SET target_room_id=$2 WHERE contact_id=$1", [mover.id, a.id]);
  assert.equal(await step({ person: mover.id }), null); assert.equal(await page(), null);
  const whole = await one("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'3 樓','whole_unit') RETURNING id::text", [ORG_ID, a.property]);
  const flat = await one(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,moved_out_on,currency,rent_amount_minor)
    VALUES($1,$2,$3,$3,'active','imported','2025-01-01','2033-01-01','2032-06-30','TWD',0) RETURNING id::text`, [ORG_ID, a.property, whole]);
  await query("UPDATE leases SET created_at=now()-interval '300 days' WHERE id=$1", [flat]);
  await query("UPDATE invitations SET target_room_id=NULL,target_unit_id=$2 WHERE contact_id=$1", [mover.id, whole]);
  assert.deepEqual([await step({ person: mover.id }), await page()], [["create", mover.name, false], whole], "somebody else leaves the unit");
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, flat, mover.id]);
  assert.equal(await step({ person: mover.id }), null); assert.equal(await page(), null);
});

test("whether a tenant joined after their last lease ended goes by the property's own calendar, on 今天 and on the tenant's page", async () => {
  // 20:00 UTC on 10 November: still the 10th in Los Angeles, already the 11th in Taipei. The last lease ended on the 10th.
  for (const [zone, again] of [["America/Los_Angeles", false], ["Asia/Taipei", true]] as const) {
    const at = await room(), person = await tenant(`住過的人 ${zone}`, true);
    await query("UPDATE properties SET timezone=$2 WHERE id=$1", [at.property, zone]);
    const old = await lease([person], "ended", "fully_signed", "300 days", at);
    await query("UPDATE leases SET created_at='2025-11-01T00:00:00Z',start_date='2025-11-11',end_date='2026-11-10' WHERE id=$1", [old]);
    const link = await invite(person, { room: at.id }, "accepted");
    await query("UPDATE invitations SET created_at='2026-11-10T20:00:00Z',accepted_at='2026-11-10T20:00:00Z' WHERE id=$1", [link]);
    assert.deepEqual(await step({ person: person.id }), again ? ["create", person.name, false] : null, zone);
    const page = await inRequest(() => tenantPageInviteV3(admin, person.id));
    assert.deepEqual(page && [page.targetId, page.associationDate], again ? [at.id, "2026-11-11"] : null, zone);
  }
});

test("administrators and managers of this company only; the page's one read answers the same, without electronic signing too", async () => {
  const other = randomUUID();
  await query("INSERT INTO organizations(id,name,country_code,default_currency,feature_flags) VALUES($1,'別家公司','TW','TWD','{\"brand_v2\":true,\"brand_v3\":true}')", [other]);
  const theirs = await lease([await tenant("別家租客", true, other)], "pending_signature", "not_sent", null, undefined, other);
  const rows = await steps(); assert.ok(typeof rows !== "string"); assert.ok(rows.length > 3); assert.ok(!rows.some(row => row.leaseId === theirs));
  assert.deepEqual((await steps(await staff("admin", other)) as { leaseId: string }[]).map(row => row.leaseId), [theirs]);
  const manager = await staff("manager");
  assert.deepEqual(await steps(manager), rows);
  for (const session of [admin, manager]) {
    const page = await inRequest(() => readTodayPage(session));
    assert.deepEqual(page.leaseSteps, { state: "ready", rows }); assert.deepEqual(page.signings, { state: "off" });
  }
  for (const role of ["accountant", "maintenance"] as const) {
    const session = await staff(role);
    assert.equal(await steps(session), "off", role); assert.deepEqual((await inRequest(() => readTodayPage(session))).leaseSteps, { state: "off" }, role);
  }
  // The page's one read and the list on its own refuse the same people.
  const refusedBoth = async (session: Session, label: string) => {
    assert.equal(await steps(session), "off", label); assert.deepEqual((await inRequest(() => readTodayPage(session))).leaseSteps, { state: "off" }, label);
  };
  await refusedBoth({ ...manager, consent: null }, "without the current consent");
  // Who is paused is b056-pause's subject; here only that both readers ask.
  await query(`CREATE OR REPLACE FUNCTION app.b056_member_paused(p_org uuid, p_user uuid) RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp AS $$ BEGIN RETURN p_user='${manager.userId}'::uuid; END $$`);
  await refusedBoth(manager, "paused");
  await query(`CREATE OR REPLACE FUNCTION app.b056_member_paused(p_org uuid, p_user uuid) RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp AS $$ BEGIN RETURN false; END $$`);
  await query("UPDATE auth_sessions SET revoked_at=now() WHERE id=$1", [manager.sessionId]);
  assert.equal(await steps(manager).catch(() => "refused") instanceof Array, false, "a session that ended reads nothing");
});
