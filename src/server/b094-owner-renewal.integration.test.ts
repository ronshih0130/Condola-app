import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { parseOwnerRenewalHome } from "./b094-owner-renewal";
import { scheduleHarness, ORG_ID, USERS, type Who } from "./r34-handover-schedule-fixtures";

// B-094 RO-RENEW R1 (OWN-36-AC1..AC4) on a cloned disposable database: the real service-only gateways, called the
// way the application calls them (service_role, org and env pinned). Never a pg mock or a grant.
let h: Awaited<ReturnType<typeof scheduleHarness>>;
const HOME = "app.b094_owner_renewal_home(uuid,uuid,text,uuid)";
const ANSWER = "app.b094_owner_renewal_answer(uuid,uuid,text,uuid,uuid,uuid,integer,integer,text)";
const LEGACY_ANSWER = "app.b094_owner_renewal_answer(uuid,uuid,text,uuid,uuid,uuid,integer,text)";
const HELPERS = ["app.b094_renewal_enabled(uuid)", "app.b094_renewal_owner(uuid,uuid,text,uuid)", "app.b094_asks_owner(uuid,text,text,text,bigint,text,bigint)"];
type Item = { leaseId: string; [k: string]: unknown };
type Home = { rule: string; today: string; questions: Item[]; renewed: Item[]; moveOuts: Item[] } | null;
type Result = { status: string; revision?: number; choice?: string; replayed?: boolean };
let ownerContact: string, owner2Contact: string;
/** Today in the organization's timezone, the date every gateway decides with (never the server's current_date). */
const T = `(SELECT (clock_timestamp() AT TIME ZONE o.timezone)::date FROM organizations o WHERE o.id='${ORG_ID}')`;

async function home(who: Who = "owner"): Promise<Home> {
  const c = await h.begin(who);
  try {
    const view = await h.call(c, "b094_owner_renewal_home", [], who) as unknown as Home;
    parseOwnerRenewalHome(view); // the application's own parser accepts every real snapshot (throws on any shape drift)
    return view;
  } finally { await h.close(c); }
}
async function answerWithSignature(lease: string, expected: number, choice: string, request = randomUUID(), who: Who = "owner", legacy = false): Promise<Result> {
  const c = await h.begin(who);
  try {
    const r = await h.call(c, "b094_owner_renewal_answer", legacy ? [request, lease, expected, choice] : [request, lease, expected, 0, choice], who) as unknown as Result;
    await c.query("COMMIT");
    return r;
  } finally { await h.close(c); }
}
const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c;
async function flags(renewal: boolean, rules = true, leaseRenewal = false) {
  for (const [key, on] of [["owner_renewal_v1", renewal], ["owner_rules", rules], ["lease_renewal", leaseRenewal]] as const) {
    await h.db.query("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',$2::boolean,'allowed_org_ids',jsonb_build_array($3::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [key, on, ORG_ID]);
    await h.db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::boolean) WHERE id=$1", [ORG_ID, key, on]);
  }
}
async function rule(contact: string, next: string) {
  const cur = (await h.db.query("SELECT coalesce((SELECT renewal_rule FROM app.b091_owner_rule_revisions WHERE org_id=$1 AND owner_contact_id=$2 ORDER BY revision DESC LIMIT 1),'delegate_notify') r, coalesce((SELECT max(revision) FROM app.b091_owner_rule_revisions WHERE org_id=$1 AND owner_contact_id=$2),0)::int n", [ORG_ID, contact])).rows[0];
  if (cur.r === next) return;
  await h.db.query("INSERT INTO app.b091_owner_rule_revisions(org_id,owner_contact_id,revision,renewal_rule,previous_rule,request_id,created_by) VALUES($1,$2,$3,$4,$5,$6,$7)",
    [ORG_ID, contact, cur.n + 1, next, cur.r, randomUUID(), USERS.admin]);
}
/** A property owned (from 30 days ago) by `contact`, one unit and one active lease ending in `days`, tenant as primary party. */
async function lease(contact: string, days = 30, opts: { ownedTo?: string } = {}) {
  const p = (await h.db.query("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'B094 synthetic','TW','TWD','Asia/Taipei') RETURNING id", [ORG_ID])).rows[0].id as string;
  await h.db.query(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from,effective_to) VALUES($1,$2,$3,${T}-30,${opts.ownedTo ?? "NULL"})`, [ORG_ID, p, contact]);
  const u = (await h.db.query("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'B','whole_unit') RETURNING id", [ORG_ID, p])).rows[0].id as string;
  const l = (await h.db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported',${T}-300,${T}+$4::int,'TWD',1800000) RETURNING id`, [ORG_ID, p, u, days])).rows[0].id as string;
  await h.db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) SELECT $1,$2,id,'primary' FROM contacts WHERE org_id=$1 AND user_id=$3 AND is_tenant", [ORG_ID, l, USERS.tenant]);
  return { property: p, unit: u, lease: l };
}
const find = (items: Item[] | undefined, id: string) => items?.find(i => i.leaseId === id);
const counts = async (l: string) => (await h.db.query(`SELECT
  (SELECT count(*)::int FROM app.lease_party_intents WHERE lease_id=$1) heads,
  (SELECT count(*)::int FROM app.lease_party_intent_versions WHERE lease_id=$1) versions,
  (SELECT count(*)::int FROM app.lease_intent_receipts WHERE lease_id=$1) receipts,
  (SELECT count(*)::int FROM app.lease_intent_audit WHERE lease_id=$1) audits,
  (SELECT count(*)::int FROM app.lease_move_out_notices WHERE lease_id=$1) notices,
  (SELECT count(*)::int FROM public.audit_log WHERE row_id=$1::text AND event_type='renewal_intent_saved') log`, [l])).rows[0];

test.before(async () => {
  h = await scheduleHarness();
  const contactOf = async (user: string) => (await h.db.query("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_owner", [ORG_ID, user])).rows[0].id as string;
  ownerContact = await contactOf(USERS.owner); owner2Contact = await contactOf(USERS.owner2);
});
test.after(async () => { await h?.cleanup(); });

test("privileges: gateways EXECUTE for service_role only, helpers for no role; definer with a fixed search_path; seeded OFF", async () => {
  assert.deepEqual((await h.db.query("SELECT value FROM platform_settings WHERE key='owner_renewal_v1'")).rows[0].value, { enabled: false, allowed_org_ids: [] });
  for (const fn of [HOME, ANSWER, LEGACY_ANSWER, ...HELPERS]) {
    for (const role of ["anon", "authenticated", "service_role"])
      assert.equal((await h.db.query("SELECT has_function_privilege($1,$2,'EXECUTE') ok", [role, fn])).rows[0].ok, role === "service_role" && !HELPERS.includes(fn), `${role} ${fn}`);
    const p = (await h.db.query("SELECT prosecdef,proconfig FROM pg_proc WHERE oid=$1::regprocedure", [fn])).rows[0];
    assert.deepEqual(p, { prosecdef: true, proconfig: ["search_path=pg_catalog, pg_temp"] }, fn);
  }
});

test("R1 deploy window: lease_renewal OFF preserves questions and both answer signatures; owner flags OFF refuses legacy writes", async () => {
  await flags(true, true, false);
  await h.db.query("UPDATE platform_settings SET value=jsonb_set(value,'{allowed_org_ids}',jsonb_build_array($1::text,$2::text)) WHERE key IN ('owner_renewal_v1','owner_rules')",
    [ORG_ID, randomUUID()]);
  await rule(ownerContact, "ask_every_time");
  const legacy = (await lease(ownerContact)).lease;
  const versioned = (await lease(ownerContact)).lease;
  for (const l of [legacy, versioned]) assert.ok(find((await home())?.questions, l));
  const request = randomUUID();
  assert.deepEqual(await answerWithSignature(legacy, 0, "renew", request, "owner", true), { status: "saved", revision: 1, choice: "renew", replayed: false });
  assert.deepEqual(await answerWithSignature(legacy, 0, "renew", request, "owner", true), { status: "saved", revision: 1, choice: "renew", replayed: true });
  assert.deepEqual(await counts(legacy), { heads: 1, versions: 1, receipts: 1, audits: 1, notices: 0, log: 1 });
  assert.equal(find((await home())?.questions, legacy), undefined);
  assert.deepEqual(await answerWithSignature(versioned, 0, "renew"), { status: "saved", revision: 1, choice: "renew", replayed: false });
  const off = (await lease(ownerContact)).lease;
  await flags(false, false, false);
  assert.equal(await home(), null);
  assert.deepEqual(await answerWithSignature(off, 0, "renew", randomUUID(), "owner", true), { status: "disabled" });
  assert.deepEqual(await counts(off), { heads: 0, versions: 0, receipts: 0, audits: 0, notices: 0, log: 0 });
  await flags(true);
});

for (const legacy of [true, false]) for (const leaseRenewal of [false, true]) {
  const prefix = `[${legacy ? "8 args" : "9 args"}, lease_renewal ${leaseRenewal ? "ON" : "OFF"}] `;
  const answer = (lease: string, expected: number, choice: string, request = randomUUID(), who: Who = "owner") =>
    answerWithSignature(lease, expected, choice, request, who, legacy);
  test(prefix + "flag OFF (owner_renewal_v1 or owner_rules): home is NULL and an answer writes nothing", async () => {
    await rule(ownerContact, "ask_every_time");
    const { lease: l } = await lease(ownerContact);
    for (const [renewal, rules] of [[false, true], [true, false], [false, false]] as const) {
      await flags(renewal, rules, leaseRenewal);
      assert.equal(await home(), null, `renewal ${renewal} rules ${rules}`);
      assert.deepEqual(await answer(l, 0, "renew"), { status: "disabled" });
      assert.deepEqual(await counts(l), { heads: 0, versions: 0, receipts: 0, audits: 0, notices: 0, log: 0 });
    }
  });

  test(prefix + "AC1: the question shows only under 「每次都問我」 and only to the owner of the property", async () => {
    await flags(true, true, leaseRenewal);
    const { lease: l } = await lease(ownerContact);
    await rule(ownerContact, "delegate_notify");
    let view = await home();
    assert.equal(view?.rule, "delegate_notify");
    assert.equal(find(view?.questions, l), undefined, "no question under a delegating rule");
    assert.deepEqual(await answer(l, 0, "renew"), { status: "not_found" });
    await rule(ownerContact, "ask_every_time");
    view = await home();
    const q = find(view?.questions, l);
    assert.ok(q, "question shown");
    assert.equal(q.revision, 0);
    assert.equal(q.undecided, false);
    assert.equal(typeof q.tenant, "string");
    assert.equal(q.endDate, (await h.db.query("SELECT end_date::text d FROM leases WHERE id=$1", [l])).rows[0].d);
    await rule(owner2Contact, "ask_every_time");
    assert.equal(find((await home("owner2"))?.questions, l), undefined, "another owner never sees it");
    assert.deepEqual(await answer(l, 0, "renew", randomUUID(), "owner2"), { status: "not_found" });
    for (const who of ["admin", "tenant", "accountant", "maintenance", "coastAdmin"] as Who[]) {
      await assert.rejects(home(who), code("42501"), who);
      await assert.rejects(answer(l, 0, "renew", randomUUID(), who), code("42501"), who);
    }
    assert.deepEqual(await counts(l), { heads: 0, versions: 0, receipts: 0, audits: 0, notices: 0, log: 0 });
  });

  test(prefix + "AC1: window and lease state: only active leases ending within 60 days that nobody has acted on", async () => {
    await flags(true, true, leaseRenewal); await rule(ownerContact, "ask_every_time");
    const far = (await lease(ownerContact, 61)).lease, past = (await lease(ownerContact, -1)).lease, edge = (await lease(ownerContact, 60)).lease;
    const sold = (await lease(ownerContact, 30, { ownedTo: `${T}` })).lease;
    const drafted = (await lease(ownerContact, 30)).lease;
    await h.db.query("UPDATE leases SET renewal_status='renewed' WHERE id=$1", [drafted]);
    const view = await home();
    assert.ok(find(view?.questions, edge), "day 60 included");
    for (const l of [far, past, sold, drafted]) {
      assert.equal(find(view?.questions, l), undefined, l);
      assert.deepEqual(await answer(l, 0, "renew"), { status: "not_found" });
    }
  });

  test(prefix + "AC1: also hidden and refused: terminated, moved out, not yet started, archived property, staff handover scheduled", async () => {
    await flags(true, true, leaseRenewal); await rule(ownerContact, "ask_every_time");
    const terminated = (await lease(ownerContact)).lease, movedOut = (await lease(ownerContact)).lease, future = (await lease(ownerContact)).lease;
    const archived = await lease(ownerContact), handover = (await lease(ownerContact)).lease, control = (await lease(ownerContact)).lease;
    await h.db.query(`UPDATE leases SET terminated_on=${T} WHERE id=$1`, [terminated]);
    await h.db.query(`UPDATE leases SET moved_out_on=${T} WHERE id=$1`, [movedOut]);
    await h.db.query(`UPDATE leases SET start_date=${T}+1 WHERE id=$1`, [future]);
    await h.db.query("UPDATE properties SET archived_at=clock_timestamp() WHERE id=$1", [archived.property]);
    // Staff schedule the handover through the real R34 writer (it records the handover_scheduled fact).
    const on = (await h.db.query(`SELECT (${T}+20)::text d`)).rows[0].d as string;
    const saved = await h.save(handover, await h.read(handover), on);
    assert.equal(saved.status, "saved", JSON.stringify(saved));
    assert.equal((await h.db.query("SELECT count(*)::int n FROM app.b071_open_staff_actions WHERE lease_id=$1 AND kind='handover_scheduled'", [handover])).rows[0].n, 1);
    const view = await home();
    assert.ok(find(view?.questions, control), "control lease still asked");
    for (const l of [terminated, movedOut, future, archived.lease, handover]) {
      assert.equal(find(view?.questions, l), undefined, l);
      assert.deepEqual(await answer(l, 0, "renew"), { status: "not_found" }, l);
      assert.deepEqual(await counts(l), { heads: 0, versions: 0, receipts: 0, audits: 0, notices: 0, log: 0 });
    }
  });

  test(prefix + "AC1/AC4: a decided answer replays its stored result after the question has gone", async () => {
    await flags(true, true, leaseRenewal); await rule(ownerContact, "ask_every_time");
    for (const choice of ["renew", "decline"]) {
      const { lease: l } = await lease(ownerContact);
      const r = randomUUID();
      assert.deepEqual(await answer(l, 0, choice, r), { status: "saved", revision: 1, choice, replayed: false });
      assert.equal(find((await home())?.questions, l), undefined);
      assert.deepEqual(await answer(l, 0, choice, r), { status: "saved", revision: 1, choice, replayed: true });
      assert.deepEqual(await counts(l), { heads: 1, versions: 1, receipts: 1, audits: 1, notices: 0, log: 1 });
    }
  });

  test(prefix + "AC1: 尚未決定 keeps the question; 要續租 records the owner's intent and removes it; retries replay", async () => {
    await flags(true, true, leaseRenewal); await rule(ownerContact, "ask_every_time");
    const { lease: l } = await lease(ownerContact);
    const r1 = randomUUID();
    assert.deepEqual(await answer(l, 0, "undecided", r1), { status: "saved", revision: 1, choice: "undecided", replayed: false });
    assert.deepEqual(await answer(l, 0, "undecided", r1), { status: "saved", revision: 1, choice: "undecided", replayed: true });
    assert.deepEqual(await answer(l, 0, "renew", r1), { status: "conflict" }, "same id, other payload");
    let q = find((await home())?.questions, l);
    assert.equal(q?.revision, 1); assert.equal(q?.undecided, true);
    assert.deepEqual(await answer(l, 0, "renew"), { status: "conflict", revision: 1 }, "stale revision");
    assert.deepEqual(await answer(l, 1, "renew"), { status: "saved", revision: 2, choice: "renew", replayed: false });
    assert.equal(find((await home())?.questions, l), undefined);
    assert.deepEqual(await answer(l, 2, "decline"), { status: "conflict", revision: 2 }, "a decided answer changes through the company");
    const head = (await h.db.query("SELECT side,party_key,party_contact_id,origin,answerer_user_id,answerer_contact_id,current_revision FROM app.lease_party_intents WHERE lease_id=$1", [l])).rows;
    assert.deepEqual(head, [{ side: "owner", party_key: `owner:${ownerContact}`, party_contact_id: ownerContact, origin: "owner_app", answerer_user_id: USERS.owner, answerer_contact_id: ownerContact, current_revision: 2 }]);
    const versions = (await h.db.query("SELECT revision,choice,operation,source,recorder_user_id,predecessor FROM app.lease_party_intent_versions WHERE lease_id=$1 ORDER BY revision", [l])).rows;
    assert.deepEqual(versions, [
      { revision: 1, choice: "undecided", operation: "answer", source: "owner_app", recorder_user_id: USERS.owner, predecessor: null },
      { revision: 2, choice: "renew", operation: "change", source: "owner_app", recorder_user_id: USERS.owner, predecessor: 1 }]);
    const audit = (await h.db.query("SELECT persona,party_key,old_revision,new_revision FROM app.lease_intent_audit WHERE lease_id=$1 ORDER BY new_revision", [l])).rows;
    assert.deepEqual(audit, [{ persona: "owner", party_key: `owner:${ownerContact}`, old_revision: null, new_revision: 1 }, { persona: "owner", party_key: `owner:${ownerContact}`, old_revision: 1, new_revision: 2 }]);
    assert.deepEqual(await counts(l), { heads: 1, versions: 2, receipts: 2, audits: 2, notices: 0, log: 2 });
    q = find((await home())?.questions, l);
    assert.equal(q, undefined);
  });

  test(prefix + "AC1: 不續租 is an intent only: no move-out notice, no lease change", async () => {
    await flags(true, true, leaseRenewal); await rule(ownerContact, "ask_every_time");
    const { lease: l } = await lease(ownerContact);
    const before = (await h.db.query("SELECT row_to_json(l)::text j FROM leases l WHERE id=$1", [l])).rows[0].j;
    assert.equal((await answer(l, 0, "decline")).status, "saved");
    assert.equal((await h.db.query("SELECT row_to_json(l)::text j FROM leases l WHERE id=$1", [l])).rows[0].j, before);
    assert.deepEqual(await counts(l), { heads: 1, versions: 1, receipts: 1, audits: 1, notices: 0, log: 1 });
    assert.equal(find((await home())?.moveOuts, l), undefined, "the owner's own decline is not a tenant move-out");
  });

  test(prefix + "bad input is invalid and writes nothing; an unknown lease is not_found", async () => {
    await flags(true, true, leaseRenewal); await rule(ownerContact, "ask_every_time");
    const { lease: l } = await lease(ownerContact);
    for (const [exp, choice] of [[0, "maybe"], [-1, "renew"], [0, ""]] as const) assert.deepEqual(await answer(l, exp, choice), { status: "invalid" });
    assert.deepEqual(await answer(randomUUID(), 0, "renew"), { status: "not_found" });
    const foreign = (await h.db.query("SELECT id FROM leases WHERE org_id<>$1 LIMIT 1", [ORG_ID])).rows[0].id;
    assert.deepEqual(await answer(foreign, 0, "renew"), { status: "not_found" });
    assert.deepEqual(await counts(l), { heads: 0, versions: 0, receipts: 0, audits: 0, notices: 0, log: 0 });
  });

  test(prefix + "AC2: a signed renewal shows 「續租到 {date}，月租」 for 30 days after it starts; an unsigned one does not, but stops the question", async () => {
    await flags(true, true, leaseRenewal); await rule(ownerContact, "ask_every_time");
    const { property: p, unit: u, lease: l } = await lease(ownerContact);
    const next = (await h.db.query("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor,previous_lease_id) SELECT org_id,property_id,unit_id,target_unit_id,'pending_signature','not_sent',end_date+1,end_date+365,currency,1900000,id FROM leases WHERE id=$1 RETURNING id", [l])).rows[0].id as string;
    let view = await home();
    assert.equal(find(view?.questions, l), undefined, "a successor stops the question");
    assert.equal(find(view?.renewed, next), undefined, "unsigned");
    await h.db.query("UPDATE leases SET esign_status='fully_signed' WHERE id=$1", [next]);
    view = await home();
    const r = find(view?.renewed, next);
    assert.ok(r);
    assert.equal(r.rentMinor, "1900000"); assert.equal(r.currency, "TWD"); assert.equal(r.minorUnit, 2, "TWD is stored with two minor digits and displayed with none"); assert.equal(r.frequency, "monthly");
    // Move both terms back without overlapping (leases_target_unit_id_days_excl): the old lease ends the day before.
    await h.db.query(`UPDATE leases SET start_date=${T}-400, end_date=${T}-32 WHERE id=$1`, [l]);
    await h.db.query(`UPDATE leases SET start_date=${T}-31, end_date=${T}+300 WHERE id=$1`, [next]);
    assert.equal(find((await home())?.renewed, next), undefined, "gone 30 days after the renewed term starts");
    assert.equal(find((await home("owner2"))?.renewed, next), undefined, "another owner never sees it");
    void p; void u;
  });

  test(prefix + "AC3: a tenant's active move-out notice shows until the planned date; a withdrawn one does not", async () => {
    await flags(true, true, leaseRenewal); await rule(ownerContact, "delegate_notify");
    const { lease: l } = await lease(ownerContact);
    const tenantContact = (await h.db.query("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant", [ORG_ID, USERS.tenant])).rows[0].id;
    await h.db.query("BEGIN");
    await h.db.query("INSERT INTO app.lease_move_out_notices(org_id,lease_id,current_revision) VALUES($1,$2,1)", [ORG_ID, l]);
    await h.db.query(`INSERT INTO app.lease_move_out_notice_versions(org_id,lease_id,revision,status,planned_move_out_on,source,giver_contact_id,giver_side,giver_party_key,notice_on,recorder_user_id) VALUES($1,$2,1,'active',${T}+30,'tenant_app',$3,'tenant','tenant',${T},$4)`, [ORG_ID, l, tenantContact, USERS.tenant]);
    await h.db.query("COMMIT");
    const m = find((await home())?.moveOuts, l);
    assert.ok(m);
    assert.equal(m.plannedOn, (await h.db.query(`SELECT (${T}+30)::text d`)).rows[0].d);
    assert.equal(find((await home("owner2"))?.moveOuts, l), undefined);
    await rule(ownerContact, "ask_every_time");
    assert.equal(find((await home())?.questions, l), undefined, "no question once the tenant has given notice");
    assert.deepEqual(await answer(l, 0, "renew"), { status: "not_found" });
    await h.db.query("BEGIN");
    await h.db.query("UPDATE app.lease_move_out_notices SET current_revision=2 WHERE lease_id=$1", [l]);
    await h.db.query(`INSERT INTO app.lease_move_out_notice_versions(org_id,lease_id,revision,status,planned_move_out_on,source,giver_contact_id,giver_side,giver_party_key,notice_on,recorder_user_id,predecessor) VALUES($1,$2,2,'withdrawn',${T}+30,'tenant_app',$3,'tenant','tenant',${T},$4,1)`, [ORG_ID, l, tenantContact, USERS.tenant]);
    await h.db.query("COMMIT");
    assert.equal(find((await home())?.moveOuts, l), undefined, "withdrawn");
  });

}

test("a revoked session or a mismatched pin is refused before anything is read", async () => {
  await flags(true);
  const c = await h.begin("owner");
  try {
    await c.query("SELECT set_config('app.active_org_id',$1,true)", [randomUUID()]);
    await assert.rejects(h.call(c, "b094_owner_renewal_home", [], "owner"), code("42501"));
  } finally { await h.close(c); }
  await h.db.query("UPDATE auth_sessions SET revoked_at=clock_timestamp() WHERE id=$1", [h.sessions.owner2]);
  await assert.rejects(home("owner2"), code("42501"));
});
