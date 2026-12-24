// The sweep that closes waiting LINE messages and the list of what may go out check each message once and find its person and its
// event by number, whatever the statistics of the tables say. What they close and give back is the same as with the functions before.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { SHARED_FIRST_RELEASE_LINE_EVENTS } from "./line/first-release-events";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client, other: Client;
const q = (sql: string, values: unknown[] = []) => db.query(sql, values);
const ALLOWED = JSON.stringify(SHARED_FIRST_RELEASE_LINE_EVENTS);
const KINDS = { payment_confirmed: "payments", payment_rejected: "payments", handover_published: "handover_versions", repair_approval_requested: "b013_estimate_versions",
  payment_report_edited: "b117_report_changes", payment_report_withdrawn: "b117_report_changes", tenant_joined: "invitations", dispatch_assigned: "repair_vendor_jobs",
  vendor_time_confirmed: "b088_time_responses", vendor_acceptance_recorded: "b119_vendor_acceptance_events", report_version_recorded: "owner_statements",
  vendor_case_reopened: "b097_completions", visit_proposed: "b013_repair_appointments", visit_agreed: "b095_time_agreements", visit_agreed_in_slots: "b118_slot_agreements" };
type Kind = keyof typeof KINDS; type Persona = "tenant" | "owner" | "vendor" | "staff";
const TABLES = ["app.b120_handoff_events", "app.b120_handoff_recipients", "app.b120_handoff_deliveries", "app.b033_push_reservations", "notifications", "payments"];
/** For each company: a lease, somebody on it, who said no to results, who said no to what has to be done, a member and a repair with its job. */
type World = { lease: string; property: string; contact: string; user: string; noResult: string; noAction: string; member: string; memberUser: string; ticket: string; job: string };
const worlds: Record<string, World> = {};
let channel = "";

/** The two functions as they were: from their migrations, with what the sending right after a save changed in them. */
function before() {
  const read = (file: string) => readFileSync(`supabase/migrations/${file}.sql`, "utf8");
  const take = (sql: string, start: string) => { const from = sql.indexOf(start); assert.ok(from >= 0, start); return sql.slice(from, sql.indexOf("END $$;", from) + 7); };
  const put = (sql: string, from: string, to: string) => { assert.equal(sql.split(from).length, 2, from); return sql.replace(from, to); };
  const pending = put(take(read("20261231202000_b120_visit_handoff"), "CREATE OR REPLACE FUNCTION app.b120_pending("),
    "WHERE x.org_id=p_org AND x.status='pending' AND r.persona<>'staff'", "WHERE x.org_id=p_org AND x.status='pending' AND x.close_at>clock_timestamp() AND r.persona<>'staff'");
  const sweep = put(put(take(read("20261231213000_f14_line_event_allowlist"), "CREATE FUNCTION app.f14_suppress_handoff_queue("),
    "WHERE x.org_id=p_org AND x.status='pending' AND h.persona<>'staff'", "WHERE x.org_id=p_org AND x.status='pending' AND x.close_at>clock_timestamp() AND h.persona<>'staff'"),
    "WHERE d.org_id=p_org AND d.status='pending' AND h.persona<>'staff'", "WHERE d.org_id=p_org AND d.status='pending' AND h.persona<>'staff' AND app.line_now_kind(e.kind)='inform'");
  return pending.replace("app.b120_pending(", "app.old_pending(") + sweep.replace("app.f14_suppress_handoff_queue(", "app.old_sweep(");
}
async function world(org: string): Promise<World> {
  const lease = (await q("SELECT l.id::text,l.property_id::text property,lp.contact_id::text contact,c.user_id::text \"user\" FROM leases l JOIN lease_parties lp ON lp.org_id=l.org_id AND lp.lease_id=l.id AND lp.role='primary' JOIN contacts c ON c.id=lp.contact_id WHERE l.org_id=$1 ORDER BY (c.user_id=$2) DESC NULLS LAST,l.id LIMIT 1", [org, USERS.tenant])).rows[0];
  assert.ok(lease, `a lease in ${org}`);
  const contact = async (name: string) => (await q("INSERT INTO contacts(org_id,is_tenant,is_vendor,is_owner,display_name) VALUES($1,true,true,true,$2) RETURNING id::text", [org, name])).rows[0].id as string;
  const noResult = await contact("Synthetic one"), noAction = await contact("Synthetic two");
  for (const persona of ["tenant", "owner", "vendor"]) {
    await q("INSERT INTO app.b120_handoff_preferences(org_id,persona,contact_id,handoff_result) VALUES($1,$2,$3,false)", [org, persona, noResult]);
    await q("INSERT INTO app.b120_handoff_preferences(org_id,persona,contact_id,handoff_action) VALUES($1,$2,$3,false)", [org, persona, noAction]);
  }
  const member = (await q("SELECT id::text,user_id::text \"user\" FROM org_members WHERE org_id=$1 ORDER BY (user_id=$2) DESC,id LIMIT 1", [org, USERS.manager])).rows[0];
  assert.ok(member, `a member of ${org}`);
  return { lease: lease.id, property: lease.property, contact: lease.contact, user: lease.user, noResult, noAction, member: member.id, memberUser: member.user, ticket: randomUUID(), job: randomUUID() };
}
test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url }); other = new Client({ connectionString: clone.url });
  await db.connect(); await other.connect();
  Object.assign(process.env, { DEMO_MODE: "true", ID_DOC_ENCRYPTION_KEY: randomBytes(32).toString("hex") });
  await resetAndSeed();
  // The statistics stay as the test collects them, and every call of a function is counted.
  for (const table of [...TABLES, "app.b120_handoff_preferences"]) await q(`ALTER TABLE ${table} SET (autovacuum_enabled=false)`);
  await q("SET track_functions='all'");
  await q(before());
  assert.deepEqual((await q("SELECT md5(prosrc) m FROM pg_proc WHERE oid IN ('app.old_pending(uuid,boolean,integer)'::regprocedure,'app.old_sweep(uuid,boolean,jsonb)'::regprocedure) ORDER BY proname")).rows.map(r => r.m),
    ["b345632765f90007b1a82f73c82b6c92", "23a38e5f1537bafdfc2ce5a95632e9c2"], "word for word the functions before");
  // A message closes by its own time today, so app.b120_repair_fresh always says yes. Both functions still ask it once per message and
  // close what it refuses. To check that, this database has the rule that names stale visits, as it was.
  const visit = readFileSync("supabase/migrations/20261231202000_b120_visit_handoff.sql", "utf8"), start = visit.indexOf("CREATE FUNCTION app.b120_repair_fresh(");
  assert.ok(start >= 0);
  await q(visit.slice(start, visit.indexOf("END $$;", start) + 7).replace("CREATE FUNCTION", "CREATE OR REPLACE FUNCTION"));
  const on = JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID, ORG2_ID] });
  for (const key of ["line_platform", "line_push", "notification_delivery_v2", "payment_results_v2", "line_tenant_portal", "handoff_notifications_v3", "notification_events_v2", "handover_records"]) {
    await q("INSERT INTO platform_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, on]);
    await q("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=ANY($1::uuid[])", [[ORG_ID, ORG2_ID], key]);
  }
  await q(`UPDATE organizations SET environment='live',live_org_id=NULL,feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true}' WHERE id=ANY($1::uuid[])`, [[ORG_ID, ORG2_ID]]);
  for (const org of [ORG_ID, ORG2_ID]) {
    worlds[org] = await world(org);
    assert.equal((await q("SELECT app.b120_enabled($1,true) yes", [org])).rows[0].yes, true, org);
  }
  channel = (await q("SELECT id::text FROM line_channels ORDER BY (mode='platform_default') DESC,id LIMIT 1")).rows[0].id;
});
test.beforeEach(() => over());
test.after(async () => { await other.end(); await db.end(); await clone.cleanup(); });

/** One waiting message. `who`: whom it is for. `note`: what is reserved for it already: a message of its own kind, of a kind that isn't
 * on the list, for somebody else, or of another company. `event` and `person`: whose company they are in, if not the message's. */
type Row = { org?: string; kind?: Kind; persona?: Persona; who?: "contact" | "noResult" | "noAction"; category?: "handoff_action" | "handoff_result"; may?: boolean; note?: "own" | "kind" | "person" | "company";
  reserved?: "reserved" | "unknown" | "settled"; over?: boolean; status?: "sent"; attempted?: boolean; minutes?: number; event?: string; person?: string; source?: string };
/** Rows only, without what the app adds to them. The keys to the matter and to the company aren't checked, so that wrong ones can be tried. */
async function wait(rows: Row[]) {
  const claims: string[] = [];
  for (const table of TABLES) await q(`ALTER TABLE ${table} DISABLE TRIGGER ALL`);
  try {
    for (const [i, row] of rows.entries()) {
      const org = row.org ?? ORG_ID, w = worlds[org], kind = row.kind ?? "payment_confirmed", persona = row.persona ?? "tenant", staff = persona === "staff", contact = w[row.who ?? "contact"];
      const [event, recipient, claim] = [randomUUID(), randomUUID(), randomUUID()], source = row.source ?? randomUUID(), reopened = kind === "vendor_case_reopened", repair = !/^(payment|handover|tenant|report)/.test(kind);
      if (/^payment_(confirmed|rejected)$/.test(kind)) await q(`INSERT INTO payments(id,org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by,confirmed_by,confirmed_at,rejected_reason)
        VALUES($1,$2,$3,$4,$5,'TWD',1,current_date,'bank_transfer',$6::text::payment_status,'tenant_portal',$7,$8,now(),CASE WHEN $6::text='rejected' THEN 'Synthetic' END) ON CONFLICT(id) DO NOTHING`,
      [source, org, w.property, w.lease, contact, row.may === false ? "submitted" : kind === "payment_confirmed" ? "confirmed" : "rejected", w.user, w.memberUser]);
      await q(`INSERT INTO app.b120_handoff_events(id,org_id,kind,source_table,source_id,actor_id,lease_id,ticket_id,reopen_job_id,admitted_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now()+$10::int*interval '1 minute'+$11::int*interval '1 microsecond')`,
        [event, row.event ?? org, kind, KINDS[kind], source, w.memberUser, w.lease, repair ? w.ticket : null, reopened ? w.job : null, row.minutes ?? 0, row.minutes === undefined ? i : 0]);
      await q("INSERT INTO app.b120_handoff_recipients(id,org_id,event_id,persona,contact_id,principal_id,preference_key,member_id,member_org_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,CASE WHEN $8::uuid IS NOT NULL THEN $2::uuid END)",
        [recipient, row.person ?? org, event, persona, staff ? null : contact, staff ? w.memberUser : w.user, row.category ?? "handoff_result", staff ? w.member : null]);
      const note = row.note ? randomUUID() : null;
      // A message to the vendor about a new job names the job and never a lease.
      if (note) await q(`INSERT INTO notifications(id,org_id,event_type,template_key,recipient_contact_id,lease_id,related_table,related_id,locale)
        VALUES($1,$2,$3::text,$3::text,$4,CASE WHEN $3::text<>'dispatch_assigned' THEN $5::uuid END,CASE WHEN $3::text='dispatch_assigned' THEN 'repair_vendor_jobs' END,CASE WHEN $3::text='dispatch_assigned' THEN $6::uuid END,'zh-TW')`,
        [note, row.note === "company" ? org === ORG_ID ? ORG2_ID : ORG_ID : org, row.note === "kind" ? "payment_reversed" : kind, row.note === "person" ? w.noResult === contact ? w.noAction : w.noResult : contact, w.lease, w.job]);
      if (note && row.reserved) await q(`INSERT INTO app.b033_push_reservations(claim_id,line_channel_id,org_id,notification_id,period_month,status,notification_deadline,has_unknown,attempt_count)
        VALUES($1,$2,$3,$4,date_trunc('month',now())::date,$5,now()+interval '1 day',$6,$7)`, [claim, channel, org, note, row.reserved, row.reserved === "unknown", row.reserved === "reserved" ? 0 : 1]);
      await q(`INSERT INTO app.b120_handoff_deliveries(claim_id,org_id,recipient_id,attempted_at,notification_id,status,line_switch,checked,close_at)
        VALUES($1,$2,$3,CASE WHEN $4 THEN now()-interval '1 minute' END,$5,$6,'on',true,now()+$7::int*interval '1 hour')`, [claim, org, recipient, row.attempted === true, note, row.status ?? "pending", row.over ? -1 : 24]);
      claims.push(claim);
    }
  } finally { for (const table of TABLES) await q(`ALTER TABLE ${table} ENABLE TRIGGER ALL`); }
  return claims;
}
const over = async () => { await q("UPDATE app.b120_handoff_deliveries SET status='suppressed',reason='test' WHERE status='pending'"); };
const COUNTED = ["b120_authorized", "b120_repair_fresh", "b120_category_allowed", "f14_reservation_allowed", "line_now_kind"];
/** Runs the work in a transaction that is undone. Counts the calls of the functions in it, and the rows it read of messages, persons and events. */
async function undone<T>(work: () => Promise<T>) {
  await q("BEGIN");
  try {
    await q("SELECT set_config('app.b120_env_v2','true',true),set_config('app.f14_line_events',$1,true)", [ALLOWED]);
    await q("SET LOCAL statement_timeout='30s'");
    const read = async () => new Map((await q(`SELECT p.proname name,pg_stat_get_xact_function_calls(p.oid)::int n FROM pg_proc p WHERE p.pronamespace='app'::regnamespace AND p.proname=ANY($1)
      UNION ALL SELECT 'rows',sum(coalesce(seq_tup_read,0)+coalesce(idx_tup_fetch,0))::int FROM pg_stat_xact_user_tables WHERE relname IN ('b120_handoff_events','b120_handoff_recipients','b120_handoff_deliveries')`, [COUNTED])).rows.map(row => [row.name as string, (row.n as number | null) ?? 0]));
    const start = await read(), result = await work(), end = await read();
    return { result, count: (name: string) => (end.get(name) ?? 0) - (start.get(name) ?? 0) };
  } finally { await q("ROLLBACK"); }
}
const page = (name: string, limit: number, org = ORG_ID) => q(`SELECT claim_id::text,recipient_id::text FROM app.${name}($1,true,$2)`, [org, limit]).then(r => r.rows);
const sweep = (name: string, org = ORG_ID, allowed: string | null = ALLOWED) => q(`SELECT claim_id::text FROM app.${name}($1,true,$2::jsonb)`, [org, allowed]).then(r => r.rows.map(row => row.claim_id as string));
/** Everything the two functions may write, with "now" for a time they set themselves. */
const written = async () => ({
  messages: (await q("SELECT claim_id::text,status,reason,CASE WHEN attempted_at>transaction_timestamp() THEN 'now' ELSE attempted_at::text END attempted,notification_id::text,email_attempt_id::text FROM app.b120_handoff_deliveries ORDER BY claim_id")).rows,
  places: (await q("SELECT claim_id::text,status,has_unknown,completed_at IS NOT NULL done FROM app.b033_push_reservations ORDER BY claim_id")).rows,
  sent: (await q("SELECT b033_claim_id::text,org_id::text,channel::text,status::text,error FROM deliveries WHERE b033_claim_id IS NOT NULL ORDER BY 1")).rows,
  notes: (await q("SELECT id::text,status::text FROM notifications ORDER BY id")).rows });

test("with statistics from one message, 1,000 waiting messages are read by number and checked once each", { timeout: 300_000 }, async () => {
  await wait([{}]);
  await q(`ANALYZE ${TABLES.join(",")},app.b120_handoff_preferences`);
  await wait([...Array(989).fill({ kind: "payment_confirmed" }), ...Array(10).fill({ who: "noResult" })]);
  // One page of one: the other 999 are only looked at for the person's choice and for what is over.
  const first = await undone(() => page("b120_pending", 1));
  assert.equal(first.result.length, 1);
  assert.deepEqual([first.count("b120_authorized"), first.count("b120_category_allowed")], [1, 1000]);
  assert.ok(first.count("rows") <= 5_000, `${first.count("rows")} rows`);
  const full = await undone(() => page("b120_pending", 25));
  assert.deepEqual([full.result.length, full.count("b120_authorized"), full.count("b120_category_allowed")], [25, 25, 1000]);
  await over();

  await wait([...Array(960).fill({ kind: "payment_rejected" }), ...Array(10).fill({ who: "noResult" }), ...Array(30).fill({ kind: "payment_report_withdrawn" })]);
  await q("BEGIN");
  try {
    // app.b120_close_stale_repairs has its own list and its own test (line-waiting-checked-once).
    await q("CREATE OR REPLACE FUNCTION app.b120_close_stale_repairs(p_org uuid,p_kinds text[],p_allowed jsonb) RETURNS void LANGUAGE sql AS 'SELECT NULL::void'");
    // So does app.f14_suppress_line_claim, which closes one message, at most 25 times in a run. Here is what the list itself reads.
    await q("CREATE OR REPLACE FUNCTION app.f14_suppress_line_claim(p_org uuid,p_claim uuid,p_notification uuid) RETURNS void LANGUAGE sql AS $$ UPDATE app.b120_handoff_deliveries SET status='suppressed' WHERE claim_id=p_claim $$");
    await q("SAVEPOINT one");
  } catch (error) { await q("ROLLBACK"); throw error; }
  try {
    await q("SELECT set_config('app.b120_env_v2','true',true)"); await q("SET LOCAL statement_timeout='30s'");
    const count = async () => (await q(`SELECT (SELECT sum(coalesce(seq_tup_read,0)+coalesce(idx_tup_fetch,0))::int FROM pg_stat_xact_user_tables WHERE relname IN ('b120_handoff_events','b120_handoff_recipients','b120_handoff_deliveries')) "rows",
      (SELECT coalesce(sum(pg_stat_get_xact_function_calls(p.oid)),0)::int FROM pg_proc p WHERE p.pronamespace='app'::regnamespace AND p.proname='b120_category_allowed') choices`)).rows[0] as { rows: number; choices: number };
    const start = await count(), closed = await sweep("f14_suppress_handoff_queue"), end = await count();
    assert.equal(closed.length, 25);
    assert.equal(end.choices - start.choices, 970);
    assert.ok(end.rows - start.rows <= 5_000, `${end.rows - start.rows} rows`);
    assert.equal((await q("SELECT count(*)::int n FROM app.b120_handoff_deliveries WHERE reason='suppressed_by_preference'")).rows[0].n, 10);
  } finally { await q("ROLLBACK"); }
  await over();
});

test("nobody may get a message: each is asked about once, and the page stays empty", { timeout: 120_000 }, async () => {
  await wait(Array(200).fill({ may: false }));
  const none = await undone(() => page("b120_pending", 25));
  assert.deepEqual([none.result, none.count("b120_authorized")], [[], 200]);
  await over();
});

test("the same messages come back in the same order and the same ones are closed for the same reason as before, over many situations", { timeout: 900_000 }, async () => {
  let seed = 20261223;
  const pick = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
  const one = <T,>(...values: T[]) => values[pick(values.length)];
  const seen = { closed: new Map<string, number>(), back: 0, asked: 0, kinds: new Set<string>(), foreign: 0, held: 0 };
  for (let round = 0; round < 100; round++) {
    const kinds = Object.keys(KINDS) as Kind[], shared = [randomUUID(), randomUUID()];
    // Two companies, some messages about the same number, and some whose person or event is another company's.
    const rows = Array.from({ length: 4 + pick(24) }, (): Row => {
      const org = one(ORG_ID, ORG_ID, ORG2_ID), else_ = org === ORG_ID ? ORG2_ID : ORG_ID, kind = pick(3) ? one(...kinds) : one<Kind>("payment_confirmed", "payment_report_withdrawn", "handover_published");
      const usual: Persona = kind === "report_version_recorded" || kind === "repair_approval_requested" ? "owner" : /^(vendor|dispatch)/.test(kind) ? "vendor" : /^(tenant_joined|payment_report)/.test(kind) ? "staff" : "tenant";
      return { org, kind, persona: pick(4) ? usual : one<Persona>("tenant", "owner", "vendor", "staff"), who: one("contact", "contact", "noResult", "noAction"), category: one("handoff_action", "handoff_result"), may: pick(4) > 0,
        note: one(undefined, undefined, "own", "own", "kind", "person", "company"), reserved: one(undefined, "reserved", "unknown", "settled"), over: pick(5) === 0, status: pick(8) === 0 ? "sent" : undefined,
        attempted: pick(3) === 0, minutes: pick(5) - 2, event: pick(12) === 0 ? else_ : undefined, person: pick(12) === 0 ? else_ : undefined, source: pick(4) === 0 ? one(...shared) : undefined };
    });
    // One event for one matter, kind and company.
    const matters = new Set<string>();
    for (const row of rows) if (row.source) { const matter = [row.event ?? row.org, row.kind, row.source].join(); if (matters.has(matter)) row.source = undefined; matters.add(matter); }
    const claims = await wait(rows);
    seen.foreign += rows.filter(r => r.event || r.person).length;
    for (const row of rows) seen.kinds.add(row.kind!);
    if (round % 3 === 0) await q(`ANALYZE ${TABLES.join(",")}`);
    // Somebody else holds a few of them: the row, or the lock of the one that sends.
    await other.query("BEGIN");
    try {
      const held = claims.filter(() => pick(7) === 0), busy = claims.filter(() => pick(9) === 0);
      await other.query("SELECT 1 FROM app.b120_handoff_deliveries WHERE claim_id=ANY($1::uuid[]) FOR UPDATE", [held]);
      await other.query("SELECT pg_advisory_xact_lock(hashtextextended(c::text,33)) FROM unnest($1::uuid[]) c", [busy]);
      seen.held += held.length + busy.length;
      for (const org of [ORG_ID, ORG2_ID]) {
        for (const limit of [1 + pick(4), 100]) {
          const old = await undone(async () => ({ back: await page("old_pending", limit, org), left: await written() })), now = await undone(async () => ({ back: await page("b120_pending", limit, org), left: await written() }));
          assert.deepEqual(now.result, old.result, `round ${round}, ${org}, page of ${limit}`);
          seen.back += now.result.back.length; seen.asked++;
          for (const m of now.result.left.messages) if (m.reason && m.reason !== "test") seen.closed.set(`list ${m.reason}`, (seen.closed.get(`list ${m.reason}`) ?? 0) + 1);
        }
        for (const allowed of [ALLOWED, one(null, "{}", '{"payment_confirmed":"tenant","handover_published":"owner"}', '{"payment_report_withdrawn":"staff","payment_confirmed":"owner","tenant_joined":"tenant"}')]) {
          const old = await undone(async () => ({ back: await sweep("old_sweep", org, allowed), left: await written() })), now = await undone(async () => ({ back: await sweep("f14_suppress_handoff_queue", org, allowed), left: await written() }));
          assert.deepEqual(now.result, old.result, `round ${round}, ${org}, sweep with ${allowed}`);
          seen.asked++;
          for (const m of now.result.left.messages) if (m.reason && m.reason !== "test") seen.closed.set(`sweep ${m.reason}`, (seen.closed.get(`sweep ${m.reason}`) ?? 0) + 1);
        }
      }
    } finally { await other.query("ROLLBACK"); }
    if (round % 3) await over(); // Else they stay in front of the next round.
  }
  assert.equal(seen.kinds.size, Object.keys(KINDS).length);
  for (const reason of ["list suppressed_by_preference", "list repair_handoff_stale", "sweep suppressed_by_preference", "sweep repair_handoff_stale", "sweep first_release_event_denied", "sweep first_release_scope_error"]) assert.ok((seen.closed.get(reason) ?? 0) > 10, `${reason}: ${seen.closed.get(reason)}`);
  assert.ok(seen.back > 100 && seen.foreign > 50 && seen.held > 50, JSON.stringify({ ...seen, closed: [...seen.closed] }));
  console.log("compared", seen.asked, "messages back", seen.back, "other company's person or event", seen.foreign, "held", seen.held, JSON.stringify([...seen.closed]));
  await over();
});

for (const [what, wrong] of [["person", { person: ORG2_ID }], ["event", { event: ORG2_ID }], ["person and the event", { person: ORG2_ID, event: ORG2_ID }]] as const)
  test(`a message whose ${what} belong${what === "person and the event" ? "" : "s"} to another company: neither company gets it back${what === "event" ? ", and only a no of the message's own person closes it" : " or closes it"}`, async () => {
    const claims = await wait([{ ...wrong }, { ...wrong, who: "noResult" }, { ...wrong, kind: "payment_report_withdrawn" }, { ...wrong, kind: "visit_proposed" }]);
    const closed = async () => (await q("SELECT claim_id::text,reason FROM app.b120_handoff_deliveries WHERE claim_id=ANY($1::uuid[]) AND status<>'pending'", [claims])).rows;
    for (const org of [ORG_ID, ORG2_ID]) for (const [list, sweeps] of [["b120_pending", "f14_suppress_handoff_queue"], ["old_pending", "old_sweep"]] as const) {
      const { result } = await undone(async () => [await page(list, 100, org), await sweep(sweeps, org), await closed()]);
      const saidNo = what === "event" && org === ORG_ID ? [{ claim_id: claims[1], reason: "suppressed_by_preference" }] : [];
      assert.deepEqual(result, [[], [], saidNo], `${list}, ${org}`);
    }
    await over();
  });

test("at most 25 messages that aren't sent are closed in a run, and one that somebody else holds is left out", async () => {
  const claims = await wait(Array(30).fill({ kind: "payment_report_withdrawn" }));
  await other.query("BEGIN");
  try {
    await other.query("SELECT 1 FROM app.b120_handoff_deliveries WHERE claim_id=ANY($1::uuid[]) FOR UPDATE", [claims.slice(0, 3)]);
    assert.deepEqual((await undone(() => sweep("f14_suppress_handoff_queue"))).result, claims.slice(3, 28));
    assert.deepEqual((await undone(() => sweep("old_sweep"))).result, claims.slice(3, 28));
  } finally { await other.query("ROLLBACK"); }
  await over();
});

test("a message that changes while the list is read is left to the next run", async () => {
  const [claim, sent] = await wait([{ who: "noResult" }, { note: "own", status: "sent" }]);
  const note = (await q("SELECT notification_id::text id FROM app.b120_handoff_deliveries WHERE claim_id=$1", [sent])).rows[0].id as string;
  const choice = (await q("SELECT pg_get_functiondef('app.b120_category_allowed(uuid,text,uuid,text)'::regprocedure) sql")).rows[0].sql as string;
  // The question about the person's choice waits here until the test lets it go on. The answer is no in any case.
  await q(`CREATE OR REPLACE FUNCTION app.b120_category_allowed(p_org uuid,p_persona text,p_contact uuid,p_category text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout=0
    AS $$ BEGIN PERFORM pg_advisory_xact_lock_shared(235790); RETURN false; END $$`);
  try {
    for (const [name, change, ends] of [
      ["f14_suppress_handoff_queue", `notification_id='${note}'`, "pending"], ["f14_suppress_handoff_queue", "status='sent'", "sent"], ["f14_suppress_handoff_queue", "attempted_at=now()", "suppressed"],
      ["b120_pending", "status='sent'", "sent"], ["b120_pending", "attempted_at=now()", "suppressed"]] as const) {
      await q("SELECT pg_advisory_lock(235790)");
      const closing = other.query(`SELECT * FROM app.${name}($1,true,${name === "b120_pending" ? "25" : `'${ALLOWED}'::jsonb`})`, [ORG_ID]);
      while (!(await q("SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())")).rowCount) await new Promise(resolve => setTimeout(resolve, 20));
      await q(`UPDATE app.b120_handoff_deliveries SET ${change} WHERE claim_id=$1`, [claim]);
      await q("SELECT pg_advisory_unlock(235790)");
      assert.deepEqual((await closing).rows, []);
      assert.equal((await q("SELECT status FROM app.b120_handoff_deliveries WHERE claim_id=$1", [claim])).rows[0].status, ends, `${name}, ${change}`);
      await q("UPDATE app.b120_handoff_deliveries SET status='pending',reason=NULL,attempted_at=NULL,notification_id=NULL WHERE claim_id=$1", [claim]);
    }
  } finally { await q(choice); await over(); }
});

test("the server role alone may call the two functions", async () => {
  const rights = (await q(`SELECT p.oid::regprocedure::text AS name,p.prosecdef AS definer,p.proconfig AS config,has_function_privilege('service_role',p.oid,'EXECUTE') AS service,
    has_function_privilege('anon',p.oid,'EXECUTE') OR has_function_privilege('authenticated',p.oid,'EXECUTE') AS others FROM pg_proc p
    WHERE p.oid IN ('app.b120_pending(uuid,boolean,integer)'::regprocedure,'app.f14_suppress_handoff_queue(uuid,boolean,jsonb)'::regprocedure) ORDER BY 1`)).rows;
  const config = ["search_path=pg_catalog, pg_temp", "lock_timeout=2s"];
  assert.deepEqual(rights.map(row => [row.name, row.definer, row.config, row.service, row.others]), [
    ["app.b120_pending(uuid,boolean,integer)", true, config, true, false],
    ["app.f14_suppress_handoff_queue(uuid,boolean,jsonb)", true, config, true, false]]);
});
