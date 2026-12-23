// PLT-77-AC11: a cancelled join ends the permission to enter, the times at home and any visit still to come.
// A private disposable clone with the real vendor, tenant and staff gateways.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { fixture, setup, staff, web } from "./b005-s2b-test-fixture";
import { decideVendorCase, loadVendorCase } from "./b105-vendor-case";
import { loadStaffVisit, loadVendorVisit, proposeVendorVisit, recordStaffPhone, recordVendorPhone } from "./b095-vendor-visit";
import { buildStoredConsent } from "./consent";
import { query, svc, tx, withClient } from "./db";
import { ORG_ID, USERS } from "./ids";
import { cancelJoin, joinVersionOn } from "./join-cancel";
import { requireOrgScope } from "./org-guard";
import { insertTestAuthSession } from "./test-auth-session";
import { cloneTestDatabase } from "./test-database-clone";
import { approveVendorSharing, loadVendorJob, submitVendorReport } from "./vendor-repair";
import { hashVendorToken, newVendorToken } from "./vendor-repair-rules";

let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, cleanup: Awaited<ReturnType<typeof setup>>;
let money: { currency: string; minor: number };
const brandEnv = process.env.BRAND_V2;
const one = async (sql: string, values: unknown[] = []) => (await query(sql, values)).rows[0];
const linkFlag = (on: boolean) => query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('vendor_link',$2::boolean) WHERE id=$1", [ORG_ID, on]);

test.before(async () => {
  clone = await cloneTestDatabase();
  cleanup = await setup();
  delete process.env.BRAND_V2;
  staff.consent = buildStoredConsent("reconsent");
  await query("UPDATE organizations SET plan_tier='beta',feature_flags=feature_flags||$2::jsonb WHERE id=$1", [ORG_ID, JSON.stringify({
    vendor_dispatch: true, vendor_link: true, brand_v2: true, brand_v3: true, vendor_job_v3: true, tenant_visit: true, repair_approvals: true })]);
  for (const key of ["vendor_job_v3", "vendor_link", "tenant_visit", "repair_approvals"])
    await query("INSERT INTO platform_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",
      [key, JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
  // One current owner with an approval amount, so a small estimate may go ahead and a large one waits.
  const property = (await one(`SELECT l.property_id p FROM leases l JOIN lease_parties lp ON lp.lease_id=l.id JOIN contacts c ON c.id=lp.contact_id
    WHERE c.org_id=$1 AND c.user_id=$2 AND lp.role='primary' LIMIT 1`, [ORG_ID, USERS.tenant])).p;
  const owner = (await one("SELECT id FROM property_owners WHERE org_id=$1 AND property_id=$2 ORDER BY id LIMIT 1", [ORG_ID, property])).id;
  await query("UPDATE property_owners SET effective_from=CURRENT_DATE-1,effective_to=CURRENT_DATE WHERE org_id=$1 AND property_id=$2 AND id<>$3", [ORG_ID, property, owner]);
  await query("UPDATE property_owners SET repair_approval_threshold_minor=500000,effective_from=CURRENT_DATE-1,effective_to=NULL WHERE id=$1", [owner]);
  const m = await one(`SELECT p.currency::text currency,r.minor_unit FROM properties p JOIN organizations o ON o.id=p.org_id
    JOIN app.b013_regional_defaults r ON r.country_code=o.country_code::text AND r.currency=p.currency WHERE p.id=$1`, [property]);
  money = { currency: m.currency.trim(), minor: m.minor_unit };
});
test.beforeEach(() => linkFlag(true));
test.after(async () => {
  if (brandEnv === undefined) delete process.env.BRAND_V2; else process.env.BRAND_V2 = brandEnv;
  try { await cleanup?.(); } finally { await clone?.cleanup(); }
});

async function joined() {
  const f = await fixture("tenant");
  assert.equal((await web(f)).ok, true);
  const user = (await one("SELECT user_id::text u FROM contacts WHERE id=$1", [f.contact])).u as string;
  const place = await one("SELECT property_id::text property,unit_id::text unit,target_room_id::text room FROM leases WHERE id=$1", [f.lease]);
  return { ...f, ...place as { property: string; unit: string | null; room: string | null }, user,
    session: await withClient(c => insertTestAuthSession(c, user)) };
}
type Joined = Awaited<ReturnType<typeof joined>>;
const day = (n: number, hour = "14") => new Date(Date.now() + n * 86400_000).toISOString().slice(0, 10) + `T${hour}:00:00.000Z`;

type Repair = { ticket: string; job: string; token: string };
/** A repair reported by this account, with a vendor who has the case, its shared text and an estimate. */
async function repair(f: Joined, o: { choice?: "home" | "authorised_entry" | null; reporter?: string; vendor?: boolean; amount?: number; estimate?: boolean; status?: string } = {}): Promise<Repair> {
  const ticket = randomUUID(), job = randomUUID(), token = newVendorToken(), mine = o.reporter === undefined;
  const vendor = o.vendor === false ? null : (await one(`INSERT INTO contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade)
    VALUES($1,true,'Fixture vendor','+886900000095','plumbing') RETURNING id::text`, [ORG_ID])).id as string;
  await query(`INSERT INTO maintenance_tickets(id,org_id,ticket_number,property_id,unit_id,room_id,lease_id,reported_by_contact_id,reported_by_user,
      category,priority,status,title,description,cost_bearer,owner_approval,assigned_vendor_contact_id)
    SELECT $1,$2,(SELECT coalesce(max(ticket_number),0)+1 FROM maintenance_tickets WHERE org_id=$2),$3,$4,$5,$6,$7,$8,
      category,priority,$9::ticket_status,'Fixture tap','Private text',cost_bearer,owner_approval,$10
    FROM maintenance_tickets WHERE org_id=$2 ORDER BY id LIMIT 1`,
  [ticket, ORG_ID, f.property, f.unit, f.room, f.lease, mine ? f.contact : null, mine ? f.user : o.reporter, vendor ? "assigned" : "open", vendor]);
  if (vendor) {
    await query(`INSERT INTO repair_vendor_jobs(id,org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,created_by,
        scope,sharing_approved_at,shared_description,vendor_contact_id)
      VALUES($1,$2,$3,'Fixture vendor','+886900000095','OLD-WINDOW',$4,clock_timestamp()+interval '1 day',$5,'case_collaboration',clock_timestamp(),
        'OLD-TEXT enter any time',$6)`, [job, ORG_ID, ticket, hashVendorToken(token), USERS.admin, vendor]);
    await query("INSERT INTO repair_vendor_secrets(job_id,token) VALUES($1,$2)", [job, token]);
    await query("INSERT INTO app.b105_vendor_job_decisions(vendor_job_id,org_id,ticket_id,decision,request_id) VALUES($1,$2,$3,'accepted',$4)", [job, ORG_ID, ticket, randomUUID()]);
  }
  const choice = o.choice === undefined ? "home" : o.choice;
  if (choice) await query(`INSERT INTO app.b088_visit_events(org_id,ticket_id,lease_id,choice,slots,reason,actor_user_id,actor_contact_id,request_id)
    VALUES($1,$2,$3,$4,$5,'reported',$6,$7,$8)`, [ORG_ID, ticket, f.lease, choice, choice === "home" ? ["weekday_day", "weekend"] : [], f.user, f.contact, randomUUID()]);
  if (vendor && o.estimate !== false) {
    const made = await svc(USERS.admin, async c => (await c.query(`SELECT app.b013_submit_estimate($1::uuid,$1::uuid,'live',$2::uuid,$3::uuid,$4::uuid,NULL,
      $7::bigint,$5::text,$6::smallint,'Repair tap','[]'::jsonb,$8::bytea) r`, [ORG_ID, staff.sessionId, randomUUID(), ticket, money.currency, money.minor,
      o.amount ?? 100, createHash("sha256").update(ticket).digest()])).rows[0].r);
    assert.equal(made.status, "recorded", JSON.stringify(made));
  }
  if (o.status) await query("UPDATE maintenance_tickets SET status=$2::ticket_status WHERE id=$1", [ticket, o.status]);
  return { ticket, job, token };
}
const cancel = async (f: Joined) => cancelJoin(staff, { contactId: f.contact, reason: "Fixture", idempotencyKey: randomUUID(),
  version: (await tx(staff.userId, c => joinVersionOn(c, staff, f.contact), requireOrgScope(staff)))! });
const timeState = async (r: Repair) => (await one("SELECT state FROM app.b088_time_state($1,$2)", [ORG_ID, r.ticket])).state;
const latest = async (r: Repair) => one("SELECT choice,slots,reason FROM app.b088_visit_events WHERE ticket_id=$1 ORDER BY occurred_at DESC,id DESC LIMIT 1", [r.ticket]);
const recorded = (r: unknown) => { assert.equal((r as { status: string }).status, "recorded", JSON.stringify(r)); return (r as { appointmentId: string }).appointmentId; };
const propose = async (r: Repair, start = day(12)) => recorded(await proposeVendorVisit(r.token, { requestId: randomUUID(), start, reason: null }));
const answer = (f: Joined, r: Repair, appointment: string, response: "accepted" | "change_requested", slots: string[] = []) => svc(f.user, async c =>
  (await c.query("SELECT app.b088_respond_time($1,$1,'live',$2,false,$3,$4,$5,$6,$7::text[]) r",
    [ORG_ID, f.session, r.ticket, randomUUID(), appointment, response, slots])).rows[0].r);
const notice = async (r: Repair) => svc(staff.userId, async c =>
  (await c.query("SELECT app.plt77_visit_notice($1,$2,$3) r", [ORG_ID, staff.sessionId, r.ticket])).rows[0].r);
const toArrange = async (f: Joined) => svc(staff.userId, async c =>
  ((await c.query("SELECT app.plt77_visits_to_arrange($1,$2,$3,$4,$5) r", [ORG_ID, staff.liveOrgId, staff.environment, staff.sessionId, f.contact])).rows[0].r as { ticketId: string }[]).map(x => x.ticketId));
const refused = (key: string) => (e: unknown) => { assert.equal((e as { key?: string }).key, key, String(e)); return true; };
/** Everything a repair holds about its visit. */
const everything = async (r: Repair) => JSON.stringify([
  await one("SELECT to_jsonb(t) - 'updated_at' t FROM maintenance_tickets t WHERE id=$1", [r.ticket]),
  (await query("SELECT to_jsonb(j) - 'updated_at' j FROM repair_vendor_jobs j WHERE ticket_id=$1 ORDER BY id", [r.ticket])).rows,
  (await query("SELECT to_jsonb(e) e FROM app.b088_visit_events e WHERE ticket_id=$1 ORDER BY id", [r.ticket])).rows, await timeState(r)]);

/** What the vendor's own link gives, everywhere it can look. */
async function vendorSees(r: Repair) {
  const pages = JSON.stringify([await loadVendorJob(r.token), await loadVendorCase(r.token).catch(e => String(e)), await loadVendorVisit(r.token)]);
  return { oldText: /OLD-TEXT|OLD-WINDOW|Private text/.test(pages), entry: pages.includes("authorised_entry"),
    slots: /weekday_day|weekend/.test(pages), pages };
}

test("PLT-77-AC11: an agreed time ends, on the vendor's open page and on a reload", async () => {
  const f = await joined(), r = await repair(f), start = day(12);
  await query("UPDATE maintenance_tickets SET scheduled_on=current_date+12 WHERE id=$1", [r.ticket]);
  const appointment = await propose(r, start);
  await answer(f, r, appointment, "accepted");
  const before = await loadVendorVisit(r.token);
  assert.deepEqual([before?.state, before?.start && new Date(before.start).toISOString(), before?.slots.length], ["agreed", start, 2]);
  const shown = await vendorSees(r);
  assert.ok(shown.oldText, shown.pages);

  await cancel(f);
  assert.equal(await timeState(r), "none");
  assert.deepEqual(await latest(r), { choice: "home", slots: [], reason: "join_cancelled" });
  // Reload.
  const seen = await vendorSees(r);
  assert.deepEqual([seen.oldText, seen.entry, seen.slots, seen.pages.includes(start.slice(0, 10))], [false, false, false, false]);
  assert.equal((await loadVendorJob(r.token))?.vendorLink?.sharingApproved, false);
  assert.equal(await loadVendorVisit(r.token), null);
  // Any button of the page that was already open.
  await assert.rejects(proposeVendorVisit(r.token, { requestId: randomUUID(), start, reason: null }), refused("errors.notFound"));
  await assert.rejects(recordVendorPhone(r.token, { requestId: randomUUID(), start }), refused("errors.notFound"));
  await assert.rejects(decideVendorCase(r.token, { requestId: randomUUID(), decision: "accepted", agreedOn: start.slice(0, 10), reason: null }));
  await assert.rejects(submitVendorReport(r.token, { done: true, cost: "100" }));
  assert.equal(await timeState(r), "none");

  // Staff: no time, no slots, and told what to do. What had been shared is kept in the history.
  const page = await loadStaffVisit(staff, r.ticket);
  assert.deepEqual([page?.state, page?.choice, page?.slots, page?.start], ["none", "home", [], null]);
  assert.equal(await notice(r), "vendor");
  assert.deepEqual(await toArrange(f), [r.ticket]);
  const job = await one("SELECT active,contact_window w,shared_description d,sharing_approved_at a FROM repair_vendor_jobs WHERE id=$1", [r.job]);
  assert.deepEqual(job, { active: true, w: "—", d: null, a: null });
  assert.equal((await one("SELECT scheduled_on FROM maintenance_tickets WHERE id=$1", [r.ticket])).scheduled_on, null);
  assert.deepEqual((await one("SELECT old_row->'contactWindows' w,reason FROM audit_log WHERE event_type='repair_visit_ended' AND row_id=$1", [r.ticket])),
    { w: { [r.job]: "OLD-WINDOW" }, reason: "join_cancelled" });

  // Staff share again and agree a new time: the notice and the link on the person's page go.
  await approveVendorSharing(staff, r.ticket, r.job, { description: "New text", attachmentIds: [] });
  const again = await loadVendorVisit(r.token);
  assert.deepEqual([again?.state, again?.choice, again?.slots, again?.start], ["none", "home", [], null]);
  assert.equal((await vendorSees(r)).oldText, false);
  await propose(r, day(13));
  assert.equal(await timeState(r), "question", "no old time at home agrees it by itself");
  assert.equal(await notice(r), "vendor");
  recorded(await recordStaffPhone(staff, { ticketId: r.ticket, requestId: randomUUID(), start: day(14) }));
  assert.equal(await timeState(r), "agreed");
  assert.equal(await notice(r), null);
  assert.deepEqual(await toArrange(f), []);
});

test("PLT-77-AC11: 「我不在也可以進來」 ends, with and without a time told to the tenant", async () => {
  const f = await joined(), told = await repair(f, { choice: "authorised_entry" }), open = await repair(f, { choice: "authorised_entry", vendor: false });
  // The vendor may enter: the company tells the tenant the time.
  const version = (await one("SELECT current_version_id v FROM app.b013_estimate_heads WHERE ticket_id=$1", [told.ticket])).v;
  await query(`INSERT INTO app.b013_repair_appointments(org_id,ticket_id,version_id,event_kind,proposed_start,proposed_end,actor_id,repair_vendor_job_id)
    VALUES($1,$2,$3,'vendor_proposed',$4::timestamptz,$4::timestamptz+interval '1 hour',$5,$6)`, [ORG_ID, told.ticket, version, day(12), USERS.admin, told.job]);
  assert.equal(await timeState(told), "informed");
  assert.ok((await vendorSees(told)).entry);
  await cancel(f);
  for (const r of [told, open]) {
    assert.equal(await timeState(r), "none");
    assert.equal((await latest(r)).choice, "home");
  }
  assert.equal((await vendorSees(told)).entry, false);
  assert.deepEqual([await notice(told), await notice(open)], ["vendor", "none"]);
  assert.deepEqual((await toArrange(f)).sort(), [told.ticket, open.ticket].sort());
});

test("PLT-77-AC11: a time staff recorded after a phone call ends too, also when the estimate waits again", async () => {
  const f = await joined(), r = await repair(f), waits = await repair(f, { amount: 100 });
  recorded(await recordStaffPhone(staff, { ticketId: r.ticket, requestId: randomUUID(), start: day(12) }));
  assert.equal(await timeState(r), "agreed");
  // A planned day, then a new estimate above the owner's amount: work may not start, but the day must still go.
  await query("UPDATE maintenance_tickets SET scheduled_on=current_date+5 WHERE id=$1", [waits.ticket]);
  await query("UPDATE property_owners SET repair_approval_threshold_minor=1 WHERE property_id=$1 AND effective_to IS NULL", [f.property]);
  try { await cancel(f); }
  finally { await query("UPDATE property_owners SET repair_approval_threshold_minor=500000 WHERE property_id=$1 AND effective_to IS NULL", [f.property]); }
  assert.equal(await timeState(r), "none");
  assert.equal((await one("SELECT scheduled_on FROM maintenance_tickets WHERE id=$1", [waits.ticket])).scheduled_on, null);
});

test("PLT-77-AC11: a repair this account only answered is covered; other people's and finished ones are not", async () => {
  const f = await joined(), mate = await joined();
  const answered = await repair(mate), theirs = await repair(mate, { choice: "authorised_entry" });
  const done = await repair(f, { status: "resolved" }), plain = await repair(f, { vendor: false, choice: null });
  const appointment = await propose(answered);
  await query(`INSERT INTO app.b088_time_responses(org_id,ticket_id,version_id,appointment_id,response,slots,actor_user_id,actor_contact_id,request_id)
    VALUES($1,$2,(SELECT version_id FROM app.b013_repair_appointments WHERE id=$3),$3,'accepted','{}',$4,$5,$6)`, [ORG_ID, answered.ticket, appointment, f.user, f.contact, randomUUID()]);
  assert.equal(await timeState(answered), "agreed");
  const before = [await everything(theirs), await everything(done), await everything(plain)];
  await cancel(f);
  assert.equal(await timeState(answered), "none");
  assert.deepEqual([await everything(theirs), await everything(done), await everything(plain)], before);
  // Nothing was given on the plain one, so there is nothing to arrange again.
  assert.deepEqual(await toArrange(f), [answered.ticket]);
  assert.deepEqual([await notice(done), await notice(plain), await notice(theirs)], [null, null, null]);

  // Opened again later, the finished one does not bring the old permission back.
  await query("UPDATE maintenance_tickets SET status='assigned' WHERE id=$1", [done.ticket]);
  assert.deepEqual(await latest(done), { choice: "home", slots: [], reason: "join_cancelled" });
  assert.equal((await vendorSees(done)).oldText, false);
  assert.equal(await notice(done), "vendor");
});

test("PLT-77-AC11: a visit that is already over stays as it was", async () => {
  const f = await joined(), r = await repair(f), version = (await one("SELECT current_version_id v FROM app.b013_estimate_heads WHERE ticket_id=$1", [r.ticket])).v;
  const past = (await one(`INSERT INTO app.b013_repair_appointments(org_id,ticket_id,version_id,event_kind,proposed_start,proposed_end,actor_id,repair_vendor_job_id,occurred_at)
    VALUES($1,$2,$3,'vendor_proposed',now()-interval '26 hours',now()-interval '25 hours',$4,$5,now()-interval '2 days') RETURNING id::text`,
  [ORG_ID, r.ticket, version, USERS.admin, r.job])).id;
  await query(`INSERT INTO app.b088_time_responses(org_id,ticket_id,version_id,appointment_id,response,slots,actor_user_id,actor_contact_id,request_id)
    VALUES($1,$2,(SELECT version_id FROM app.b013_repair_appointments WHERE id=$3),$3,'accepted','{}',$4,$5,$6)`, [ORG_ID, r.ticket, past, f.user, f.contact, randomUUID()]);
  await cancel(f);
  assert.equal(await timeState(r), "agreed");
  assert.equal((await one("SELECT start_at<now() past FROM app.b088_time_state($1,$2)", [ORG_ID, r.ticket])).past, true);
});

test("PLT-77-AC11: a time without an estimate ends the same way, and a new one can be agreed", async () => {
  const f = await joined(), none = { estimate: false } as const;
  const agreed = await repair(f, none), phoned = await repair(f, none), entry = await repair(f, { ...none, choice: "authorised_entry" }), over = await repair(f, none);
  await answer(f, agreed, await propose(agreed), "accepted");
  recorded(await recordStaffPhone(staff, { ticketId: phoned.ticket, requestId: randomUUID(), start: day(12) }));
  const offer = async (r: Repair, from: string, made: string) => (await one(`INSERT INTO app.b013_repair_appointments(org_id,ticket_id,event_kind,proposed_start,proposed_end,
      actor_id,repair_vendor_job_id,occurred_at)
    VALUES($1,$2,'vendor_proposed',now()+$5::interval,now()+$5::interval+interval '1 hour',$3,$4,now()-$6::interval) RETURNING id::text`,
  [ORG_ID, r.ticket, USERS.admin, r.job, from, made])).id as string;
  await offer(entry, "12 days", "0");
  await query(`INSERT INTO app.b088_time_responses(org_id,ticket_id,appointment_id,response,slots,actor_user_id,actor_contact_id,request_id)
    VALUES($1,$2,$3,'accepted','{}',$4,$5,$6)`, [ORG_ID, over.ticket, await offer(over, "-26 hours", "2 days"), f.user, f.contact, randomUUID()]);
  const states = async () => Promise.all([agreed, phoned, entry, over].map(timeState));
  assert.deepEqual(await states(), ["agreed", "agreed", "informed", "agreed"]);
  assert.equal((await one("SELECT count(*)::int n FROM app.b013_repair_appointments WHERE ticket_id=ANY($1::uuid[]) AND version_id IS NOT NULL",
    [[agreed, phoned, entry, over].map(r => r.ticket)])).n, 0, "none of them has an estimate");

  await cancel(f);
  assert.deepEqual(await states(), ["none", "none", "none", "agreed"], "only the visit that is over stays");
  assert.equal((await vendorSees(entry)).entry, false);
  await assert.rejects(proposeVendorVisit(agreed.token, { requestId: randomUUID(), start: day(12), reason: null }), refused("errors.notFound"));
  assert.equal(await notice(agreed), "vendor");

  // Shared again, the vendor's new offer waits for an answer: no old one agrees it.
  await approveVendorSharing(staff, agreed.ticket, agreed.job, { description: "New text", attachmentIds: [] });
  await propose(agreed, day(13));
  assert.equal(await timeState(agreed), "question");
  recorded(await recordStaffPhone(staff, { ticketId: agreed.ticket, requestId: randomUUID(), start: day(14) }));
  assert.equal(await timeState(agreed), "agreed");
  assert.equal(await notice(agreed), null);
});

// Spec-Change: VEN-01 — without `vendor_link` the link is the waiting page, also before the join is cancelled; that it ends then is as before.
test("PLT-77-AC11: an older link without a sharing step ends", async () => {
  const f = await joined(), r = await repair(f, { choice: "authorised_entry" });
  await linkFlag(false);
  assert.equal((await vendorSees(r)).oldText, false);
  assert.equal((await loadVendorJob(r.token))?.vendorLink?.sharingApproved, false);
  await cancel(f);
  assert.equal((await one("SELECT active FROM repair_vendor_jobs WHERE id=$1", [r.job])).active, false);
  assert.equal(await loadVendorJob(r.token), null);
  await assert.rejects(submitVendorReport(r.token, { done: true, cost: "100" }));
});

test("PLT-77-AC11: one step: if the visit cannot be ended, the access is not cut either", async () => {
  const f = await joined(), r = await repair(f, { choice: "authorised_entry" }), before = await everything(r);
  await query("CREATE FUNCTION app.plt77_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture stop'; END $$");
  await query("CREATE TRIGGER plt77_test_fail BEFORE UPDATE ON repair_vendor_jobs FOR EACH ROW EXECUTE FUNCTION app.plt77_test_fail()");
  try { await assert.rejects(cancel(f)); }
  finally {
    await query("DROP TRIGGER plt77_test_fail ON repair_vendor_jobs");
    await query("DROP FUNCTION app.plt77_test_fail()");
  }
  assert.equal(await everything(r), before);
  assert.equal((await one("SELECT user_id::text u FROM contacts WHERE id=$1", [f.contact])).u, f.user);
  assert.equal((await one("SELECT count(*)::int n FROM app.plt77_join_cancellations WHERE contact_id=$1", [f.contact])).n, 0);
  await cancel(f);
  assert.equal((await latest(r)).reason, "join_cancelled");
});

test("PLT-77-AC11: only this company's staff read the notice, and nobody can write such a row for a tenant", async () => {
  const f = await joined(), r = await repair(f);
  await cancel(f);
  await assert.rejects(svc(f.user, c => c.query("SELECT app.plt77_visit_notice($1,$2,$3)", [ORG_ID, f.session, r.ticket])),
    (e: { cause?: { code?: string } }) => e.cause?.code === "42501");
  await assert.rejects(query(`INSERT INTO app.b088_visit_events(org_id,ticket_id,lease_id,choice,slots,reason,actor_user_id,actor_contact_id,request_id)
    VALUES($1,$2,$3,'authorised_entry','{}','join_cancelled',$4,$5,$6)`, [ORG_ID, r.ticket, f.lease, staff.userId, f.contact, randomUUID()]), /plt77_visit_events_shape|errors/);
  await assert.rejects(query(`INSERT INTO app.b088_visit_events(org_id,ticket_id,lease_id,choice,slots,reason,actor_user_id,actor_contact_id,request_id)
    VALUES($1,$2,$3,'home','{}','reported',$4,$5,$6)`, [ORG_ID, r.ticket, f.lease, f.user, f.contact, randomUUID()]));
});
