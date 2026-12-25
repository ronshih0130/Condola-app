import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { recordInitialVisitOn, respondTime, tenantVisits, withdrawEntry } from "./b088-visit";
import { createTicket } from "./domain";
import { FlowError } from "./errors";
import { findSentReport } from "./report-again";
import { ORG_ID, USERS } from "./ids";
import { recordAppointment, recordVendorAppointment, submitEstimate } from "./repair-approval";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";
import { hashVendorToken } from "./vendor-repair-rules";

// B-088 TEN-VISIT on a cloned disposable database: the real app.b088_* gateways, the real tenant createTicket
// transaction, and proposals / confirmations through the real B-013 vendor and staff appointment writers.
// Run: CONDOLA_RLS_DISPOSABLE=YES DATABASE_URL=… (never staging). Synthetic users only.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
const GATEWAYS = [
  "app.b088_record_visit(uuid,uuid,text,uuid,boolean,uuid,uuid,text,text,text[])",
  "app.b088_respond_time(uuid,uuid,text,uuid,boolean,uuid,uuid,uuid,text,text[])",
  "app.b088_tenant_visits(uuid,uuid,text,uuid,boolean,uuid,uuid[])",
];
const HELPERS = ["app.b088_slots_ok(text[])", "app.b088_enabled(uuid,boolean)", "app.b088_tenant_actor(uuid,uuid,text,uuid,uuid,boolean)",
  "app.b088_current_slots(uuid,uuid)", "app.b088_time_state(uuid,uuid)"];
const P1 = { start: "2026-11-21T06:00:00.000Z", end: "2026-11-21T07:00:00.000Z" }; // 11/21（六）14:00 Asia/Taipei
const P2 = { start: "2026-11-22T02:00:00.000Z", end: "2026-11-22T03:00:00.000Z" };
const base = { orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", email: "", name: "Synthetic" } as const;
let admin: Session, alice: Session, roommate: Session, stranger: Session, occupant: Session, archived: Session;
let lease = "", otherLease = "", currency = "", minorUnit = 0;

async function sessionRow(userId: string, ttl = "1 hour") {
  const id = randomUUID();
  await db.query(`INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+$4::interval)`,
    [id, userId, randomUUID(), ttl]);
  return id;
}
async function tenant(userId: string, leaseId: string): Promise<Session> {
  return { ...base, userId, sessionId: await sessionRow(userId), kind: "tenant", role: null, leaseId } as unknown as Session;
}
async function party(role: "co_tenant" | "occupant", archivedContact = false) {
  const userId = randomUUID();
  await db.query(`INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,role,aud)
    VALUES($1,$2,'{}'::jsonb,now(),'authenticated','authenticated')`, [userId, `b088.${userId}@example.test`]);
  const contact = (await db.query(`INSERT INTO public.contacts(org_id,user_id,is_tenant,display_name,archived_at)
    VALUES($1,$2,true,'Synthetic roommate',$3) RETURNING id::text`, [ORG_ID, userId, archivedContact ? new Date() : null])).rows[0].id;
  await db.query("INSERT INTO public.lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4)", [ORG_ID, lease, contact, role]);
  return { session: await tenant(userId, lease), contact };
}
const visitRows = async (ticket: string) => (await db.query(`SELECT choice,slots,reason,actor_user_id::text actor,actor_contact_id::text contact,occurred_at
  FROM app.b088_visit_events WHERE ticket_id=$1 ORDER BY occurred_at,id`, [ticket])).rows;
const ticketCount = async (title: string) => Number((await db.query("SELECT count(*) n FROM public.maintenance_tickets WHERE title=$1", [title])).rows[0].n);

async function report(s: Session, visit?: { choice: "home" | "authorised_entry"; slots: ("weekday_day" | "weekday_evening" | "weekend")[] }, title = `B-088 ${randomUUID()}`) {
  const id = await createTicket(s, { leaseId: lease, category: "plumbing", title, description: "Synthetic leak" },
    visit ? { ...visit, requestId: randomUUID() } : undefined);
  return id;
}
/** A B-013 estimate version and a vendor job on the ticket, so the real writers can propose a time. */
async function proposable(ticket: string) {
  const estimate = await submitEstimate(admin, { ticketId: ticket, requestId: randomUUID(), expectedHeadId: null, amountMinor: 100 as never,
    currency, minorUnit, workScope: "Repair pipe", evidence: [] });
  assert.equal(estimate.status, "recorded");
  const job = randomUUID(), token = randomBytes(32).toString("base64url");
  await db.query(`INSERT INTO public.repair_vendor_jobs(id,org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,created_by)
    VALUES($1,$2,$3,'B-088 vendor','+886900000088','Weekdays',$4,clock_timestamp()+interval '1 day',$5)`, [job, ORG_ID, ticket, hashVendorToken(token), USERS.admin]);
  return { ticket, version: String(estimate.version_id), job, token };
}
type Fixture = Awaited<ReturnType<typeof proposable>>;
async function propose(f: Fixture, at = P1) {
  const r = await recordVendorAppointment({ token: f.token, enhanced: false }, { orgId: ORG_ID, requestId: randomUUID(), versionId: f.version,
    vendorJobId: f.job, eventKind: "vendor_proposed", proposedStart: at.start, proposedEnd: at.end });
  assert.equal(r.status, "recorded");
  return String(r.appointment_id);
}
async function staffConfirm(f: Fixture, at = P1) {
  const r = await recordAppointment(admin, { requestId: randomUUID(), versionId: f.version, vendorJobId: f.job, eventKind: "company_confirmed",
    confirmedStart: at.start, confirmedEnd: at.end });
  assert.equal(r.status, "recorded");
}
const visitOf = async (s: Session, ticket: string) => (await tenantVisits(s, lease, [ticket]))[0];
const answer = (s: Session, ticket: string, appointmentId: string, response: "accepted" | "change_requested", slots: ("weekday_day" | "weekday_evening" | "weekend")[] = [], requestId = randomUUID()) =>
  respondTime(s, { ticketId: ticket, requestId, appointmentId, response, slots });
const refused = (key: string) => (error: unknown) => error instanceof FlowError && error.key === key;
/** A service connection signed in as `s` (jwt sub), as svc() opens it. */
async function serviceConnection(s: Session) {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  await c.query("BEGIN");
  await c.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claim.role','service_role',true)", [s.userId]);
  await c.query("SET LOCAL ROLE service_role");
  return c;
}
async function waitingOnLock(pid: number) {
  for (let i = 0; i < 100; i++) {
    const r = await db.query("SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1", [pid]);
    if (r.rows[0]?.wait_event_type === "Lock") return true;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return false;
}
const respondSql = "SELECT app.b088_respond_time($1,$2,'live',$3,false,$4,$5,$6,$7,$8::text[]) r";

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
  try {
    process.env.DEMO_MODE = "true";
    process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex");
    await resetAndSeed();
  } finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo;
    if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key;
  }
  delete process.env.BRAND_V2;
  await db.query(`UPDATE public.organizations SET plan_tier='beta',
    feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true,"tenant_visit":true,"repair_approvals":true,"vendor_dispatch":true,"vendor_link":false}'::jsonb WHERE id=$1`, [ORG_ID]);
  assert.equal((await db.query(`UPDATE public.platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))
    WHERE key='repair_approvals'`, [ORG_ID])).rowCount, 1);
  assert.equal((await db.query(`UPDATE public.platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))
    WHERE key='tenant_visit'`, [ORG_ID])).rowCount, 1, "the migration seeds tenant_visit");
  const leases = (await db.query(`SELECT l.id::text id,c.user_id::text user_id FROM public.leases l
    JOIN public.lease_parties lp ON lp.org_id=l.org_id AND lp.lease_id=l.id AND lp.role='primary'
    JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
    WHERE l.org_id=$1 AND c.user_id=ANY($2::uuid[]) AND l.status='active' ORDER BY l.id`, [ORG_ID, [USERS.tenant, USERS.tenant2]])).rows;
  lease = leases.find(r => r.user_id === USERS.tenant)!.id; otherLease = leases.find(r => r.user_id === USERS.tenant2)!.id;
  const money = (await db.query(`SELECT l.property_id,p.currency::text currency,r.minor_unit FROM public.leases l
    JOIN public.properties p ON p.id=l.property_id JOIN public.organizations o ON o.id=l.org_id
    JOIN app.b013_regional_defaults r ON r.country_code=o.country_code::text AND r.currency=p.currency WHERE l.id=$1`, [lease])).rows[0];
  currency = money.currency.trim(); minorUnit = money.minor_unit;
  await db.query("UPDATE public.property_owners SET repair_approval_threshold_minor=500000 WHERE org_id=$1 AND property_id=$2", [ORG_ID, money.property_id]);
  admin = { ...base, userId: USERS.admin, sessionId: await sessionRow(USERS.admin), kind: "staff", role: "admin", leaseId: null } as unknown as Session;
  alice = await tenant(USERS.tenant, lease);
  stranger = await tenant(USERS.tenant2, otherLease);
  roommate = (await party("co_tenant")).session;
  occupant = (await party("occupant")).session;
  archived = (await party("co_tenant", true)).session;
});

test.after(async () => {
  try { if (db) await db.end(); } finally { await clone?.cleanup(); }
});

test("B-088 ACLs: tables revoked with RLS on; only service_role executes the three gateways; helpers execute for nobody", async () => {
  for (const signature of GATEWAYS) for (const role of ["anon", "authenticated", "service_role", "public"]) {
    const ok = role === "public"
      ? (await db.query("SELECT EXISTS(SELECT 1 FROM pg_proc p,aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE p.oid=$1::regprocedure AND a.grantee=0) ok", [signature])).rows[0].ok
      : (await db.query("SELECT has_function_privilege($1,$2,'EXECUTE') ok", [role, signature])).rows[0].ok;
    assert.equal(ok, role === "service_role", `${role}: ${signature}`);
  }
  for (const signature of HELPERS) for (const role of ["anon", "authenticated", "service_role"]) {
    assert.equal((await db.query("SELECT has_function_privilege($1,$2,'EXECUTE') ok", [role, signature])).rows[0].ok, false, `${role}: ${signature}`);
  }
  for (const table of ["app.b088_visit_events", "app.b088_time_responses"]) {
    assert.equal((await db.query("SELECT relrowsecurity ok FROM pg_class WHERE oid=$1::regclass", [table])).rows[0].ok, true);
    for (const role of ["anon", "authenticated", "service_role"]) {
      assert.equal((await db.query("SELECT has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') ok", [role, table])).rows[0].ok, false, `${role} ${table}`);
    }
  }
  const config = (await db.query(`SELECT proname,proconfig,prosecdef FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname LIKE 'b088\\_%' ORDER BY proname`)).rows;
  for (const row of config) {
    // Spec-Change: review of #676 (CoS 2026-12-22): the three writes that name the reopen they answer wait 3 s for a lock like the other two.
    // Spec-Change: MGT-205-AC2, AC4 (CoS 2026-12-22): so do b088_staff_record_answer and b088_change_answer.
    // Spec-Change: MGT-205-AC8 (CoS 2026-12-23): and b088_staff_agree, which saves that answer together with the time.
    const writer = ["b088_record_visit", "b088_respond_time", "b088_choose_again", "b088_vendor_phone", "b088_staff_phone",
      "b088_staff_record_answer", "b088_change_answer", "b088_staff_agree"].includes(row.proname);
    assert.deepEqual(row.proconfig, writer ? ["search_path=pg_catalog, pg_temp", "lock_timeout=3s"] : ["search_path=pg_catalog, pg_temp"], row.proname);
    assert.equal(row.prosecdef, row.proname !== "b088_slots_ok", row.proname);
  }
});

test("B-088 history is append-only: UPDATE, DELETE and TRUNCATE are refused on both tables", async () => {
  const ticket = await report(alice, { choice: "home", slots: ["weekend"] });
  const f = await proposable(ticket);
  const p = await propose(f);
  assert.equal(await answer(alice, ticket, p, "accepted"), "recorded");
  for (const table of ["app.b088_visit_events", "app.b088_time_responses"]) {
    await assert.rejects(db.query(`UPDATE ${table} SET slots='{}' WHERE ticket_id=$1`, [ticket]), { code: "23514" });
    await assert.rejects(db.query(`DELETE FROM ${table} WHERE ticket_id=$1`, [ticket]), { code: "23514" });
    await assert.rejects(db.query(`TRUNCATE ${table}`), { code: "23514" });
  }
});

test("TEN-56-AC1: the tenant ticket and its visit choice are written in one transaction; invalid choices or flag OFF leave no ticket", async () => {
  const ticket = await report(alice, { choice: "home", slots: ["weekday_evening", "weekend"] });
  const rows = await visitRows(ticket);
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].choice, rows[0].slots, rows[0].reason, rows[0].actor], ["home", ["weekday_evening", "weekend"], "reported", USERS.tenant]);
  assert.equal(Number((await db.query("SELECT count(*) n FROM public.ticket_comments WHERE ticket_id=$1 AND status_to='open'", [ticket])).rows[0].n), 1);
  const entry = await report(alice, { choice: "authorised_entry", slots: [] });
  assert.deepEqual((await visitRows(entry)).map(r => [r.choice, r.slots]), [["authorised_entry", []]], "授權進入 may have no slots");
  // 在家 with no slot, an unknown or duplicate slot (bypassing the form): the gateway refuses, the whole ticket rolls back
  for (const slots of [[], ["midnight"], ["weekend", "weekend"], ["weekend", "weekday_day"]] as never[][]) {
    const title = `B-088 refused ${randomUUID()}`;
    await assert.rejects(createTicket(alice, { leaseId: lease, category: "plumbing", title, description: "x" },
      { choice: "home", slots, requestId: randomUUID() } as never));
    assert.equal(await ticketCount(title), 0, JSON.stringify(slots));
  }
  // brand_v3 OFF: refused, nothing written
  await db.query("UPDATE public.organizations SET feature_flags=feature_flags||'{\"brand_v3\":false}'::jsonb WHERE id=$1", [ORG_ID]);
  try {
    const title = `B-088 off ${randomUUID()}`;
    await assert.rejects(createTicket(alice, { leaseId: lease, category: "plumbing", title, description: "x" },
      { choice: "home", slots: ["weekend"], requestId: randomUUID() }), refused("errors.notFound"));
    assert.equal(await ticketCount(title), 0);
  } finally {
    await db.query("UPDATE public.organizations SET feature_flags=feature_flags||'{\"brand_v3\":true}'::jsonb WHERE id=$1", [ORG_ID]);
  }
  // a staff session cannot pass a visit choice
  await assert.rejects(createTicket(admin, { leaseId: lease, category: "plumbing", title: "x", description: "x" },
    { choice: "home", slots: ["weekend"], requestId: randomUUID() }), refused("errors.forbidden"));
  // without a visit choice createTicket is unchanged (no visit row)
  assert.deepEqual(await visitRows(await report(alice)), []);
});

test("4.0 form: a report sent twice with one request id is one repair, and the tenant who sent it finds that one again", async () => {
  const title = `B-088 again ${randomUUID()}`, requestId = randomUUID(), input = { leaseId: lease, category: "plumbing", title, description: "Synthetic leak" };
  const send = () => createTicket(alice, input, { choice: "home", slots: ["weekend"], requestId });
  const draft = { category: "plumbing", title: ` ${title} `, description: "Synthetic leak", visit: "home", slots: ["weekend"], requestId };
  assert.equal(await findSentReport(alice, lease, draft), null, "nothing was saved: the next try makes the repair");
  const first = await send();
  await assert.rejects(send(), refused("errors.required")); assert.equal(await ticketCount(title), 1);
  assert.equal(await findSentReport(alice, lease, draft), first);
  assert.equal(await findSentReport(alice, lease, { ...draft, title: `${title}x` }), null);
  assert.equal(await findSentReport((await party("co_tenant")).session, lease, draft), null, "a roommate's report is not mine");
  assert.equal(await findSentReport(admin, lease, draft), null);
});

test("B-088 fail-closed initial write: a refused or failing gateway call, or a failing role restore, aborts the transaction with nothing after it", async () => {
  for (const failure of ["refused", "gateway", "restore", "none"] as const) {
    const c = new Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    const title = `B-088 inject ${failure} ${randomUUID()}`;
    const log: string[] = [];
    try {
      await c.query("BEGIN");
      const ticket = (await c.query(`INSERT INTO public.maintenance_tickets(org_id,ticket_number,property_id,lease_id,title,status,reported_by_user)
        SELECT l.org_id,(SELECT coalesce(max(ticket_number),0)+1 FROM public.maintenance_tickets WHERE org_id=l.org_id),l.property_id,l.id,$2,'open',$3
        FROM public.leases l WHERE l.id=$1 RETURNING id::text`, [lease, title, USERS.tenant])).rows[0].id;
      await c.query("SELECT set_config('request.jwt.claim.sub',$1,true)", [USERS.tenant]);
      await c.query("SET LOCAL ROLE authenticated");
      const proxy = { query: async (sql: string, params?: unknown[]) => {
        log.push(sql);
        if (failure === "gateway" && sql.includes("b088_record_visit")) throw new Error("injected gateway failure");
        if (failure === "restore" && sql === "SET LOCAL ROLE authenticated") throw new Error("injected restore failure");
        return c.query(sql, params as never);
      } } as unknown as Client;
      const run = recordInitialVisitOn(proxy, alice, ticket, { choice: "home", slots: failure === "refused" ? [] : ["weekend"], requestId: randomUUID() });
      if (failure === "none") {
        await run;
        assert.equal((await c.query("SELECT current_user u")).rows[0].u, "authenticated", "the role is restored after a recorded write");
        await c.query("ROLLBACK");
        continue;
      }
      await assert.rejects(run);
      const last = log.at(-1) ?? "";
      assert.ok(failure === "restore" ? last === "SET LOCAL ROLE authenticated" : last.includes("b088_record_visit"), `${failure}: nothing ran after the failure (${last})`);
      if (failure === "refused") assert.ok(!log.includes("SET LOCAL ROLE authenticated"), "no restore after a refused write");
      await c.query("ROLLBACK");
    } finally { await c.end(); }
    assert.equal(await ticketCount(title), 0, `${failure}: no ticket`);
    assert.equal(Number((await db.query("SELECT count(*) n FROM app.b088_visit_events e JOIN public.maintenance_tickets t ON t.id=e.ticket_id WHERE t.title=$1", [title])).rows[0].n), 0);
  }
});

test("B-088 admission: only a live session of the tenant whose repair it is, primary or co-tenant", async () => {
  const ticket = await report(alice, { choice: "authorised_entry", slots: [] });
  const input = () => ({ ticketId: ticket, requestId: randomUUID(), slots: ["weekend" as const] });
  for (const s of [stranger, occupant, archived]) await assert.rejects(withdrawEntry(s, input()), refused("errors.notFound"));
  await assert.rejects(withdrawEntry(admin, input()), refused("errors.notFound"), "a staff session never uses the tenant gateway");
  const revoked = await tenant(USERS.tenant, lease);
  await db.query("UPDATE public.auth_sessions SET revoked_at=now() WHERE id=$1", [revoked.sessionId]);
  const expired = await tenant(USERS.tenant, lease);
  await db.query("UPDATE public.auth_sessions SET expires_at=now()-interval '1 minute' WHERE id=$1", [expired.sessionId]);
  for (const s of [revoked, expired]) await assert.rejects(withdrawEntry(s, input()), refused("errors.notFound"));
  // the stranger's own lease does not reveal this repair through the reader
  assert.deepEqual(await tenantVisits(stranger, otherLease, [ticket]), []);
  await assert.rejects(tenantVisits(stranger, lease, [ticket]), "not a party on this lease");
  // Spec-Change: PLT-60-AC14f-4, MGT-204-AC9b: only the tenant whose repair it is answers.
  await assert.rejects(withdrawEntry(roommate, input()), refused("errors.notFound"), "another tenant on the lease");
  assert.deepEqual(await visitRows(ticket).then(r => r.length), 1, "nothing was written");
  assert.equal(await withdrawEntry(alice, input()), "recorded");
  // Each tenant answers about their own repair.
  const theirs = await report(roommate, { choice: "authorised_entry", slots: [] });
  await assert.rejects(withdrawEntry(alice, { ...input(), ticketId: theirs }), refused("errors.notFound"), "the main tenant too");
  assert.equal(await withdrawEntry(roommate, { ...input(), ticketId: theirs }), "recorded", "a co-tenant, on their own repair");
});

test("B-088 session expiring while the caller waits on the ticket lock is refused by the post-lock re-check", async () => {
  const ticket = await report(alice, { choice: "authorised_entry", slots: [] });
  const short: Session = { ...alice, sessionId: await sessionRow(USERS.tenant, "1.5 seconds") };
  const holder = new Client({ connectionString: process.env.DATABASE_URL });
  await holder.connect();
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT 1 FROM public.maintenance_tickets WHERE id=$1 FOR UPDATE", [ticket]);
    const waiting = withdrawEntry(short, { ticketId: ticket, requestId: randomUUID(), slots: ["weekend"] });
    await new Promise(resolve => setTimeout(resolve, 2000));
    await holder.query("COMMIT");
    await assert.rejects(waiting, refused("errors.notFound"));
  } finally { await holder.end(); }
  assert.deepEqual((await visitRows(ticket)).map(r => r.reason), ["reported"]);
});

test("TEN-56-AC2 / AC9: 授權進入 saved with no slots, then withdrawn with any of the three kinds, becomes 在家 (who and when kept)", async () => {
  const ticket = await report(alice, { choice: "authorised_entry", slots: [] });
  assert.equal((await visitOf(alice, ticket)).choice, "authorised_entry");
  // Spec-Change: PLT-60-AC14f-4, MGT-204-AC9b: only the tenant whose repair it is answers.
  assert.equal(await withdrawEntry(alice, { ticketId: ticket, requestId: randomUUID(), slots: [] as never }), "rejected_invalid", "at least one slot");
  const requestId = randomUUID();
  assert.equal(await withdrawEntry(alice, { ticketId: ticket, requestId, slots: ["weekend"] }), "recorded", "a kind never ticked is accepted");
  assert.equal(await withdrawEntry(alice, { ticketId: ticket, requestId, slots: ["weekend"] }), "recorded", "replay of the same request");
  assert.equal(await withdrawEntry(alice, { ticketId: ticket, requestId, slots: ["weekday_day"] }), "rejected_invalid", "same request, other payload");
  const rows = await visitRows(ticket);
  assert.deepEqual(rows.map(r => [r.choice, r.slots, r.reason]), [["authorised_entry", [], "reported"], ["home", ["weekend"], "authorisation_withdrawn"]]);
  assert.equal(rows[1].actor, alice.userId, "the tenant who withdrew is recorded");
  assert.ok(rows[1].occurred_at instanceof Date);
  const v = await visitOf(alice, ticket);
  assert.deepEqual([v.choice, v.currentSlots], ["home", ["weekend"]]);
  assert.equal(await withdrawEntry(alice, { ticketId: ticket, requestId: randomUUID(), slots: ["weekend"] }), "rejected_conflict", "already 在家");
  const closed = await report(alice, { choice: "authorised_entry", slots: [] });
  await db.query("UPDATE public.maintenance_tickets SET status='closed',closed_at=now() WHERE id=$1", [closed]);
  assert.equal(await withdrawEntry(alice, { ticketId: closed, requestId: randomUUID(), slots: ["weekend"] }), "rejected_conflict", "closed repair");
});

test("TEN-56-AC3 (r1 #1): agreement exists only through the tenant's 「可以」 on the same proposal; staff confirmation is never tenant agreement", async () => {
  const ticket = await report(alice, { choice: "home", slots: ["weekday_day", "weekend"] });
  const f = await proposable(ticket);
  assert.equal((await visitOf(alice, ticket)).state, "none");
  const p1 = await propose(f);
  let v = await visitOf(alice, ticket);
  assert.deepEqual([v.state, v.appointmentId, Date.parse(v.start!), v.timezone], ["question", p1, Date.parse(P1.start), "Asia/Taipei"]);
  await staffConfirm(f); // same time, no tenant answer
  assert.equal((await visitOf(alice, ticket)).state, "question", "a same-time company_confirmed is not agreement");
  assert.equal(await answer(alice, ticket, p1, "accepted", ["weekend"]), "rejected_invalid", "「可以」 carries no slots");
  assert.equal(await answer(alice, ticket, p1, "accepted"), "recorded");
  v = await visitOf(alice, ticket);
  assert.deepEqual([v.state, v.appointmentId], ["agreed", p1]);
  await staffConfirm(f);
  assert.equal((await visitOf(alice, ticket)).state, "agreed");
  // Spec-Change: PLT-60-AC14f-4, MGT-204-AC9b: only the tenant whose repair it is answers.
  assert.equal(await answer(alice, ticket, p1, "accepted"), "rejected_conflict", "a second 「可以」");
  for (const [response, slots] of [["accepted", []], ["change_requested", ["weekend"]]] as const) {
    await assert.rejects(answer(roommate, ticket, p1, response, [...slots]), refused("errors.notFound"), "another tenant on the lease");
  }
  assert.equal((await visitOf(alice, ticket)).state, "agreed", "unchanged");
  // a staff-fixed different time voids the proposal on the tenant side
  const other = await report(alice, { choice: "home", slots: ["weekend"] });
  const g = await proposable(other);
  const q1 = await propose(g);
  await staffConfirm(g, P2);
  assert.equal((await visitOf(alice, other)).state, "none");
  assert.equal(await answer(alice, other, q1, "accepted"), "rejected_conflict");
  // nothing here wrote b013 rows other than the writers' own, or changed the ticket
  assert.deepEqual((await db.query("SELECT event_kind FROM app.b013_repair_appointments WHERE ticket_id=$1 ORDER BY occurred_at,id", [ticket])).rows.map(r => r.event_kind),
    ["vendor_proposed", "company_confirmed", "company_confirmed"]);
  assert.equal((await db.query("SELECT status::text s FROM public.maintenance_tickets WHERE id=$1", [ticket])).rows[0].s, "open");
});

test("TEN-56-AC9: 「換個時間」 takes any of the three kinds, on a question or an agreed time; waiting until the vendor proposes again", async () => {
  const ticket = await report(alice, { choice: "home", slots: ["weekday_day"] });
  const f = await proposable(ticket);
  const p1 = await propose(f);
  assert.equal(await answer(alice, ticket, p1, "change_requested", []), "rejected_invalid", "slots required");
  assert.equal(await answer(alice, ticket, p1, "change_requested", ["midnight" as never]), "rejected_invalid");
  assert.equal(await answer(alice, ticket, p1, "change_requested", ["weekend"]), "recorded", "a kind never ticked is accepted");
  let v = await visitOf(alice, ticket);
  assert.deepEqual([v.state, v.appointmentId, v.start, v.currentSlots], ["waiting", null, null, ["weekend"]]);
  assert.equal(await answer(alice, ticket, p1, "accepted"), "rejected_conflict", "no 「可以」 after 「換個時間」");
  const p2 = await propose(f, P2);
  v = await visitOf(alice, ticket);
  assert.deepEqual([v.state, v.appointmentId, v.currentSlots], ["question", p2, ["weekend"]]);
  assert.equal(await answer(alice, ticket, p1, "accepted"), "rejected_conflict", "an older proposal");
  assert.equal(await answer(alice, ticket, p2, "accepted"), "recorded");
  assert.equal(await answer(alice, ticket, p2, "change_requested", ["weekday_evening", "weekend"]), "recorded", "「換個時間」 on an agreed time");
  v = await visitOf(alice, ticket);
  assert.deepEqual([v.state, v.currentSlots], ["waiting", ["weekday_evening", "weekend"]]);
  const requestId = randomUUID();
  const p3 = await propose(f);
  assert.equal(await answer(alice, ticket, p3, "accepted", [], requestId), "recorded");
  assert.equal(await answer(alice, ticket, p3, "accepted", [], requestId), "recorded", "replay");
  assert.equal(await answer(alice, ticket, p3, "change_requested", ["weekend"], requestId), "rejected_invalid", "same request, other payload");
});

test("TEN-56-AC9 (r3): a pre-B-088 repair with no visit row asks as 在家; after 「換個時間」 to {weekend} the next proposal pre-selects 週末", async () => {
  const ticket = await report(alice); // no visit row
  const f = await proposable(ticket);
  const p1 = await propose(f);
  let v = await visitOf(alice, ticket);
  assert.deepEqual([v.choice, v.slots, v.state, v.currentSlots], [null, null, "question", []], "none selected: no visit row, no earlier 換個時間");
  assert.equal(await answer(alice, ticket, p1, "change_requested", ["weekend"]), "recorded");
  await propose(f, P2);
  v = await visitOf(alice, ticket);
  assert.deepEqual([v.state, v.currentSlots], ["question", ["weekend"]]);
});

test("TEN-56-AC3: under 授權進入 the tenant is only informed; a withdrawal voids earlier proposals; answers refused on ended repairs", async () => {
  const ticket = await report(alice, { choice: "authorised_entry", slots: [] });
  const f = await proposable(ticket);
  const p1 = await propose(f);
  const v = await visitOf(alice, ticket);
  assert.deepEqual([v.state, v.appointmentId, Date.parse(v.start!)], ["informed", null, Date.parse(P1.start)]);
  assert.equal(await answer(alice, ticket, p1, "accepted"), "rejected_conflict", "informed only");
  assert.equal(await withdrawEntry(alice, { ticketId: ticket, requestId: randomUUID(), slots: ["weekend"] }), "recorded");
  assert.equal((await visitOf(alice, ticket)).state, "none", "the withdrawal voids the earlier proposal");
  assert.equal(await answer(alice, ticket, p1, "accepted"), "rejected_conflict");
  const p2 = await propose(f, P2);
  assert.equal((await visitOf(alice, ticket)).state, "question", "a new proposal after the withdrawal is a question");
  for (const status of ["resolved", "closed", "cancelled"]) {
    await db.query("UPDATE public.maintenance_tickets SET status=$2::ticket_status WHERE id=$1", [ticket, status]);
    assert.equal(await answer(alice, ticket, p2, "accepted"), "rejected_conflict", status);
  }
});

test("PR-008 (CEO Q5): with brand_v3 ON and the tenant_visit item flag OFF (org override or platform), nothing is written or read", async () => {
  const ticket = await report(alice, { choice: "authorised_entry", slots: [] });
  const before = await visitRows(ticket);
  const audit = async () => Number((await db.query("SELECT count(*) n FROM public.audit_log")).rows[0].n);
  for (const off of ["org", "platform", "seeded"] as const) {
    if (off === "org") await db.query("UPDATE public.organizations SET feature_flags=feature_flags||'{\"tenant_visit\":false}'::jsonb WHERE id=$1", [ORG_ID]);
    if (off === "platform") await db.query("UPDATE public.platform_settings SET value=jsonb_build_object('enabled',false,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='tenant_visit'", [ORG_ID]);
    if (off === "seeded") await db.query(`UPDATE public.platform_settings SET value='{"enabled":true,"allowed_org_ids":[]}'::jsonb WHERE key='tenant_visit'`);
    try {
      const audits = await audit();
      const title = `B-088 item off ${off} ${randomUUID()}`;
      await assert.rejects(createTicket(alice, { leaseId: lease, category: "plumbing", title, description: "x" },
        { choice: "home", slots: ["weekend"], requestId: randomUUID() }), refused("errors.notFound"), off);
      assert.equal(await ticketCount(title), 0, `${off}: no ticket`);
      assert.equal(await withdrawEntry(alice, { ticketId: ticket, requestId: randomUUID(), slots: ["weekend"] }), "rejected_disabled", off);
      assert.equal(await respondTime(alice, { ticketId: ticket, requestId: randomUUID(), appointmentId: randomUUID(), response: "accepted", slots: [] }), "rejected_disabled", off);
      assert.deepEqual(await tenantVisits(alice, lease, [ticket]), [], `${off}: the reader answers NULL`);
      assert.deepEqual(await visitRows(ticket), before, `${off}: no visit row`);
      assert.equal(await audit(), audits, `${off}: no audit row`);
    } finally {
      await db.query("UPDATE public.organizations SET feature_flags=feature_flags||'{\"tenant_visit\":true}'::jsonb WHERE id=$1", [ORG_ID]);
      await db.query("UPDATE public.platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='tenant_visit'", [ORG_ID]);
    }
  }
});

test("B-088 reader: times and states only; other leases' ids omitted; flag OFF → nothing", async () => {
  const ticket = await report(alice, { choice: "home", slots: ["weekend"] });
  const f = await proposable(ticket);
  const appointmentId = await propose(f);
  const theirs = await createTicket(stranger, { leaseId: otherLease, category: "plumbing", title: "Theirs", description: "x" });
  const raw = (await (async () => {
    const c = await serviceConnection(alice);
    try { return (await c.query("SELECT app.b088_tenant_visits($1,$1,'live',$2,false,$3,$4::uuid[]) r", [ORG_ID, alice.sessionId, lease, [ticket, theirs]])).rows[0].r; }
    finally { await c.query("ROLLBACK"); await c.end(); }
  })());
  assert.equal(raw.length, 1, "the other lease's ticket is silently omitted");
  assert.deepEqual(Object.keys(raw[0]).sort(), ["appointment_id", "auto_slot", "choice", "chosen_at", "current_slots", "end", "phone_agreed", "proposal_reason", "slots", "start", "state", "ticket_id", "timezone"]);
  // The entire projection must equal the admitted synthetic facts, not just have permitted keys.
  // A short decimal substring such as "100" is not proof of an estimate amount: a legitimate generated UUID
  // or timestamp can contain it. Check the exact allowed values and keep the distinct private identifiers.
  const visits = await visitRows(ticket);
  assert.equal(visits.length, 1, "one chosen visit fixture");
  const [chosen] = visits;
  const normalizeTimestamp = (value: unknown) => {
    assert.equal(typeof value, "string");
    assert.match(value as string, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/);
    return new Date(value as string).toISOString();
  };
  assert.deepEqual({
    ...raw[0], chosen_at: normalizeTimestamp(raw[0].chosen_at), start: normalizeTimestamp(raw[0].start),
    end: normalizeTimestamp(raw[0].end),
  }, {
    ticket_id: ticket, choice: "home", chosen_at: new Date(chosen.occurred_at).toISOString(),
    slots: ["weekend"], current_slots: ["weekend"], state: "question", appointment_id: appointmentId,
    start: P1.start, end: P1.end, timezone: "Asia/Taipei",
    // This uses the existing legacy proposal fixture, not the new auto-slot or phone-confirmation writer.
    proposal_reason: null, phone_agreed: false, auto_slot: null,
  });
  assert.ok(!Object.values(raw[0]).some(value => value === 100 || value === "100"), "estimate amount not projected");
  const json = JSON.stringify(raw);
  for (const leak of [f.job, "B-088 vendor", "+886900000088", USERS.admin, f.version]) assert.ok(!json.includes(leak), leak);
  await db.query("UPDATE public.organizations SET feature_flags=feature_flags||'{\"brand_v3\":false}'::jsonb WHERE id=$1", [ORG_ID]);
  try {
    assert.deepEqual(await tenantVisits(alice, lease, [ticket]), []);
    assert.equal(await withdrawEntry(alice, { ticketId: ticket, requestId: randomUUID(), slots: ["weekend"] }), "rejected_disabled");
  } finally {
    await db.query("UPDATE public.organizations SET feature_flags=feature_flags||'{\"brand_v3\":true}'::jsonb WHERE id=$1", [ORG_ID]);
  }
});

test("B-088 concurrency: tenant answers serialize with the real vendor and staff appointment writers on the ticket row lock", async () => {
  const ticket = await report(alice, { choice: "home", slots: ["weekend"] });
  const f = await proposable(ticket);
  const p1 = await propose(f);
  // (a) the tenant holds the lock; the real vendor writer waits until the tenant commits
  const tenantConn = await serviceConnection(alice);
  const vendor = new Client({ connectionString: process.env.DATABASE_URL });
  await vendor.connect();
  try {
    const r = (await tenantConn.query(respondSql, [ORG_ID, ORG_ID, alice.sessionId, ticket, randomUUID(), p1, "accepted", []])).rows[0].r;
    assert.equal(r.status, "recorded");
    await vendor.query("BEGIN"); await vendor.query("SET LOCAL ROLE service_role");
    const pid = (await vendor.query("SELECT pg_backend_pid() pid")).rows[0].pid;
    const proposing = vendor.query(`SELECT app.b013_record_vendor_appointment($1,$2,$3,$4,$5,'vendor_proposed',$6,$7,NULL,NULL,NULL,$8) r`,
      [ORG_ID, f.job, hashVendorToken(f.token), randomUUID(), f.version, P2.start, P2.end, createHash("sha256").update(randomUUID()).digest()]);
    assert.ok(await waitingOnLock(pid), "the vendor writer waits on the tenant's ticket lock");
    await tenantConn.query("COMMIT");
    assert.equal((await proposing).rows[0].r.status, "recorded");
    await vendor.query("COMMIT");
  } finally { await tenantConn.end(); await vendor.end(); }
  const p2 = (await visitOf(alice, ticket)).appointmentId!;
  assert.notEqual(p2, p1);
  // (b) the vendor holds the lock with a newer proposal; the tenant's answer to the older one waits, then is stale
  const vendor2 = new Client({ connectionString: process.env.DATABASE_URL });
  await vendor2.connect();
  const late = await serviceConnection(alice);
  try {
    await vendor2.query("BEGIN"); await vendor2.query("SET LOCAL ROLE service_role");
    assert.equal((await vendor2.query(`SELECT app.b013_record_vendor_appointment($1,$2,$3,$4,$5,'vendor_proposed',$6,$7,NULL,NULL,NULL,$8) r`,
      [ORG_ID, f.job, hashVendorToken(f.token), randomUUID(), f.version, P1.start, P1.end, createHash("sha256").update(randomUUID()).digest()])).rows[0].r.status, "recorded");
    const pid = (await late.query("SELECT pg_backend_pid() pid")).rows[0].pid;
    const answering = late.query(respondSql, [ORG_ID, ORG_ID, alice.sessionId, ticket, randomUUID(), p2, "accepted", []]);
    assert.ok(await waitingOnLock(pid), "the tenant waits on the vendor's ticket lock");
    await vendor2.query("COMMIT");
    assert.equal((await answering).rows[0].r.status, "rejected_conflict", "the answer is checked against the proposal committed first");
    await late.query("COMMIT");
  } finally { await vendor2.end(); await late.end(); }
  // (c) the real staff writer holds the lock; the tenant waits and then answers the still-current proposal
  const p3 = (await visitOf(alice, ticket)).appointmentId!;
  const staff = new Client({ connectionString: process.env.DATABASE_URL });
  await staff.connect();
  const third = await serviceConnection(alice);
  try {
    await staff.query("BEGIN");
    await staff.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claim.role','service_role',true)", [USERS.admin]);
    await staff.query("SET LOCAL ROLE service_role");
    assert.equal((await staff.query(`SELECT app.b013_record_appointment($1,$1,'live',$2,$3,$4,$5,'company_confirmed',NULL,NULL,$6,$7,$8,NULL) r`,
      [ORG_ID, admin.sessionId, randomUUID(), f.version, f.job, P1.start, P1.end, createHash("sha256").update(randomUUID()).digest()])).rows[0].r.status, "recorded");
    const pid = (await third.query("SELECT pg_backend_pid() pid")).rows[0].pid;
    const answering = third.query(respondSql, [ORG_ID, ORG_ID, alice.sessionId, ticket, randomUUID(), p3, "accepted", []]);
    assert.ok(await waitingOnLock(pid), "the tenant waits on the staff writer's ticket lock");
    await staff.query("COMMIT");
    assert.equal((await answering).rows[0].r.status, "recorded", "a same-time staff confirmation does not void the proposal");
    await third.query("COMMIT");
  } finally { await staff.end(); await third.end(); }
  assert.equal((await visitOf(alice, ticket)).state, "agreed");
});

test("B-088 concurrency: a withdrawal racing an answer, and the same tenant answering twice at once, give exactly one outcome", async () => {
  // Spec-Change: PLT-60-AC14f-4, MGT-204-AC9b: only the tenant whose repair it is answers.
  // The same tenant on two devices: a withdrawal vs 「可以」 on an informed proposal
  const ticket = await report(alice, { choice: "authorised_entry", slots: [] });
  const f = await proposable(ticket);
  const p1 = await propose(f);
  const a = await serviceConnection(alice), b = await serviceConnection(alice);
  try {
    const w = (await a.query("SELECT app.b088_record_visit($1,$1,'live',$2,false,$3,$4,'authorisation_withdrawn','home',$5::text[]) r",
      [ORG_ID, alice.sessionId, ticket, randomUUID(), ["weekend"]])).rows[0].r;
    assert.equal(w.status, "recorded");
    const pid = (await b.query("SELECT pg_backend_pid() pid")).rows[0].pid;
    const answering = b.query(respondSql, [ORG_ID, ORG_ID, alice.sessionId, ticket, randomUUID(), p1, "accepted", []]);
    assert.ok(await waitingOnLock(pid));
    await a.query("COMMIT");
    assert.equal((await answering).rows[0].r.status, "rejected_conflict", "the withdrawal voided the proposal");
    await b.query("COMMIT");
  } finally { await a.end(); await b.end(); }
  // two answers to the same proposal at the same time
  const shared = await report(alice, { choice: "home", slots: ["weekend"] });
  const g = await proposable(shared);
  const q1 = await propose(g);
  const c1 = await serviceConnection(alice), c2 = await serviceConnection(alice);
  try {
    const first = (await c1.query(respondSql, [ORG_ID, ORG_ID, alice.sessionId, shared, randomUUID(), q1, "accepted", []])).rows[0].r;
    const pid = (await c2.query("SELECT pg_backend_pid() pid")).rows[0].pid;
    const second = c2.query(respondSql, [ORG_ID, ORG_ID, alice.sessionId, shared, randomUUID(), q1, "accepted", []]);
    assert.ok(await waitingOnLock(pid));
    await c1.query("COMMIT");
    assert.deepEqual([first.status, (await second).rows[0].r.status], ["recorded", "rejected_conflict"]);
    await c2.query("COMMIT");
  } finally { await c1.end(); await c2.end(); }
  assert.equal(Number((await db.query("SELECT count(*) n FROM app.b088_time_responses WHERE appointment_id=$1", [q1])).rows[0].n), 1);
});
