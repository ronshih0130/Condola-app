// PLT-77 B5 (AC1/AC2/AC4/AC5/AC9/AC11): what the pages read, per role. A private disposable clone.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { PDFDocument } from "pdf-lib";
import { fixture, line, setup, staff, web, type Fixture } from "./b005-s2b-test-fixture";
import { asService } from "./b109b-run-split";
import { buildStoredConsent } from "./consent";
import { query, svc, tx, withClient } from "./db";
import { sendSigning3 } from "./esign/send3";
import { validateWizardSigning } from "./esign/send-preflight";
import { ORG2_ID, ORG_ID, USERS } from "./ids";
import { tenantPageInviteV3 } from "./invite-card";
import { cancelJoin } from "./join-cancel";
import { joinCard, joinEstimateAnswer, joinVisitNotice } from "./join-card";
import { loadTicketRelay } from "./b3-ticket-relay";
import { requireOrgScope } from "./org-guard";
import { insertTestAuthSession } from "./test-auth-session";
import { cloneTestDatabase } from "./test-database-clone";
import type { Session } from "./types";

let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, cleanup: Awaited<ReturnType<typeof setup>>;
const team = {} as Record<"manager" | "accountant" | "maintenance", Session>;
const esignEnv = process.env.ESIGN_ENABLED;
const one = async (sql: string, values: unknown[] = []) => (await query(sql, values)).rows[0];
test.before(async () => {
  clone = await cloneTestDatabase();
  cleanup = await setup();
  process.env.ESIGN_ENABLED = "true";
  staff.consent = buildStoredConsent("reconsent");
  await query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true,"esign":true}' WHERE id=$1`, [ORG_ID]);
  for (const role of ["manager", "accountant", "maintenance"] as const) {
    const userId = randomUUID();
    await query(`INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,role,aud)
      VALUES($1,$2,'{}',now(),'authenticated','authenticated')`, [userId, `${userId}@example.invalid`]);
    await query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,$3,'active')", [ORG_ID, userId, role]);
    team[role] = { ...staff, userId, role, sessionId: await withClient(c => insertTestAuthSession(c, userId)) };
  }
  await query("INSERT INTO profiles(id,display_name) VALUES($1,'Admin Fixture') ON CONFLICT(id) DO UPDATE SET display_name=EXCLUDED.display_name", [staff.userId]);
});
test.after(async () => {
  if (esignEnv === undefined) delete process.env.ESIGN_ENABLED; else process.env.ESIGN_ENABLED = esignEnv;
  try { await cleanup?.(); } finally { await clone?.cleanup(); }
});

async function joined(kind: Fixture["kind"] = "tenant") {
  const f = await fixture(kind);
  assert.equal((await web(f)).ok, true);
  return { ...f, user: (await one("SELECT user_id::text u FROM contacts WHERE id=$1", [f.contact])).u as string };
}
type Joined = Awaited<ReturnType<typeof joined>>;
const REASON = "Private words of the administrator";
async function cancel(contact: string) {
  const offer = (await joinCard(staff, contact))!.joined!.offer!;
  return cancelJoin(staff, { contactId: contact, reason: REASON, idempotencyKey: randomUUID(), version: offer.version });
}
async function repair(f: Joined, status = "open") {
  const ticket = (await one(`INSERT INTO maintenance_tickets(org_id,ticket_number,property_id,lease_id,status,title,reported_by_user,reported_by_contact_id)
    SELECT org_id,(SELECT coalesce(max(ticket_number),0)+1 FROM maintenance_tickets WHERE org_id=$2),property_id,id,$3::ticket_status,'Fixture repair',$4,$5
      FROM leases WHERE id=$1 RETURNING id::text`, [f.lease, ORG_ID, status, f.user, f.contact])).id as string;
  await query(`INSERT INTO app.b088_visit_events(org_id,ticket_id,lease_id,choice,slots,reason,actor_user_id,actor_contact_id,request_id)
    VALUES($1,$2,$3,'authorised_entry','{}','reported',$4,$5,$6)`, [ORG_ID, ticket, f.lease, f.user, f.contact, randomUUID()]);
  return ticket;
}
const removed = async (user: string) => (await svc(user, c => c.query("SELECT app.plt77_removed_company($1) c", [user]), { readOnly: true })).rows[0].c;

test("PLT-77-AC1/PLT-74-AC7: every staff role reads how and when, only an administrator can cancel", async () => {
  const f = await joined(), waiting = await fixture("tenant");
  const card = (await joinCard(staff, f.contact))!;
  assert.equal(card.joined?.method, "email");
  assert.match(card.joined!.at!, /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}$/);
  assert.match(card.joined!.offer!.version, /\S/);
  assert.deepEqual([card.records, card.visits], [[], []]);
  for (const who of [team.manager, team.accountant]) {
    const seen = (await joinCard(who, f.contact))!;
    assert.deepEqual([seen.joined?.method, seen.joined?.at, seen.joined?.offer], ["email", card.joined!.at, null], who.role!);
  }
  assert.equal(await joinCard(staff, waiting.contact), null, "nobody has joined yet");
  assert.equal(await joinCard(staff, "not-an-id"), null);
  assert.equal(await joinCard({ ...staff, userId: f.user, kind: "tenant", role: null }, f.contact), null);
  const other = (await one("SELECT id::text FROM contacts WHERE org_id=$1 AND user_id IS NOT NULL LIMIT 1", [ORG2_ID]));
  if (other) assert.equal(await joinCard(staff, other.id), null, "another company's contact");
  const viaLine = await fixture("tenant");
  assert.equal(await (await line(viaLine)).run(), 200);
  assert.equal((await joinCard(staff, viaLine.contact))!.joined?.method, "line");
});

test("PLT-77-AC2: the dialog's facts are this contact's own", async () => {
  const plain = await joined();
  const offer = (await joinCard(staff, plain.contact))!.joined!.offer!;
  const company = (await one("SELECT name FROM organizations WHERE id=$1", [ORG_ID])).name;
  assert.deepEqual({ ...offer, version: "" }, { version: "", company, both: false, signing: false, signed: false, closes: false });
  await query("UPDATE contacts SET is_owner=true WHERE id=$1", [plain.contact]);
  assert.equal((await joinCard(staff, plain.contact))!.joined!.offer!.both, true);
  await repair(plain, "closed");
  assert.equal((await joinCard(staff, plain.contact))!.joined!.offer!.closes, true, "a finished repair counts");
});

test("PLT-77-AC4/AC7/AC9: after the cancellation the page keeps the record and says whether inviting again works", async () => {
  const clean = await joined(), left = await joined();
  await repair(left, "closed");
  await cancel(clean.contact);
  await cancel(left.contact);
  const a = (await joinCard(staff, clean.contact))!, b = (await joinCard(team.accountant, left.contact))!;
  assert.deepEqual([a.joined, a.closed, a.promise], [null, false, true]);
  assert.deepEqual([b.joined, b.closed, b.promise], [null, true, false]);
  assert.deepEqual(a.records.map(r => [r.by, r.reason]), [["Admin Fixture", REASON]]);
  // The existing invitation card follows the same answer, so no page offers an invitation the server refuses.
  assert.deepEqual((await tenantPageInviteV3(staff, left.contact, left.lease))?.data, { state: "none", closed: true });
  assert.deepEqual((await tenantPageInviteV3(staff, clean.contact, clean.lease))?.data, { state: "none", lapsed: true });
});

test("PLT-77-AC11: the repairs to arrange stay on the page, and the repair says it to everyone who works on it", async () => {
  const f = await joined(), open = await repair(f), done = await repair(f, "closed");
  assert.equal(await joinVisitNotice(staff, open), null);
  await cancel(f.contact);
  for (const who of [staff, team.manager]) assert.deepEqual((await joinCard(who, f.contact))!.visits, [{ ticketId: open, title: "Fixture repair" }], who.role!);
  assert.deepEqual((await joinCard(team.accountant, f.contact))!.visits, []);
  for (const who of [staff, team.manager, team.maintenance]) assert.equal(await joinVisitNotice(who, open), "none", who.role!);
  assert.equal(await joinVisitNotice(staff, done), null);
  assert.equal(await joinVisitNotice({ ...staff, userId: f.user, kind: "tenant", role: null }, open), null);
  await query("UPDATE maintenance_tickets SET status='closed' WHERE id=$1", [open]);
  assert.deepEqual((await joinCard(staff, f.contact))!.visits, []);
  assert.equal(await joinVisitNotice(staff, open), null);
});

const hash = () => createHash("sha256").update(randomUUID()).digest();
/** A repair on a new property of this owner, with an estimate sent to the owner through the real command. */
async function estimated(o: Joined) {
  const property = randomUUID(), ticket = randomUUID();
  await query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'Fixture','TW','TWD','Asia/Taipei')", [property, ORG_ID]);
  await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,current_date-30)", [ORG_ID, property, o.contact]);
  await query(`INSERT INTO maintenance_tickets(id,org_id,ticket_number,property_id,status,title)
    SELECT $1,$2,coalesce(max(ticket_number),0)+1,$3,'triaged','Fixture repair' FROM maintenance_tickets WHERE org_id=$2`, [ticket, ORG_ID, property]);
  const { scale } = await one("SELECT minor_unit::int scale FROM app.b013_regional_defaults WHERE country_code='TW' AND currency='TWD'");
  const estimate = async (head: string | null) => {
    const r = (await svc(staff.userId, c => c.query(`SELECT app.b013_submit_estimate($1,$1,'live',$2,$3,$4,$5,900000000::bigint,'TWD',$7::smallint,'Repair pipe','[]'::jsonb,$6) r`,
    [ORG_ID, staff.sessionId, randomUUID(), ticket, head, hash(), scale]))).rows[0].r;
    assert.equal(r.status, "recorded", JSON.stringify(r));
    return r.version_id as string;
  };
  return { property, ticket, estimate, version: await estimate(null) };
}
async function answer(o: Joined, version: string, decision: "approved" | "rejected") {
  const session = await withClient(c => insertTestAuthSession(c, o.user));
  const r = (await svc(o.user, c => c.query("SELECT app.b013_decide_estimate($1,$1,'live',$2,$3,$4,$5,$6,$7) r",
    [ORG_ID, session, randomUUID(), version, decision, decision === "approved" ? null : "Fixture", hash()]))).rows[0].r;
  assert.equal(r.status, "recorded", JSON.stringify(r));
}

test("PLT-77: a repair says when the person who approved its current estimate was removed, and the approval keeps its name", async t => {
  await query(`UPDATE organizations SET feature_flags=feature_flags||'{"repair_approvals":true}' WHERE id=$1`, [ORG_ID]);
  await query("UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='repair_approvals'", [ORG_ID]);
  const o = await joined("owner"), kept = await joined("owner");
  await query("UPDATE contacts SET display_name='Owner Fixture' WHERE id=$1", [o.contact]);
  const yes = await estimated(o), no = await estimated(o), waiting = await estimated(o), other = await estimated(kept);
  await answer(o, yes.version, "approved"); await answer(o, no.version, "rejected"); await answer(kept, other.version, "approved");
  const row = () => one("SELECT to_jsonb(d) d FROM app.b013_estimate_decisions d WHERE version_id=$1", [yes.version]);
  const before = await row();
  assert.equal(await joinEstimateAnswer(staff, yes.ticket), null, "still joined");
  const named = async () => {
    const r = await loadTicketRelay(staff, yes.ticket);
    assert.ok(r.state === "ready" && r.view === "estimate", r.state);
    return JSON.stringify(r.relay.nodes).includes("Owner Fixture");
  };
  assert.equal(await named(), true);

  await cancel(o.contact);
  for (const who of [staff, team.manager]) assert.deepEqual(await joinEstimateAnswer(who, yes.ticket), { name: "Owner Fixture", confirm: true }, who.role!);
  assert.equal(await named(), true);
  assert.deepEqual(await row(), before);
  assert.equal(before.d.decided_by, o.user);
  assert.deepEqual(await joinEstimateAnswer(staff, no.ticket), { name: "Owner Fixture", confirm: false });
  for (const [status, confirm] of [["resolved", true], ["closed", false], ["cancelled", false], ["triaged", true]] as const) {
    await query("UPDATE maintenance_tickets SET status=$2::ticket_status WHERE id=$1", [yes.ticket, status]);
    assert.deepEqual(await joinEstimateAnswer(staff, yes.ticket), { name: "Owner Fixture", confirm }, status);
  }
  // The session row is busy: read once more, then logged without any person, session or repair.
  const log = t.mock.method(console, "error", () => {});
  const busy = async (release: boolean) => withClient(async c => {
    await c.query("BEGIN");
    try {
      await c.query("SELECT 1 FROM auth_sessions WHERE id=$1 FOR UPDATE", [staff.sessionId]);
      const answer = joinEstimateAnswer(staff, yes.ticket);
      if (release) {
        while (!log.mock.callCount()) await new Promise(resolve => setTimeout(resolve, 2));
        await c.query("ROLLBACK");
      }
      return await answer;
    } finally { await c.query("ROLLBACK"); }
  });
  const tagged = () => log.mock.calls.filter(call => String(call.arguments[0]).startsWith("plt77_estimate_answer"));
  assert.deepEqual([await busy(true), tagged().length], [{ name: "Owner Fixture", confirm: true }, 0]);
  assert.deepEqual([await busy(false), tagged().length], [null, 1]);
  assert.doesNotMatch(JSON.stringify(tagged()[0].arguments), new RegExp([staff.userId, staff.sessionId, yes.ticket, "Owner Fixture"].join("|")));
  log.mock.restore();
  assert.equal(await joinEstimateAnswer(staff, waiting.ticket), null, "nobody approved it");
  assert.equal(await joinEstimateAnswer(staff, other.ticket), null, "another owner's approval");
  for (const who of [team.accountant, team.maintenance, { ...staff, userId: o.user, kind: "owner", role: null } as Session])
    assert.equal(await joinEstimateAnswer(who, yes.ticket), null);
  await assert.rejects(svc(team.maintenance.userId, c => c.query("SELECT app.plt77_estimate_answer($1,$1,'live',$2,$3)", [ORG_ID, team.maintenance.sessionId, yes.ticket])));
  const approvals = (on: boolean) => query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('repair_approvals',$2::boolean) WHERE id=$1", [ORG_ID, on]);
  await approvals(false);
  assert.equal(await joinEstimateAnswer(staff, yes.ticket), null, "approvals off");
  await approvals(true);
  await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,current_date-1)", [ORG_ID, yes.property, kept.contact]);
  await yes.estimate(yes.version);
  assert.equal(await joinEstimateAnswer(staff, yes.ticket), null, "a new estimate waits for the owner");
  assert.deepEqual(await row(), before);
});

test("PLT-77-AC5: only an account with no other way in reads which company to ask", async () => {
  const company = (await one("SELECT name FROM organizations WHERE id=$1", [ORG_ID])).name;
  const f = await joined(), kept = await joined(), member = await joined();
  assert.equal(await removed(f.user), null);
  await cancel(f.contact);
  assert.equal(await removed(f.user), company);
  // A second contact, or a staff role, still opens the app: nothing is said.
  await query("INSERT INTO contacts(org_id,is_owner,display_name,user_id) VALUES($1,true,'Fixture',$2)", [ORG_ID, kept.user]);
  await query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'manager','active')", [ORG_ID, member.user]);
  for (const p of [kept, member]) { await cancel(p.contact); assert.equal(await removed(p.user), null); }
  assert.equal(await removed(USERS.tenant), null);
  assert.equal(await removed(randomUUID()), null);
  await assert.rejects(tx(f.user, c => c.query("SELECT app.plt77_removed_company($1)", [f.user]), requireOrgScope(staff)), "not for an API role");
});

test("PLT-77-AC9: sending a signing to a closed contact is refused before anything is written", async () => {
  const f = await joined();
  await repair(f, "closed");
  await cancel(f.contact);
  const target = await one("SELECT property_id::text p,unit_id::text u,target_room_id::text r FROM leases WHERE id=$1", [f.lease]);
  const send = () => tx(staff.userId, c => asService(c, () => validateWizardSigning(c, staff, { pair: "company_tenant", foreign: [], pdf: new TextEncoder().encode("%PDF-1.4 fixture") },
    { propertyId: target.p, tenantContactId: f.contact, coTenants: [], targetId: target.r ?? target.u, targetKind: target.r ? "room" : "whole_unit" })), requireOrgScope(staff));
  await assert.rejects(send(), (e: { reason?: string; cause?: { reason?: string } }) =>
    (e.reason ?? e.cause?.reason) === "Invitation unavailable: errors.joinInviteClosed");
});

test("PLT-77-AC9: sending from an existing lease invites nobody when one of its tenants is closed", async () => {
  const f = await joined();
  await repair(f, "closed");
  await cancel(f.contact);
  const lease = randomUUID(), clean = randomUUID();
  const property = randomUUID(), unit = randomUUID();
  await query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'Fixture','TW','TWD','Asia/Taipei')", [property, ORG_ID]);
  await query("INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,'A')", [unit, ORG_ID, property]);
  await query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,start_date,currency,rent_amount_minor,due_day)
    VALUES($1,$2,$3,$4,$4,'draft',current_date,'TWD',1000,1)`, [lease, ORG_ID, property, unit]);
  await query("INSERT INTO contacts(id,org_id,is_tenant,display_name,email) VALUES($1,$2,true,'Fixture',$3)", [clean, ORG_ID, `${clean}@example.invalid`]);
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary'),($1,$2,$4,'co_tenant')", [ORG_ID, lease, clean, f.contact]);
  const doc = await PDFDocument.create();
  doc.addPage();
  const invited: string[] = [];
  await assert.rejects(sendSigning3(staff, { leaseId: lease, pair: "company_tenant", foreign: [], pdf: await doc.save() }, "https://app.condola.app",
    { invite: async (_session, input) => { invited.push(input.contactId); throw new Error("an invitation was asked for"); } }),
  (e: { reason?: string; cause?: { reason?: string } }) => { assert.equal(e.reason ?? e.cause?.reason, "Invitation unavailable: errors.joinInviteClosed", String(e)); return true; });
  assert.deepEqual(invited, []);
});
