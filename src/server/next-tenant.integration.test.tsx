// MGT-191 with MGT-202-AC5b: once the present lease has a recorded move-out day, past or ahead, the next tenant can be invited to the room and
// get a lease, and learns nothing about the present tenant. The real writers, readers and pages in a disposable database, synthetic data only.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import React from "react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { prerenderToNodeStream } from "react-dom/static";
import { allowTestMail, newTestMailbox } from "../../tests/mail-env";
import AcceptPage from "../app/accept/[token]/page";
import TenantHistoryPage from "../app/t/history/page";
import TenantLeasePage from "../app/t/lease/page";
import TenantMessagesPage from "../app/t/messages/page";
import TenantNotificationsPage from "../app/t/notifications/page";
import TenantHomePage from "../app/t/page";
import TenantPayPage from "../app/t/pay/page";
import TenantRepairPage from "../app/t/repair/page";
import { mgt202 } from "../i18n/lanes/brand-v3-mgt202";
import { ENV_COOKIE, ORG_COOKIE, SESSION_COOKIE } from "../lib/cookie-names";
import { mgt178Parts, Mgt178RoomView } from "../components/v3/m/properties/room-page";
import { readMgt178Model } from "../components/v3/m/properties/room-host";
import { RoomV4 } from "../components/v4/room";
import { asApiRole } from "./esign/line-source-guard.test";
import { setup, staff, web } from "./b005-s2b-test-fixture";
import { actionRecordMoveOut } from "./b002-move-out-actions";
import { governCustomRole } from "./b017-custom-role-governance";
import { prepareInvitationMail } from "./b129-invitation-mail";
import { buildStoredConsent } from "./consent";
import { query, svc, withClient } from "./db";
import { createLease } from "./domain";
import { createLeaseFromForm } from "./lease-form";
import { ORG2_ID, ORG_ID } from "./ids";
import { tenantPageInviteV3 } from "./invite-card";
import { readMgt178Space } from "./mgt178-room";
import { readNextTenant } from "./next-tenant";
import { hashInviteToken, issuePortalInvite } from "./portal-invite";
import { vacantRooms } from "./queries";
import { readRoomInviteState } from "./room-invite";
import { resetAndSeed } from "./seed";
import { sessionTokenHash } from "./session";
import { insertTestAuthSession } from "./test-auth-session";
import { inRequest } from "./test-request-cache";
import { readLeaseSteps } from "./today-lease-steps";
import type { Session } from "./types";

const origin = "https://staging.condola.app", PRESENT = "現住租客甲", CO = "現住租客乙", PLACE = "合成物件信義";
const jar = new Map<string, string>(), runtime = globalThis as typeof globalThis & { React?: typeof React }, previousReact = runtime.React;
let cleanup: (() => Promise<void>) | undefined, today: string;
const one = async <T extends Record<string, unknown> = { id: string }>(sql: string, values: unknown[] = []) => (await query<T>(sql, values)).rows[0];
const days = (day: string, by: number) => new Date(Date.parse(`${day}T00:00:00Z`) + by * 86_400_000).toISOString().slice(0, 10);
const refused = (key: string) => (error: unknown) => error instanceof Error && "key" in error && error.key === key;

test.before(async () => {
  cleanup = await setup(); runtime.React = React;
  staff.consent = buildStoredConsent("reconsent");
  mock.method(nextHeaders, "cookies", async () => ({ get: (key: string) => jar.has(key) ? { name: key, value: jar.get(key)! } : undefined, set: () => {}, delete: () => {}, has: (key: string) => jar.has(key), getAll: () => [] }) as never);
  mock.method(nextHeaders, "headers", async () => new Headers() as never);
  await query(`INSERT INTO platform_settings(key,value) VALUES('room_invite_v1',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [{ enabled: true, allowed_org_ids: [ORG_ID, ORG2_ID] }]);
  await query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true,"room_invite_v1":true,"esign":false}' WHERE id=ANY($1::uuid[])`, [[ORG_ID, ORG2_ID]]);
  today = (await one<{ d: string }>("SELECT (now() AT TIME ZONE 'Asia/Taipei')::date::text AS d")).d;
});
// The homes made here share one name; the next file in this database starts from the seed.
test.after(async () => { mock.restoreAll(); runtime.React = previousReact; await cleanup?.(); await resetAndSeed(); });

type Home = { property: string; unit: string; id: string; kind: "room" | "whole_unit" };
async function home(kind: Home["kind"] = "room"): Promise<Home> {
  const property = (await one("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text", [ORG_ID, PLACE])).id;
  const unit = (await one("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'5F',$3) RETURNING id::text", [ORG_ID, property, kind === "room" ? "by_room" : "whole_unit"])).id;
  return { property, unit, kind, id: kind === "room" ? (await one("INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,'A 室') RETURNING id::text", [ORG_ID, unit])).id : unit };
}
/** Two people who live there; the first joined through the room's older LINE link, which still names the room. */
async function present(at: Home, day: string | null = null) {
  const lease = (await one(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,target_room_id,status,esign_status,start_date,end_date,moved_out_on,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,$5,'active','imported','2023-02-17','2033-02-16',$6,'TWD',1234500) RETURNING id::text`, [ORG_ID, at.property, at.unit, at.kind === "room" ? null : at.unit, at.kind === "room" ? at.id : null, day])).id;
  const people: string[] = [];
  for (const [name, role] of [[PRESENT, "primary"], [CO, "co_tenant"]]) {
    const user = randomUUID();
    await query("INSERT INTO auth.users(id,email,role,aud,last_sign_in_at) VALUES($1,$2,'authenticated','authenticated',now())", [user, `${user}@example.invalid`]);
    const contact = (await one("INSERT INTO contacts(org_id,user_id,is_tenant,display_name) VALUES($1,$2,true,$3) RETURNING id::text", [ORG_ID, user, name])).id;
    await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4::lease_party_role)", [ORG_ID, lease, contact, role]);
    if (!people.length) await query("INSERT INTO app.unit_bindings(org_id,unit_id,room_id,contact_id,user_id,line_identity_hash,status) VALUES($1,$2,$3,$4,$5,$6,'pending')",
      [ORG_ID, at.unit, at.kind === "room" ? at.id : null, contact, user, randomUUID()]);
    people.push(contact);
  }
  return { lease, people };
}
const record = (lease: string, day: string | null) => query("UPDATE leases SET moved_out_on=$2 WHERE id=$1", [lease, day]);
async function invite(at: Home, name = "下一位租客", session: Session = staff) {
  const email = newTestMailbox();
  const issued = await issuePortalInvite(session, { kind: "tenant", contactId: "", pageId: at.id, targetId: at.id, roomContact: { name, phone: `+8869${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`, email } }, origin);
  assert.equal(issued.activated, false); if (issued.activated) throw new Error("pending expected");
  return { token: issued.token, contact: issued.contactId, email, kind: "tenant" as const, lease: "", id: (await one("SELECT id::text FROM invitations WHERE contact_id=$1", [issued.contactId])).id };
}
async function rows(session: Session = staff) { const read = await inRequest(() => readLeaseSteps(session)); return read.state === "ready" ? read.rows : []; }
const row = async (contact: string) => { const own = (await rows()).filter(x => x.contactId === contact); assert.ok(own.length <= 1); return own[0] ? [own[0].kind, own[0].targetId] : null; };
const next = (at: Home, session: Session = staff) => inRequest(() => readNextTenant(session, at.id));
const model = async (at: Home) => { const space = await readMgt178Space(staff, at.kind, at.id); assert.ok(space); const read = await readMgt178Model(staff, space); assert.ok(read); return read; };
const lease = (at: Home, contact: string, start: string) => createLease(staff, { roomId: at.id, tenantContactId: contact, tenantName: "", tenantPhone: "", tenantEmail: "", lineUserId: "", startDate: start, endDate: days(start, 364),
  rentMajor: 9000, depositMonths: 2, depositReason: "", dueDay: 5, splitMethod: "even", periodStart: start, periodEnd: days(start, 29), billTotalMajor: null, usageKwh: null, rateMajor: null, rateSource: "fixed_rate", overrideReason: "", subUsages: [], idempotencyKey: randomUUID() });

for (const kind of ["room", "whole_unit"] as const) for (const [label, by] of [["passed", -9], ["ahead", 40]] as const) {
  test(`${kind}, the day has ${label === "passed" ? "passed" : "not come yet"}: invite, join, 今天's 「建立租約」, and a lease from the next day`, async t => {
    allowTestMail(t);
    const at = await home(kind), now = await present(at), day = days(today, by);
    // Without a recorded day everything stays as it was.
    await assert.rejects(invite(at), refused("errors.portalMismatch"));
    assert.equal(await next(at), null); assert.equal("next" in await model(at), false);
    await record(now.lease, day);
    assert.deepEqual((await next(at))?.people, [], "nobody invited yet, and the present tenants are not the next ones");
    const sent = await invite(at);
    assert.deepEqual((await next(at))?.people.map(p => [p.contactId, p.name, p.state]), [[sent.contact, "下一位租客", "pending"]]);
    assert.equal(await row(sent.contact), null, "nobody has joined");
    const waiting = await inRequest(() => tenantPageInviteV3(staff, sent.contact));
    assert.deepEqual([waiting?.targetId, waiting?.data.state, waiting?.data.state === "pending" && waiting.data.resend], [at.id, "pending", null]);
    assert.equal((await web(sent)).ok, true);
    assert.deepEqual(await row(sent.contact), ["create", at.id]);
    assert.deepEqual((await inRequest(() => tenantPageInviteV3(staff, sent.contact)))?.data, { state: "joined" });
    const page = await model(at);
    assert.deepEqual(page.next?.people.map(p => [p.contactId, p.state]), [[sent.contact, "joined"]]);
    // MGT-231-AC4, MGT-202-AC5c: from the day after the move-out the room's row is free, and 「前一位租客」 leads to that lease.
    assert.deepEqual([mgt178Parts(page, "zh-TW").row?.leaseId, page.former?.leaseId], label === "passed" ? [null, now.lease] : [now.lease, undefined], "the row shows the present lease until the move-out day has passed");
    assert.ok(!mgt178Parts(page, "zh-TW").row?.inviteAvailable, "one 「邀請租客」 on the page at most");
    for (const contact of now.people) {
      assert.equal(await row(contact), null, "no new lease is asked for whoever still lives there");
      assert.equal(await inRequest(() => tenantPageInviteV3(staff, contact)), null);
    }
    // The button's address: the form lists the room, takes the person and makes the lease from the day after.
    assert.ok((await vacantRooms(staff)).some(room => room.id === at.id));
    assert.ok((await readRoomInviteState(staff, at.id))?.some(person => person.contactId === sent.contact));
    await lease(at, sent.contact, days(day, 1));
    assert.deepEqual(await row(sent.contact), ["sign", null], "their lease is made, the next step is its signing"); assert.equal(await next(at), null);
    await assert.rejects(invite(at, "第三位"), refused("errors.portalMismatch"));
  });
}

for (const by of [-9, 40]) test(`a paper lease for somebody nobody invited, from the room's own link: the form takes it from the day after a day ${by < 0 ? "that has passed" : "ahead"}`, async () => {
  const at = await home(), day = days(today, by); await present(at, day);
  assert.deepEqual((await next(at))?.people, []);
  // As the form posts it when it was opened with the room only: 「新租客」 and no contact.
  const post = (start: string) => { const form = new FormData(); for (const [key, value] of Object.entries({ roomId: at.id, tenantMode: "new", tenantName: "紙本租客", tenantPhone: "0912345678", tenantPhoneCountry: "+886",
    startDate: start, months: "12", rent: "9000", depositMonths: "2", dueDay: "5", splitMethod: "even", idempotencyKey: randomUUID() })) form.set(key, value); return createLeaseFromForm(staff, form); };
  await assert.rejects(post(day), "the move-out day still belongs to the present tenant");
  const made = await post(days(day, 1));
  assert.equal((await one<{ start: string }>("SELECT start_date::text AS start FROM leases WHERE id=$1 AND target_room_id=$2", [made.leaseId, at.id])).start, days(day, 1));
  assert.equal(await next(at), null);
});

test("the day is removed after the invitation was sent: the link still works, no lease is asked for, and all is back with a new day", async t => {
  allowTestMail(t);
  const at = await home(), now = await present(at, days(today, 20)), sent = await invite(at);
  await record(now.lease, null);
  assert.equal(await next(at), null); assert.equal("next" in await model(at), false);
  await assert.rejects(invite(at, "另一位"), refused("errors.portalMismatch"));
  assert.equal((await web(sent)).ok, true, "the person invited sees no refusal");
  assert.equal(await row(sent.contact), null); assert.equal(await inRequest(() => tenantPageInviteV3(staff, sent.contact)), null);
  await assert.rejects(lease(at, sent.contact, days(today, 21)));
  await record(now.lease, days(today, 30));
  assert.deepEqual(await row(sent.contact), ["create", at.id]);
  assert.deepEqual((await next(at))?.people.map(p => p.state), ["joined"]);
});

test("a tenant who lived there before isn't the next one, and a draft for somebody else still keeps the room", async t => {
  allowTestMail(t);
  const at = await home(), old = await present(at, days(today, -400));
  await query("UPDATE leases SET status='ended',end_date=$2 WHERE id=$1", [old.lease, days(today, -400)]);
  await query("UPDATE app.unit_bindings SET bound_at=now()-interval '900 days' WHERE unit_id=$1", [at.unit]);
  const user = (await one<{ user_id: string }>("SELECT user_id::text FROM contacts WHERE id=$1", [old.people[1]])).user_id;
  await query(`INSERT INTO invitations(org_id,kind,contact_id,target_room_id,code_hash,status,expires_at,created_at,accepted_at,accepted_by,invited_by)
    VALUES($1,'tenant',$2,$3,$4,'accepted',now(),now()-interval '900 days',now()-interval '900 days',$5,$6)`, [ORG_ID, old.people[1], at.id, randomUUID().replaceAll("-", "").repeat(2), user, staff.userId]);
  await query("UPDATE leases SET created_at=now()-interval '800 days' WHERE id=$1", [old.lease]);
  await query("INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,moved_out_on,currency,rent_amount_minor) VALUES($1,$2,$3,$4,'active','imported',$5,'2033-01-01',$6,'TWD',1)",
    [ORG_ID, at.property, at.unit, at.id, days(today, -300), days(today, 10)]);
  assert.deepEqual((await next(at))?.people, []);
  await query("INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$4,'draft',$5,'2034-01-01','TWD',1)", [ORG_ID, at.property, at.unit, at.id, days(today, 11)]);
  assert.equal(await next(at), null);
  await assert.rejects(invite(at), refused("errors.portalMismatch"));
});

test("a housemate who isn't on the lease and somebody invited 900 days ago are listed, and another person can still be invited", async t => {
  allowTestMail(t);
  const at = await home(), now = await present(at, days(today, 12)), user = randomUUID();
  await query("INSERT INTO auth.users(id,email,role,aud,last_sign_in_at) VALUES($1,$2,'authenticated','authenticated',now())", [user, `${user}@example.invalid`]);
  const mate = (await one("INSERT INTO contacts(org_id,user_id,is_tenant,display_name) VALUES($1,$2,true,'一起住的人') RETURNING id::text", [ORG_ID, user])).id;
  await query("INSERT INTO app.unit_bindings(org_id,unit_id,room_id,contact_id,user_id,line_identity_hash,status) VALUES($1,$2,$3,$4,$5,$6,'pending')", [ORG_ID, at.unit, at.id, mate, user, randomUUID()]);
  const old = await invite(at, "很久以前的人"); assert.equal((await web(old)).ok, true);
  await query("UPDATE invitations SET created_at=now()-interval '900 days',accepted_at=now()-interval '900 days' WHERE id=$1", [old.id]);
  const people = async () => (await next(at))!.people.map(p => [p.contactId, p.state]).sort();
  assert.deepEqual(await people(), [[mate, "joined"], [old.contact, "joined"]].sort());
  // Both ways that stay on the page work: the invitation, and a lease for somebody else.
  const sent = await invite(at);
  assert.deepEqual(await people(), [[mate, "joined"], [old.contact, "joined"], [sent.contact, "pending"]].sort());
  assert.equal((await web(sent)).ok, true); await lease(at, sent.contact, days(today, 13));
  assert.equal(await next(at), null); assert.equal(await row(now.people[0]), null);
});

async function member(role: NonNullable<Session["role"]>, org = ORG_ID): Promise<Session> {
  const userId = randomUUID();
  await query("INSERT INTO auth.users(id,email,role,aud,email_confirmed_at,last_sign_in_at) VALUES($1,$2,'authenticated','authenticated',now(),now())", [userId, `${userId}@example.invalid`]);
  await query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,$3,'active')", [org, userId, role]);
  return { ...staff, userId, role, orgId: org, liveOrgId: org, sessionId: await withClient(c => insertTestAuthSession(c, userId)) };
}
test("another company, roles without lease editing and a custom role without it neither see nor invite the next tenant", async t => {
  allowTestMail(t);
  const at = await home(); await present(at, days(today, 5));
  const sent = await invite(at); assert.equal((await web(sent)).ok, true);
  const manager = await member("manager");
  assert.deepEqual(await next(at, manager), await next(at)); assert.ok((await rows(manager)).some(x => x.contactId === sent.contact));
  const outside = await member("admin", ORG2_ID);
  assert.equal(await next(at, outside), null); assert.ok(!(await rows(outside)).some(x => x.contactId === sent.contact || x.targetId === at.id));
  await assert.rejects(invite(at, "別家", outside), refused("errors.notFound"));
  const denied = async (session: Session, label: string) => {
    assert.equal(await next(at, session).catch(refused("errors.forbidden")) || null, label === "custom" ? true : null, label);
    assert.deepEqual(await rows(session), [], label); await assert.rejects(invite(at, "不可", session), refused("errors.forbidden"), label);
  };
  for (const role of ["accountant", "maintenance"] as const) await denied(await member(role), role);
  const saved = (await one<{ value: unknown }>("SELECT value FROM platform_settings WHERE key='custom_roles'"))?.value, env = process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
  try {
    process.env.CUSTOM_ROLES_ORG_ALLOWLIST = JSON.stringify([ORG_ID]);
    await query("INSERT INTO platform_settings(key,value) VALUES('custom_roles',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [{ enabled: true, allowed_org_ids: [ORG_ID] }]);
    await query(`UPDATE organizations SET feature_flags=feature_flags||'{"custom_roles":true}' WHERE id=$1`, [ORG_ID]);
    await query("UPDATE org_members SET is_billing_owner=true WHERE org_id=$1 AND user_id=$2", [ORG_ID, staff.userId]);
    const made = await governCustomRole(staff, { operation: "create", grants: ["props.view", "dash.view"], requestId: randomUUID() }); assert.ok(made.roleId);
    await governCustomRole(staff, { operation: "assign", roleId: made.roleId, memberId: (await one("SELECT id::text FROM org_members WHERE org_id=$1 AND user_id=$2", [ORG_ID, manager.userId])).id, requestId: randomUUID() });
    await denied(manager, "custom");
  } finally {
    if (env === undefined) delete process.env.CUSTOM_ROLES_ORG_ALLOWLIST; else process.env.CUSTOM_ROLES_ORG_ALLOWLIST = env;
    if (saved === undefined) await query("DELETE FROM platform_settings WHERE key='custom_roles'"); else await query("UPDATE platform_settings SET value=$1 WHERE key='custom_roles'", [JSON.stringify(saved)]);
    await query("UPDATE organizations SET feature_flags=feature_flags-'custom_roles' WHERE id=$1", [ORG_ID]);
  }
});

test("the older move-out action refuses a day before the lease's start, as the 3.0 form does, and takes the start itself", async () => {
  const at = await home(), now = await present(at), token = randomUUID(), saved = process.env.MOVE_OUT_NOTICE_ENABLED;
  const consent = buildStoredConsent("reconsent"), stored = async () => (await one<{ day: string | null }>("SELECT moved_out_on::text AS day FROM leases WHERE id=$1", [now.lease])).day;
  await query("INSERT INTO auth_sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')", [staff.userId, sessionTokenHash(token)]);
  await query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)", [staff.userId, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  await query("INSERT INTO platform_settings(key,value) VALUES('move_out_notice',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [{ enabled: true, allowed_org_ids: [ORG_ID] }]);
  await query(`UPDATE organizations SET feature_flags=feature_flags||'{"move_out_notice":true}' WHERE id=$1`, [ORG_ID]);
  jar.clear(); jar.set(SESSION_COOKIE, token); jar.set(ORG_COOKIE, ORG_ID); jar.set(ENV_COOKIE, "live");
  process.env.MOVE_OUT_NOTICE_ENABLED = "true";
  try {
    assert.deepEqual(await inRequest(() => actionRecordMoveOut(now.lease, "2023-02-16")), { ok: false, reason: "before_start" });
    assert.equal(await stored(), null);
    assert.deepEqual(await inRequest(() => actionRecordMoveOut(now.lease, "2023-02-17")), { ok: true });
    assert.equal(await stored(), "2023-02-17");
    assert.equal(mgt202.beforeStart, "搬離日不能早於起租日。");
  } finally { jar.clear(); if (saved === undefined) delete process.env.MOVE_OUT_NOTICE_ENABLED; else process.env.MOVE_OUT_NOTICE_ENABLED = saved; }
});

async function shown(work: () => Promise<unknown>): Promise<string> {
  const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} } as never;
  try {
    const { prelude } = await prerenderToNodeStream(<AppRouterContext.Provider value={router}>{await inRequest(work) as React.ReactNode}</AppRouterContext.Provider>);
    let out = ""; for await (const chunk of prelude) out += chunk.toString(); return out;
  } catch (error) {
    const digest = String((error as { digest?: string }).digest); if (/^NEXT_(REDIRECT|HTTP_ERROR_FALLBACK)/.test(digest)) return digest;
    throw error;
  }
}
/** Every table and view of the public schema this login may read, as text, through the row rules. */
async function readable(user: string): Promise<string> {
  return withClient(async c => {
    const names = (await c.query<{ name: string }>("SELECT quote_ident(relname) AS name FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind IN ('r','v','p') AND has_table_privilege('authenticated',oid,'SELECT') ORDER BY 1")).rows;
    assert.ok(names.length > 20);
    await c.query("BEGIN");
    try {
      await asApiRole(c, "authenticated");
      await c.query("SELECT set_config('request.jwt.claims',$1,true),set_config('request.jwt.claim.sub',$2,true)", [JSON.stringify({ sub: user, role: "authenticated" }), user]);
      let out = "";
      for (const { name } of names) {
        await c.query("SAVEPOINT s");
        try { out += (await c.query<{ row: string }>(`SELECT to_jsonb(t)::text AS row FROM public.${name} t`)).rows.map(x => `${name} ${x.row}\n`).join(""); }
        catch (error) { if ((error as { code?: string }).code !== "42501") throw error; await c.query("ROLLBACK TO s"); }
      }
      return out;
    } finally { await c.query("ROLLBACK"); }
  });
}
/** All notices: the bell, mail and LINE, with their queues. The rows as text. */
async function notices(): Promise<string[]> {
  const tables = ["public.notifications", "public.deliveries", "app.b028_notification_events", "app.b028_notification_event_recipients", "app.b028_delivery_attempts", "app.b013_repair_event_outbox", "app.b033_push_reservations",
    "app.b033_push_fallbacks", "app.b037_rent_push_claims", "app.b120_handoff_deliveries", "app.line_now_texts", "app.mgt172_invite_delivery", "public.messages"];
  return (await Promise.all(tables.map(table => query<{ row: string }>(`SELECT to_jsonb(t)::text AS row FROM ${table} t`).then(read => read.rows.map(x => `${table} ${x.row}`))))).flat();
}

test("the other direction: the present tenant gets no notice and sees no name when somebody is invited, joins and gets a lease", async t => {
  allowTestMail(t);
  const at = await home(), day = days(today, 33), now = await present(at, day), token = randomUUID(), consent = buildStoredConsent("portal"), keys = ["notification_events_v2", "notification_delivery_v2", "line_push"];
  const users = (await query<{ user_id: string }>("SELECT user_id::text FROM contacts WHERE id=ANY($1::uuid[]) ORDER BY display_name=$2 DESC", [now.people, PRESENT])).rows.map(x => x.user_id);
  // They can be reached: an Email, and LINE.
  const channel = (await one("SELECT id::text FROM line_channels WHERE mode='platform_default' AND is_active")).id;
  for (const contact of now.people) {
    const line = `U${randomUUID().replaceAll("-", "")}`;
    await query("UPDATE contacts SET email=$2,locale='zh-TW' WHERE id=$1", [contact, newTestMailbox()]);
    const identity = (await one(`INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona,friend_state)
      SELECT $1,$2,user_id,'tenant',true FROM contacts WHERE id=$3 RETURNING id::text`, [channel, hashInviteToken(line), contact])).id;
    await query(`INSERT INTO line_account_links(org_id,contact_id,line_channel_id,status,linked_at,is_friend,line_user_id,login_identity_id,identity_verified_at,notification_opt_in,consented_at,consent_text_key)
      VALUES($1,$2,$3,'linked',now(),true,$4,$5,now(),true,now(),'local-test')`, [ORG_ID, contact, channel, line, identity]);
  }
  await query("INSERT INTO auth_sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')", [users[0], sessionTokenHash(token)]);
  await query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)", [users[0], consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  for (const key of keys) {
    await query("INSERT INTO platform_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, { enabled: true, allowed_org_ids: [ORG_ID] }]);
    await query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID, key]);
  }
  const theirs = [now.lease, ...now.people, ...users], before = new Set(await notices()), NAME = "即將入住的人丙", hidden = [NAME];
  const quiet = async (moment: string) => {
    for (const notice of (await notices()).filter(x => !before.has(x))) for (const id of theirs) assert.ok(!notice.includes(id), `${moment}: ${notice}`);
    jar.clear(); jar.set(SESSION_COOKIE, token); jar.set(ORG_COOKIE, ORG_ID); jar.set("condola_portal_role", "tenant");
    const empty = Promise.resolve({}), pages: [string, () => Promise<unknown>][] = [["首頁", () => TenantHomePage({})], ["繳款", () => TenantPayPage({ searchParams: empty })], ["報修", () => TenantRepairPage({ searchParams: empty })],
      ["租約", () => TenantLeasePage()], ["訊息", () => TenantMessagesPage({ searchParams: empty })], ["紀錄", () => TenantHistoryPage({ searchParams: empty })], ["通知", () => TenantNotificationsPage({ searchParams: empty })]];
    for (const [name, page] of pages) { const html = await shown(page); if (name === "首頁" || name === "租約") assert.ok(html.includes(PLACE), `${name} shows their own lease`); for (const word of hidden) assert.ok(!html.includes(word), `${moment}, ${name}: ${word}`); }
    for (const user of users) { const all = await readable(user); assert.ok(all.includes(now.lease), "their own lease"); for (const word of hidden) assert.ok(!all.includes(word), `${moment}, database: ${word}`); }
    jar.clear();
  };
  try {
    const sent = await invite(at, NAME); hidden.push(sent.contact, sent.email, sent.id);
    assert.ok((await notices()).some(x => !before.has(x) && x.includes(sent.id)), "the invitation itself does write a notice, for the person invited");
    await quiet("invited");
    assert.equal((await web(sent)).ok, true);
    hidden.push((await one<{ user_id: string }>("SELECT user_id::text FROM contacts WHERE id=$1", [sent.contact])).user_id);
    await quiet("joined");
    hidden.push((await lease(at, sent.contact, days(day, 1))).leaseId);
    await quiet("lease made");
  } finally { for (const key of keys) await query("UPDATE platform_settings SET value=jsonb_set(value,'{enabled}','false') WHERE key=$1", [key]); }
});

test("the room's page once the tenant has left (MGT-231), with and without somebody for the next lease: free, the former lease linked, one 「邀請租客」, no name in the other's row", async t => {
  allowTestMail(t);
  const at = await home(), now = await present(at, days(today, -9)), NAME = "接著入住的人";
  const pages = async (moment: string, listed: boolean) => {
    const read = await model(at); assert.equal(read.tenantLeft, true, moment);
    for (const [look, View] of [["3.0", Mgt178RoomView], ["4.0", RoomV4]] as const) {
      const where = `${moment}, ${look}`, page = (await shown(async () => <View model={read} locale="zh-TW" canAudit={false} />)).replaceAll("<!-- -->", "").replace(/<dialog[\s\S]*?<\/dialog>/g, "");
      const start = page.indexOf('data-testid="next-tenant"'); assert.ok(start > 0, where);
      const above = page.slice(0, start), part = page.slice(start, page.indexOf("</section>", start));
      assert.ok(above.includes("此房間待出租。"), `${where}: free, on top`);
      assert.ok(above.includes(`href="/m/leases/${now.lease}`), `${where}: the former lease is linked`);
      assert.equal(page.split("mgt172-room-invite-open").length - 1, 1, `${where}: one 「邀請租客」`);
      assert.ok(part.includes("mgt172-room-invite-open"), where);
      assert.equal(part.includes(NAME), listed, where); assert.ok(!above.includes(NAME), `${where}: the next tenant only in their own part`);
      for (const word of [PRESENT, CO, now.lease, ...now.people]) assert.ok(!part.includes(word), `${where}: ${word}`);
      assert.ok(part.includes(listed ? "為其他租客建立租約" : ">建立租約</a>"), where);
    }
  };
  await pages("nobody", false);
  const sent = await invite(at, NAME); await pages("invited", true);
  assert.equal((await web(sent)).ok, true); await pages("joined", true);
});

test("the person invited reads nothing about the present tenant: the mail, the invitation page, their pages and their own reads", async t => {
  allowTestMail(t);
  // 45 days: later than 2027-02-01, a fixed end date in three feature settings, so a match below is always the lease.
  const at = await home(), day = days(today, 45), now = await present(at, day);
  const bill = (await one("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status) VALUES($1,$2,$3,$4,'TWD','2025-03-05','2025-03-01','open') RETURNING id::text", [ORG_ID, at.property, now.lease, randomUUID()])).id;
  const sent = await invite(at);
  // Every way a date is written, the two names, the rent, and the words of the staff's side.
  const written = (d: string) => { const [y, m, dd] = d.split("-"); return [d, `${y}/${m}/${dd}`, `${y}/${+m}/${+dd}`, `${+m}/${+dd}`, `${m}/${dd}`, `${+m} 月 ${+dd} 日`, `${+y - 1911}/${m}/${dd}`]; };
  const secret = [PRESENT, CO, ...written(day), ...written(days(day, 1)), ...written("2023-02-17"), ...written("2033-02-16"), "12,345", "搬離", "搬出", "目前租約", "已出租", now.lease, ...now.people, bill];
  const clean = (text: string, where: string) => { for (const word of secret) assert.ok(!text.includes(word), `${where}: ${word}`); };
  await query("UPDATE contacts SET locale='zh-TW' WHERE id=$1", [sent.contact]);
  const mail = await svc(staff.userId, async c => { await c.query("SELECT set_config('app.active_org_id',$1,true)", [ORG_ID]); return prepareInvitationMail(c, { orgId: ORG_ID, sourceKind: "invitation", sourceId: sent.id, origin, envV2: true, now: new Date() }); });
  assert.equal(mail.state, "ready"); clean(JSON.stringify(mail), "mail");
  jar.clear();
  const open = await shown(() => AcceptPage({ params: Promise.resolve({ token: sent.token }), searchParams: Promise.resolve({}) }));
  assert.match(open, /合成物件信義 5F A 室/); clean(open, "invitation");
  const joined = await web(sent); assert.ok(joined.ok && "token" in joined && joined.token);
  jar.set("condola_session", String(joined.token)); jar.set("condola_org", ORG_ID); jar.set("condola_portal_role", "tenant");
  const pages: [string, () => Promise<unknown>][] = [["首頁", () => TenantHomePage({})], ["繳款", () => TenantPayPage({ searchParams: Promise.resolve({}) })], ["報修", () => TenantRepairPage({ searchParams: Promise.resolve({}) })],
    ["租約", () => TenantLeasePage()], ["訊息", () => TenantMessagesPage({ searchParams: Promise.resolve({}) })], ["紀錄", () => TenantHistoryPage({ searchParams: Promise.resolve({}) })], ["通知", () => TenantNotificationsPage({ searchParams: Promise.resolve({}) })]];
  for (const [name, page] of pages) { const html = await shown(page); assert.ok(html.length > 0, name); clean(html, name); }
  for (const [name, page] of pages.slice(0, 3)) assert.ok((await shown(page)).includes("目前沒有資料。"), name);
  // Whatever a page may ask later: the database answers this login with their own contact and nothing of the room's lease.
  const user = (await one<{ user_id: string }>("SELECT user_id::text FROM contacts WHERE id=$1", [sent.contact])).user_id;
  clean(await readable(user), "every readable table");
  await withClient(async c => {
    await c.query("BEGIN");
    try {
      await asApiRole(c, "authenticated");
      await c.query("SELECT set_config('request.jwt.claims',$1,true),set_config('request.jwt.claim.sub',$2,true)", [JSON.stringify({ sub: user, role: "authenticated" }), user]);
      for (const table of ["leases", "lease_parties", "invoices", "payments", "rooms", "units", "properties", "message_threads", "maintenance_tickets"]) assert.equal((await c.query(`SELECT 1 FROM ${table}`)).rowCount, 0, table);
      assert.deepEqual((await c.query("SELECT id::text FROM contacts")).rows, [{ id: sent.contact }]);
      clean(JSON.stringify((await c.query("SELECT * FROM notifications")).rows), "notifications");
    } finally { await c.query("ROLLBACK"); }
  });
});
