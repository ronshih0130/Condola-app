import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { svc } from "./db";
import { FlowError } from "./errors";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";
import { hashVendorToken, newVendorToken } from "./vendor-repair-rules";
import { loadVendorJob } from "./vendor-repair";
import {
  loadStaffVisit, loadVendorVisit, proposeVendorVisit, recordStaffPhone, recordVendorPhone, VENDOR_VISIT_EXTENDED_KEYS,
} from "./b095-vendor-visit";

// B-095 VEN-VISIT S1 on a cloned disposable database: the real app.b095_* gateways, the real B-105 admission, the real
// B-088 tenant gateways and the real B-013 writers. VEN-27-AC1…AC4 / AC6 data, MGT-146-AC1 / AC2 / AC4, TEN-56-AC3.
// Run: CONDOLA_RLS_DISPOSABLE=YES DATABASE_URL=… (never staging). Synthetic users only.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
type Q = Pick<Client, "query">;
const ORG_FLAGS = { vendor_dispatch: true, vendor_link: true, brand_v2: true, brand_v3: true, vendor_job_v3: true, tenant_visit: true,
  repair_approvals: true };
const ON = { enabled: true, allowed_org_ids: [ORG_ID] };
const admin: Session = { userId: USERS.admin, sessionId: randomUUID(), orgId: ORG_ID, liveOrgId: ORG_ID, role: "admin", kind: "staff",
  name: "Staff", email: "staff@example.test", environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
let currency = "", minorUnit = 0, tenantSession = "";
let lease: { id: string; property: string; unit: string | null; room: string | null; contact: string; user: string; phone: string; name: string };
const brandEnv = process.env.BRAND_V2;
// Spec-Change B118: the original S1 question tests explicitly use outside
// slot hours; their acceptance/change/concurrency assertions remain intact.
const T1 = new Date(Date.now() + 8 * 86400000).toISOString().slice(0, 10) + "T14:00:00.000Z";
const T2 = new Date(Date.now() + 9 * 86400000).toISOString().slice(0, 10) + "T15:00:00.000Z";
type Fixture = { ticket: string; job: string; token: string; contact: string; version: string | null };

async function setPlatform(key: string, value: unknown, client: Q = db) {
  await client.query(`INSERT INTO public.platform_settings(key,value) VALUES($1,$2::jsonb)
    ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`, [key, JSON.stringify(value)]);
}
async function orgFlags(org: string, patch: Record<string, unknown>, client: Q = db) {
  await client.query("UPDATE public.organizations SET feature_flags=feature_flags||$2::jsonb WHERE id=$1", [org, JSON.stringify(patch)]);
}
async function session(user: string, extra = "") {
  const id = randomUUID();
  await db.query(`INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at${extra ? ",revoked_at" : ""})
    VALUES($1,$2,$3,clock_timestamp()+interval '1 hour'${extra ? ",clock_timestamp()" : ""})`, [id, user, hash(randomUUID())]);
  return id;
}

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
  await db.query("UPDATE public.organizations SET plan_tier='beta' WHERE id=ANY($1::uuid[])", [[ORG_ID, ORG2_ID]]);
  for (const org of [ORG_ID, ORG2_ID]) await orgFlags(org, ORG_FLAGS);
  for (const k of ["vendor_job_v3", "vendor_link", "tenant_visit", "repair_approvals"]) await setPlatform(k, ON);
  const row = (await db.query(`SELECT l.id,l.property_id,l.unit_id,l.target_room_id,c.id contact,c.user_id::text uid,c.phone_e164,c.display_name
    FROM public.leases l JOIN public.lease_parties lp ON lp.org_id=l.org_id AND lp.lease_id=l.id AND lp.role='primary'
    JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id AND c.is_tenant AND c.archived_at IS NULL
     AND c.phone_e164 IS NOT NULL AND c.user_id IS NOT NULL
    WHERE l.org_id=$1 AND l.status::text<>'draft' ORDER BY l.id LIMIT 1`, [ORG_ID])).rows[0];
  assert.ok(row, "a seeded lease with a signed-up primary tenant who has a phone");
  lease = { id: row.id, property: row.property_id, unit: row.unit_id, room: row.target_room_id, contact: row.contact, user: row.uid,
    phone: row.phone_e164, name: row.display_name };
  const money = (await db.query(`SELECT p.currency::text currency,r.minor_unit FROM public.properties p
    JOIN public.organizations o ON o.id=p.org_id JOIN app.b013_regional_defaults r ON r.country_code=o.country_code::text AND r.currency=p.currency
    WHERE p.id=$1`, [lease.property])).rows[0];
  currency = money.currency.trim(); minorUnit = money.minor_unit;
  // One current owner with an approval threshold (as in the B-097 test), so an estimate over it waits for the owner.
  const owner = (await db.query(`SELECT po.id FROM public.property_owners po WHERE po.org_id=$1 AND po.property_id=$2
    ORDER BY po.id LIMIT 1`, [ORG_ID, lease.property])).rows[0];
  assert.ok(owner, "the lease property has an owner");
  await db.query(`UPDATE public.property_owners SET effective_from=CURRENT_DATE-1,effective_to=CURRENT_DATE
    WHERE org_id=$1 AND property_id=$2 AND id<>$3`, [ORG_ID, lease.property, owner.id]);
  await db.query(`UPDATE public.property_owners SET repair_approval_threshold_minor=500000,effective_from=CURRENT_DATE-1,effective_to=NULL
    WHERE id=$1`, [owner.id]);
  await db.query(`INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`,
    [admin.sessionId, USERS.admin, hash(randomUUID())]);
  tenantSession = await session(lease.user);
});

test.after(async () => {
  if (brandEnv === undefined) delete process.env.BRAND_V2; else process.env.BRAND_V2 = brandEnv;
  try { if (db) await db.end(); } finally { await clone?.cleanup(); }
});

async function vendorContact(org = ORG_ID) {
  return (await db.query(`INSERT INTO public.contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade)
    VALUES($1,true,$2,'+886900000095','plumbing') RETURNING id::text`, [org, `B-095 師傅 ${randomUUID().slice(0, 6)}`])).rows[0].id as string;
}
/** A repair on the seeded lease reported by its tenant, with an assigned vendor's accepted case-collaboration job, a current
 * estimate version (under the owner threshold unless `amount` says otherwise) and a 在家 visit choice. */
async function fixture(opts: { choice?: "home" | "authorised_entry" | null; accept?: "accepted" | "declined" | null; estimate?: boolean;
  amount?: number; org?: string } = {}): Promise<Fixture> {
  const org = opts.org ?? ORG_ID;
  const ticket = randomUUID(), job = randomUUID(), token = newVendorToken();
  const contact = await vendorContact(org);
  const place = org === ORG_ID ? lease.property
    : (await db.query("SELECT id FROM public.properties WHERE org_id=$1 AND archived_at IS NULL ORDER BY id LIMIT 1", [org])).rows[0].id;
  const onLease = org === ORG_ID;
  assert.equal((await db.query(`INSERT INTO public.maintenance_tickets
    (id,org_id,ticket_number,property_id,unit_id,room_id,lease_id,reported_by_contact_id,reported_by_user,category,priority,status,title,cost_bearer,owner_approval,assigned_vendor_contact_id)
    SELECT $1,$2,(SELECT coalesce(max(ticket_number),0)+1 FROM public.maintenance_tickets WHERE org_id=$2),
      $3,$5,$6,$7,$8,$9,category,priority,'assigned','廚房水龍頭漏水',cost_bearer,owner_approval,$4
    FROM public.maintenance_tickets WHERE org_id=$10 ORDER BY id LIMIT 1`,
  [ticket, org, place, contact, onLease ? lease.unit : null, onLease ? lease.room : null, onLease ? lease.id : null,
    onLease ? lease.contact : null, onLease ? lease.user : null, ORG_ID])).rowCount, 1);
  await db.query(`INSERT INTO public.repair_vendor_jobs
    (id,org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,created_by,
     scope,sharing_approved_at,sharing_approved_by,shared_description,vendor_contact_id)
    VALUES($1,$2,$3,'B-095 vendor','+886900000095','平日白天',$4,clock_timestamp()+interval '1 day',$6,
     'case_collaboration',clock_timestamp(),NULL,'廚房水龍頭漏水',$5)`, [job, org, ticket, hashVendorToken(token), contact, USERS.admin]);
  const decision = opts.accept === undefined ? "accepted" : opts.accept;
  if (decision) await db.query("INSERT INTO app.b105_vendor_job_decisions(vendor_job_id,org_id,ticket_id,decision,request_id) VALUES($1,$2,$3,$4,$5)",
    [job, org, ticket, decision, randomUUID()]);
  const choice = opts.choice === undefined ? "home" : opts.choice;
  if (choice && onLease) await visit(ticket, choice, choice === "home" ? ["weekday_day", "weekend"] : [], "reported");
  let version: string | null = null;
  if (opts.estimate !== false && onLease) version = await estimate(ticket, opts.amount ?? 100);
  return { ticket, job, token, contact, version };
}
async function visit(ticket: string, choice: string, slots: string[], reason: string) {
  await db.query(`INSERT INTO app.b088_visit_events(org_id,ticket_id,lease_id,choice,slots,reason,actor_user_id,actor_contact_id,request_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [ORG_ID, ticket, lease.id, choice, slots, reason, lease.user, lease.contact, randomUUID()]);
}
async function estimate(ticket: string, amount: number) {
  const r = await svc(USERS.admin, async client => (await client.query(`SELECT app.b013_submit_estimate(
      $1::uuid,$1::uuid,'live',$2::uuid,$3::uuid,$4::uuid,NULL,$7::bigint,$5::text,$6::smallint,'Repair tap','[]'::jsonb,$8::bytea) r`,
  [ORG_ID, admin.sessionId, randomUUID(), ticket, currency, minorUnit, amount, createHash("sha256").update(ticket + amount).digest()])).rows[0].r);
  assert.equal(r.status, "recorded");
  return String(r.version_id);
}
/** Runs with the company's vendor_estimates switched on. */
async function estimatesOn(run: () => Promise<void>) {
  await setPlatform("vendor_estimates", ON);
  await orgFlags(ORG_ID, { vendor_estimates: true });
  try { await run(); } finally {
    await orgFlags(ORG_ID, { vendor_estimates: false });
    await setPlatform("vendor_estimates", { enabled: false, allowed_org_ids: [] });
  }
}
const propose = (f: Fixture, start = T1, reason: string | null = null, requestId = randomUUID()) =>
  proposeVendorVisit(f.token, { requestId, start, reason });
const vendorPhone = (f: Fixture, start = T1, requestId = randomUUID()) => recordVendorPhone(f.token, { requestId, start });
const staffPhone = (ticketId: string, start = T1, requestId = randomUUID(), s: Session = admin) => recordStaffPhone(s, { ticketId, requestId, start });
const staffSql = (user: string | null, sessionId: string, org: string, ticket: string, start = T1, request = randomUUID()) => svc(user, async client =>
  (await client.query("SELECT app.b095_staff_record_phone($1,$1,'live',$2,false,$3,$4::uuid,$5::timestamptz) r", [org, sessionId, ticket, request, start])).rows[0].r);
const vendorSql = (tokenHash: string, start = T1, request: string | null = randomUUID()) => svc(null, async client =>
  (await client.query("SELECT app.b095_vendor_propose($1,false,$2::uuid,$3::timestamptz,NULL) r", [tokenHash, request, start])).rows[0].r);
const tenantVisit = async (ticket: string) => (await svc(lease.user, async client => (await client.query(
  "SELECT app.b088_tenant_visits($1,$1,'live',$2,false,$3,$4::uuid[]) r", [ORG_ID, tenantSession, lease.id, [ticket]])).rows[0].r))[0];
const respondSql = "SELECT app.b088_respond_time($1,$1,'live',$2,false,$3,$4,$5,$6,$7::text[]) r";
const respond = (ticket: string, appointment: string, response: "accepted" | "change_requested", slots: string[] = []) =>
  svc(lease.user, async client => (await client.query(respondSql, [ORG_ID, tenantSession, ticket, randomUUID(), appointment, response, slots])).rows[0].r);
const notFound = (e: unknown) => e instanceof FlowError && e.key === "errors.notFound";
const forbidden = (e: unknown) => e instanceof FlowError && e.key === "errors.forbidden";
const sqlRefused = (e: unknown) => ((e as { cause?: { code?: string } }).cause?.code ?? (e as { code?: string }).code) === "42501";
const recorded = (r: unknown) => { assert.equal((r as { status: string }).status, "recorded", JSON.stringify(r)); return (r as { appointmentId: string }).appointmentId; };

const SNAPSHOT = ["app.b095_requests", "app.b095_time_agreements", "app.b013_repair_appointments", "public.maintenance_tickets",
  "public.audit_log", "app.b088_time_responses", "app.b088_visit_events", "app.b013_repair_commands"];
async function snapshot(client: Q = db) {
  const out: Record<string, string> = {};
  for (const table of SNAPSHOT) {
    out[table] = (await client.query(`SELECT md5(coalesce(string_agg(row_to_json(r)::text,'' ORDER BY row_to_json(r)::text),'')) h FROM ${table} r`)).rows[0].h;
  }
  return out;
}
/** Every outbound queue: notifications, deliveries and attempts, push reservations and claims, LINE and mail logs (as B-097). */
const OUTBOUND = ["app.b013_repair_event_outbox", "app.b014_report_delivery_events", "app.b028_delivery_attempt_events", "app.b028_delivery_attempts",
  "app.b028_delivery_on_transitions", "app.b028_notification_event_recipients", "app.b028_notification_events", "app.b033_push_fallbacks",
  "app.b033_push_reservations", "app.b033_org_push_budgets", "app.b037_rent_push_claims", "app.b038_repair_pushes", "public.deliveries",
  "public.email_log", "public.line_push_usage", "public.messages", "public.notifications"];
async function outbound() {
  const out: Record<string, string> = {};
  for (const table of OUTBOUND) {
    out[table] = (await db.query(`SELECT count(*)::text||':'||md5(coalesce(string_agg(row_to_json(r)::text,'' ORDER BY row_to_json(r)::text),'')) h FROM ${table} r`)).rows[0].h;
  }
  return out;
}
async function holder() {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  await c.query("BEGIN");
  return c;
}
async function serviceConnection(user: string | null) {
  const c = await holder();
  if (user) await c.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claim.role','service_role',true)", [user]);
  await c.query("SET LOCAL ROLE service_role");
  return c;
}
async function waitingOnLock(pid: number) {
  for (let i = 0; i < 150; i++) {
    const r = await db.query("SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1", [pid]);
    if (r.rows[0]?.wait_event_type === "Lock") return true;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return false;
}
const pidOf = async (c: Client) => (await c.query("SELECT pg_backend_pid() pid")).rows[0].pid as number;

const GATEWAYS = ["app.b095_vendor_propose(text,boolean,uuid,timestamptz,text)", "app.b095_vendor_record_phone(text,boolean,uuid,timestamptz)",
  "app.b095_staff_record_phone(uuid,uuid,text,uuid,boolean,uuid,uuid,timestamptz)", "app.b095_vendor_visit(text,boolean)",
  "app.b095_staff_visit(uuid,uuid,text,uuid,boolean,uuid)"];
const HELPERS = ["app.b095_enabled(uuid,boolean)", "app.b095_blocker(uuid,uuid,text,uuid)", "app.b095_legacy_proposal_closed(uuid)",
  "app.b095_record(uuid,uuid,uuid,uuid,uuid,text,timestamptz,text,text,uuid,uuid,uuid,uuid,jsonb)",
  "app.b095_vendor_write(text,boolean,uuid,text,timestamptz,text)"];
const REPLACED = {
  "app.b088_time_state(uuid,uuid)": { config: ["search_path=pg_catalog, pg_temp"], acl: ["OWNER=X/OWNER"] },
  "app.b013_record_vendor_appointment(uuid,uuid,text,uuid,uuid,text,timestamptz,timestamptz,timestamptz,timestamptz,text,bytea)":
    { config: ["search_path=pg_catalog, app", "lock_timeout=3s"], acl: ["OWNER=X/OWNER", "service_role=X/OWNER"] },
  "app.b013_record_appointment(uuid,uuid,text,uuid,uuid,uuid,uuid,text,timestamptz,timestamptz,timestamptz,timestamptz,bytea,text)":
    { config: ["search_path=pg_catalog, app", "lock_timeout=3s"], acl: ["OWNER=X/OWNER", "service_role=X/OWNER"] },
};

test("privileges: five service-only gateways, five no-EXECUTE helpers, two revoked append-only tables; writers bound to 3s", async () => {
  for (const role of ["anon", "authenticated", "service_role"]) {
    for (const signature of GATEWAYS) {
      assert.equal((await db.query("SELECT has_function_privilege($1,$2,'EXECUTE') ok", [role, signature])).rows[0].ok, role === "service_role", `${role} ${signature}`);
    }
    for (const signature of HELPERS) {
      assert.equal((await db.query("SELECT has_function_privilege($1,$2,'EXECUTE') ok", [role, signature])).rows[0].ok, false, `${role} ${signature}`);
    }
    for (const table of ["app.b095_requests", "app.b095_time_agreements"]) {
      for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) {
        assert.equal((await db.query("SELECT has_table_privilege($1,$2,$3) ok", [role, table, privilege])).rows[0].ok, false, `${role} ${table} ${privilege}`);
      }
      assert.equal((await db.query("SELECT relrowsecurity FROM pg_class WHERE oid=$1::regclass", [table])).rows[0].relrowsecurity, true);
    }
  }
  for (const signature of [...GATEWAYS, ...HELPERS]) {
    const fn = (await db.query("SELECT prosecdef,proconfig,provolatile FROM pg_proc WHERE oid=$1::regprocedure", [signature])).rows[0];
    const writer = /propose|record_phone|vendor_write/.test(signature);
    assert.deepEqual([fn.prosecdef, fn.provolatile, fn.proconfig],
      [true, "v", writer ? ["search_path=pg_catalog, pg_temp", "lock_timeout=3s"] : ["search_path=pg_catalog, pg_temp"]], signature);
  }
  const f = await fixture();
  recorded(await vendorPhone(f));
  for (const [table, sql] of [["app.b095_requests", "UPDATE app.b095_requests SET kind='phone'"], ["app.b095_requests", "DELETE FROM app.b095_requests"],
    ["app.b095_time_agreements", "UPDATE app.b095_time_agreements SET basis='phone'"], ["app.b095_time_agreements", "TRUNCATE app.b095_time_agreements CASCADE"]]) {
    await assert.rejects(db.query(sql), { code: "23514" }, `${table}: immutable`);
  }
});

test("design r3: the three replaced functions keep base settings, owner and ACL (lock_timeout=3s restated on both legacy writers)", async () => {
  const owner = (await db.query("SELECT relowner::regrole::text o FROM pg_class WHERE oid='public.maintenance_tickets'::regclass")).rows[0].o;
  for (const [signature, base] of Object.entries(REPLACED)) {
    const fn = (await db.query(`SELECT prosecdef,provolatile,proowner::regrole::text owner,proconfig,
      ARRAY(SELECT replace(a::text,$2||'=','OWNER=') FROM unnest(proacl) a ORDER BY 1) acl FROM pg_proc WHERE oid=$1::regprocedure`, [signature, owner])).rows[0];
    assert.deepEqual({ ...fn, acl: fn.acl.map((a: string) => a.replace(`/${owner}`, "/OWNER")) },
      { prosecdef: true, provolatile: "v", owner, proconfig: base.config, acl: base.acl }, signature);
  }
});

test("VEN-27-AC2 / TEN-56-AC3: 送出時間 writes one vendor_proposed row the tenant question answers; 可以 makes it agreed", async () => {
  const f = await fixture();
  const out = await outbound();
  const id = recorded(await propose(f, T1, "  只有週末下午有空  "));
  const row = (await db.query(`SELECT event_kind,proposed_start,proposed_end,response_reason,actor_id::text actor,repair_vendor_job_id::text job,version_id::text v
    FROM app.b013_repair_appointments WHERE id=$1`, [id])).rows[0];
  assert.deepEqual([row.event_kind, row.proposed_start.toISOString(), row.proposed_end, row.response_reason, row.actor, row.job, row.v],
    ["vendor_proposed", T1, null, "只有週末下午有空", USERS.admin, f.job, f.version]);
  const ledger = (await db.query("SELECT kind,actor_kind,actor_id::text a,vendor_contact_id::text c,payload FROM app.b095_requests WHERE appointment_id=$1", [id])).rows[0];
  assert.deepEqual([ledger.kind, ledger.actor_kind, ledger.a, ledger.c], ["propose", "vendor", f.job, f.contact]);
  let seen = await tenantVisit(f.ticket);
  assert.deepEqual([seen.state, seen.appointment_id, new Date(seen.start).toISOString(), seen.end], ["question", id, T1, null]);
  // Spec-Change: approved R13 D6 supersedes S1 R4 withholding, only this vendor proposal.
  assert.equal(seen.proposal_reason,"只有週末下午有空");
  assert.deepEqual(await loadVendorVisit(f.token), { choice: "home", slots: ["weekday_day", "weekend"], state: "question",
    start: (await loadVendorVisit(f.token))!.start, phoneAgreed: false, timezone: seen.timezone, blocker: null, autoAgreementSupported: true, proposalReason:"只有週末下午有空",priorStart:null,autoSlot:null });
  assert.equal((await respond(f.ticket, id, "accepted")).status, "recorded");
  seen = await tenantVisit(f.ticket);
  assert.equal(seen.state, "agreed");
  const v = (await loadVendorVisit(f.token))!;
  assert.deepEqual([v.state, v.phoneAgreed], ["agreed", false]);
  assert.deepEqual(await outbound(), out, "R10: nothing outbound");
});

test("VEN-01 / VEN-15-AC1: location and agreed start belong only to the active shared job", async () => {
  const mine = await fixture(), sibling = await fixture({ choice: null, estimate: false });
  const foreign = await fixture({ org: ORG2_ID }), expiring = await fixture();
  // The enhanced job reader also requires the original dispatch secret in the disposable clone.
  for (const f of [mine, sibling, foreign, expiring]) {
    await db.query("INSERT INTO public.repair_vendor_secrets(job_id,token) VALUES($1,$2)", [f.job, f.token]);
    await db.query("UPDATE public.repair_vendor_jobs SET contact_window=$2 WHERE id=$1", [f.job, f === mine ? "Window A" : "Window B"]);
  }
  const other = (await db.query(`SELECT property_id,id FROM public.units WHERE org_id=$1 AND property_id<>$2 ORDER BY id LIMIT 1`,
    [ORG_ID, lease.property])).rows[0];
  await db.query(`UPDATE public.maintenance_tickets SET property_id=$2,unit_id=$3,room_id=NULL,lease_id=NULL WHERE id=$1`,
    [sibling.ticket, other.property_id, other.id]);
  recorded(await vendorPhone(mine, T1));
  recorded(await vendorPhone(expiring, T2));
  const second = await loadVendorVisit(expiring.token);
  assert.ok(second?.state === "agreed" && second.start && (await loadVendorJob(expiring.token))?.address);
  assert.equal(new Date(second.start).toISOString(), T2);
  const job = await loadVendorJob(mine.token), visit = await loadVendorVisit(mine.token);
  assert.ok(job?.vendorLink?.sharingApproved && visit?.state === "agreed" && visit.start);
  const place = (await db.query(`SELECT p.address_display, u.label AS unit, r.label AS room FROM public.properties p
    LEFT JOIN public.units u ON u.org_id=p.org_id AND u.property_id=p.id AND u.id=$3
    LEFT JOIN public.rooms r ON r.org_id=p.org_id AND r.unit_id=u.id AND r.id=$4
    WHERE p.org_id=$1 AND p.id=$2`, [ORG_ID, lease.property, lease.unit, lease.room])).rows[0];
  assert.equal(job.address, [place.address_display, place.unit, place.room].filter(Boolean).join(" "));
  assert.equal(job.window, "Window A");
  assert.equal(new Date(visit.start).toISOString(), T1);
  assert.deepEqual(Object.keys(job).sort(), ["address", "currency", "description", "donePhotos", "expiresAt",
    "issuePhotos", "place", "reported", "status", "title", "vendorLink", "window"]);
  assert.deepEqual(job.vendorLink, { capability: "write", sharingApproved: true, typeFields: [] });
  const payload = JSON.stringify([job, visit]);
  assert.ok(!payload.includes(lease.name) && !payload.includes(lease.phone));

  const gates = ["vendor_link", "vendor_job_v3", "tenant_visit", "repair_approvals"];
  try {
    for (const key of gates) await setPlatform(key, { enabled: true, allowed_org_ids: [ORG_ID, ORG2_ID] });
    for (const f of [sibling, foreign]) {
      const own = await loadVendorJob(f.token), ownVisit = await loadVendorVisit(f.token);
      assert.ok(own?.vendorLink?.sharingApproved && own.address && ownVisit);
      assert.notEqual(own.address, job.address);
      assert.equal(own.window, "Window B");
      assert.equal(ownVisit.start, null);
      assert.ok(!JSON.stringify([own, ownVisit]).includes(job.address));
    }
  } finally {
    for (const key of gates) await setPlatform(key, ON);
  }
  for (const [f, change] of [[mine, "revoked_at=clock_timestamp()"], [expiring, "expires_at=clock_timestamp()-interval '1 second'"]] as const) {
    await db.query(`UPDATE public.repair_vendor_jobs SET ${change} WHERE id=$1`, [f.job]);
    assert.equal(await loadVendorJob(f.token), null);
    assert.equal(await loadVendorVisit(f.token), null);
  }
});

test("B118 inside current tenant slot agrees once without a fabricated tenant acceptance",async()=>{
 const f=await fixture();
 const before=await outbound();
 const start=(await db.query(`SELECT ((((clock_timestamp() AT TIME ZONE pr.timezone)::date+1)+time '10:00') AT TIME ZONE pr.timezone) AS start
  FROM public.maintenance_tickets t JOIN public.properties pr ON pr.org_id=t.org_id AND pr.id=t.property_id WHERE t.org_id=$1 AND t.id=$2`,
  [ORG_ID,f.ticket])).rows[0].start.toISOString() as string;
 const request=randomUUID();
 const id=recorded(await propose(f,start,null,request));
 const evidence=(await db.query("SELECT slot_kind,agreed_start FROM app.b118_slot_agreements WHERE org_id=$1 AND appointment_id=$2",[ORG_ID,id])).rows;
 assert.equal(evidence.length,1);
 assert.ok(["weekday_day","weekend"].includes(evidence[0].slot_kind));
 assert.equal(evidence[0].agreed_start.toISOString(),start);
 const tenant=await tenantVisit(f.ticket);
 assert.equal(tenant.state,"agreed");
 assert.equal(tenant.auto_slot,evidence[0].slot_kind);
 assert.equal(tenant.phone_agreed,false);
 assert.equal((await loadVendorVisit(f.token))?.phoneAgreed,false);
 assert.equal((await loadVendorVisit(f.token))?.autoAgreementSupported,true);
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b088_time_responses WHERE org_id=$1 AND appointment_id=$2",[ORG_ID,id])).rows[0].n,0);
 const replay=await propose(f,start,null,request);
 assert.equal(replay.status,"recorded");
 if(replay.status==="recorded")assert.equal(replay.appointmentId,id);
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b118_slot_agreements WHERE org_id=$1 AND appointment_id=$2",[ORG_ID,id])).rows[0].n,1);
 assert.equal((await respond(f.ticket,id,"change_requested",["weekday_evening"])).status,"recorded");
 assert.equal((await tenantVisit(f.ticket)).state,"waiting");
 assert.deepEqual(await outbound(),before);
});

test("an expired proposal is refused and every row it wrote rolls back; an exact retry of a saved one still succeeds", async t => {
  const f = await fixture();
  const agreements = async () => (await db.query("SELECT count(*)::int n FROM app.b118_slot_agreements")).rows[0].n as number;
  const before = await snapshot(), sent = await outbound(), agreed = await agreements();
  assert.deepEqual(await propose(f, new Date(Date.now() - 3600_000).toISOString()), { status: "rejected_invalid" });
  assert.deepEqual(await snapshot(), before);
  // The database still sees a future in-slot start here, so it does write the automatic agreement before the app refuses.
  const start = (await db.query(`SELECT ((((clock_timestamp() AT TIME ZONE pr.timezone)::date+1)+time '10:00') AT TIME ZONE pr.timezone) AS start
    FROM public.maintenance_tickets t JOIN public.properties pr ON pr.org_id=t.org_id AND pr.id=t.property_id WHERE t.org_id=$1 AND t.id=$2`,
    [ORG_ID, f.ticket])).rows[0].start.toISOString() as string;
  const late = async <T,>(run: () => Promise<T>) => {
    const clock = t.mock.method(Date, "now", () => Date.parse(start));
    try { return await run(); } finally { clock.mock.restore(); }
  };
  assert.deepEqual(await late(() => propose(f, start)), { status: "rejected_invalid" });
  assert.deepEqual(await snapshot(), before);
  assert.equal(await agreements(), agreed);
  assert.deepEqual(await outbound(), sent);
  const request = randomUUID(), id = recorded(await propose(f, start, null, request));
  assert.equal(await agreements(), agreed + 1);
  assert.deepEqual(await late(() => propose(f, start, null, request)), { status: "recorded", appointmentId: id, replayed: true });
});

test("VEN-27-AC3 / MGT-146-AC2: a phone-recorded time (vendor or staff) is agreed at once; 可以 is refused, 換個時間 still works", async () => {
  const out = await outbound();
  for (const who of ["vendor", "staff"] as const) {
    const f = await fixture();
    const audits = Number((await db.query("SELECT count(*) n FROM public.audit_log WHERE row_id=$1", [f.ticket])).rows[0].n);
    const id = recorded(who === "vendor" ? await vendorPhone(f, T2) : await staffPhone(f.ticket, T2));
    const agreement = (await db.query(`SELECT basis,agreed_start,actor_kind,actor_user_id::text u,actor_contact_id::text c,vendor_job_id::text j
      FROM app.b095_time_agreements WHERE appointment_id=$1`, [id])).rows[0];
    assert.deepEqual([agreement.basis, agreement.agreed_start.toISOString(), agreement.actor_kind, agreement.u, agreement.c, agreement.j],
      ["phone", T2, who, who === "staff" ? USERS.admin : null, who === "vendor" ? f.contact : null, f.job]);
    const actor = (await db.query("SELECT actor_id::text a,response_reason FROM app.b013_repair_appointments WHERE id=$1", [id])).rows[0];
    assert.deepEqual([actor.a, actor.response_reason], [USERS.admin, null]);
    assert.equal((await tenantVisit(f.ticket)).state, "agreed", `${who}: the tenant sees it agreed`);
    const vendorView = (await loadVendorVisit(f.token))!;
    assert.deepEqual([vendorView.state, vendorView.phoneAgreed], ["agreed", true]);
    const staffView = (await loadStaffVisit(admin, f.ticket))!;
    assert.deepEqual([staffView.state, staffView.phoneAgreed, staffView.recordedBy, staffView.recordedByName !== null], ["agreed", true, who, true]);
    assert.equal(JSON.stringify(staffView).includes(lease.phone), false, "no phone in the staff read");
    const audit = (await db.query("SELECT event_type,actor_role,new_row::text t FROM public.audit_log WHERE row_id=$1 ORDER BY id DESC", [f.ticket])).rows;
    assert.equal(audit.length - audits, who === "staff" ? 1 : 0, "one audit row for a staff record only");
    if (who === "staff") {
      assert.deepEqual([audit[0].event_type, audit[0].actor_role], ["repair_visit_phone_recorded", "staff"]);
      assert.ok(!audit[0].t.includes(lease.phone) && !audit[0].t.includes(lease.name), "no phone or tenant name in the audit row");
    }
    assert.equal((await respond(f.ticket, id, "accepted")).status, "rejected_conflict", "already agreed");
    assert.equal((await respond(f.ticket, id, "change_requested", ["weekday_evening"])).status, "recorded");
    assert.equal((await tenantVisit(f.ticket)).state, "waiting");
    const after = (await loadVendorVisit(f.token))!;
    assert.deepEqual([after.state, after.phoneAgreed, after.slots], ["waiting", false, ["weekday_evening"]]);
  }
  assert.deepEqual(await outbound(), out, "R10: nothing outbound");
});

test("R4 negative: the vendor read carries only its keys and never the tenant's phone or name; ledgers hold no token", async () => {
  const f = await fixture();
  recorded(await vendorPhone(f));
  const raw = await svc(null, async client => (await client.query("SELECT app.b095_vendor_visit($1,false) r", [hashVendorToken(f.token)])).rows[0].r);
  assert.deepEqual(Object.keys(raw).sort(), [...VENDOR_VISIT_EXTENDED_KEYS].sort());
  const text = JSON.stringify(raw);
  for (const secret of [lease.phone, lease.phone.slice(-9), lease.name, lease.contact, lease.user]) assert.equal(text.includes(secret), false, secret);
  const stored = (await db.query(`SELECT coalesce(string_agg(row_to_json(r)::text,''),'') t FROM app.b095_requests r WHERE ticket_id=$1`, [f.ticket])).rows[0].t
    + (await db.query(`SELECT coalesce(string_agg(row_to_json(r)::text,''),'') t FROM app.b095_time_agreements r WHERE ticket_id=$1`, [f.ticket])).rows[0].t;
  for (const secret of [f.token, hashVendorToken(f.token), lease.phone]) assert.equal(stored.includes(secret), false);
});

test("R1 writer denials: each one is a 42501 (not found) or a state refusal, and writes nothing", async () => {
  const cases: [string, () => Promise<Fixture>, "notFound" | "rejected_closed" | "rejected_state"][] = [
    ["revoked", async () => { const f = await fixture(); await db.query("UPDATE public.repair_vendor_jobs SET revoked_at=now(),active=false WHERE id=$1", [f.job]); return f; }, "notFound"],
    ["expired", async () => { const f = await fixture(); await db.query("UPDATE public.repair_vendor_jobs SET expires_at=now() WHERE id=$1", [f.job]); return f; }, "notFound"],
    ["inactive", async () => { const f = await fixture(); await db.query("UPDATE public.repair_vendor_jobs SET active=false WHERE id=$1", [f.job]); return f; }, "notFound"],
    ["sharing not approved", async () => { const f = await fixture(); await db.query("UPDATE public.repair_vendor_jobs SET sharing_approved_at=NULL,sharing_approved_by=NULL WHERE id=$1", [f.job]); return f; }, "notFound"],
    ["another vendor assigned", async () => { const f = await fixture(); await db.query("UPDATE public.maintenance_tickets SET assigned_vendor_contact_id=$2 WHERE id=$1", [f.ticket, await vendorContact()]); return f; }, "notFound"],
    ["declined", () => fixture({ accept: "declined" }), "notFound"],
    ["undecided", () => fixture({ accept: null }), "notFound"],
    ["closed", async () => { const f = await fixture(); await db.query("UPDATE public.maintenance_tickets SET status='closed',closed_at=now() WHERE id=$1", [f.ticket]); return f; }, "rejected_closed"],
    ["resolved", async () => { const f = await fixture(); await db.query("UPDATE public.maintenance_tickets SET status='resolved',resolved_at=now() WHERE id=$1", [f.ticket]); return f; }, "rejected_closed"],
    ["cancelled", async () => { const f = await fixture(); await db.query("UPDATE public.maintenance_tickets SET status='cancelled' WHERE id=$1", [f.ticket]); return f; }, "rejected_closed"],
    ["owner wait", () => fixture({ amount: 900000 }), "rejected_state"],
    ["no visit choice", () => fixture({ choice: null }), "rejected_state"],
    ["授權進入", () => fixture({ choice: "authorised_entry" }), "rejected_state"],
  ];
  for (const [label, make, expected] of cases) {
    const f = await make();
    const before = await snapshot();
    for (const call of [() => propose(f), () => vendorPhone(f)]) {
      if (expected === "notFound") await assert.rejects(call(), notFound, label);
      else assert.deepEqual(await call(), { status: expected }, label);
    }
    assert.deepEqual(await snapshot(), before, `${label}: nothing written`);
  }
  // Spec-Change: MGT-146-AC11 / VEN-27-AC12: a missing estimate refuses a time only where the company uses estimates.
  await estimatesOn(async () => {
    const f = await fixture({ estimate: false });
    const before = await snapshot();
    for (const call of [() => propose(f), () => vendorPhone(f)]) assert.deepEqual(await call(), { status: "rejected_state" }, "no estimate version");
    assert.deepEqual(await snapshot(), before, "no estimate version: nothing written");
  });
  recorded(await propose(await fixture({ estimate: false })));
  // A share link, an unknown hash and a malformed hash are not vendor bearers.
  const f = await fixture();
  const share = newVendorToken();
  await db.query("INSERT INTO app.case_shares(org_id,ticket_id,vendor_job_id,token_hash,token,created_by_kind,created_by,created_at,expires_at) VALUES($1,$2,$3,$4,$5,'staff',$6,statement_timestamp(),statement_timestamp()+interval '2160 hours')",
    [ORG_ID, f.ticket, f.job, hashVendorToken(share), share, USERS.admin]);
  const before = await snapshot();
  for (const tokenHash of [hashVendorToken(share), hash(randomUUID()), "x"]) await assert.rejects(vendorSql(tokenHash), sqlRefused, tokenHash);
  await assert.rejects(proposeVendorVisit(share, { requestId: randomUUID(), start: T1, reason: null }), notFound);
  assert.deepEqual(await snapshot(), before);
});

test("R1 gate: every piece of vendor_job_v3 AND tenant_visit turned OFF refuses both writers and nulls both readers", async () => {
  const f = await fixture();
  const flips: [string, () => Promise<unknown>, () => Promise<unknown>][] = [
    ["vendor_job_v3 org flag", () => orgFlags(ORG_ID, { vendor_job_v3: false }), () => orgFlags(ORG_ID, { vendor_job_v3: true })],
    ["vendor_job_v3 platform", () => setPlatform("vendor_job_v3", { enabled: false, allowed_org_ids: [ORG_ID] }), () => setPlatform("vendor_job_v3", ON)],
    ["tenant_visit org flag", () => orgFlags(ORG_ID, { tenant_visit: false }), () => orgFlags(ORG_ID, { tenant_visit: true })],
    ["tenant_visit platform allowlist", () => setPlatform("tenant_visit", { enabled: true, allowed_org_ids: [ORG2_ID] }), () => setPlatform("tenant_visit", ON)],
    ["brand_v3", () => orgFlags(ORG_ID, { brand_v3: false }), () => orgFlags(ORG_ID, { brand_v3: true })],
    ["vendor_link", () => orgFlags(ORG_ID, { vendor_link: false }), () => orgFlags(ORG_ID, { vendor_link: true })],
  ];
  for (const [label, off, on] of flips) {
    await off();
    try {
      const before = await snapshot();
      await assert.rejects(propose(f), notFound, label);
      await assert.rejects(vendorPhone(f), notFound, label);
      await assert.rejects(staffPhone(f.ticket), forbidden, label);
      assert.equal(await loadVendorVisit(f.token), null, label);
      assert.equal(await loadStaffVisit(admin, f.ticket), null, label);
      assert.deepEqual(await snapshot(), before, `${label}: nothing written`);
    } finally { await on(); }
  }
  recorded(await propose(f));
});

test("R1 reader denials: NULL unless admitted, accepted, open and the work allowed; blockers for no version, no choice, 授權進入", async () => {
  const nulls: [string, () => Promise<Fixture>][] = [
    ["revoked", async () => { const f = await fixture(); await db.query("UPDATE public.repair_vendor_jobs SET revoked_at=now(),active=false WHERE id=$1", [f.job]); return f; }],
    ["another vendor assigned", async () => { const f = await fixture(); await db.query("UPDATE public.maintenance_tickets SET assigned_vendor_contact_id=$2 WHERE id=$1", [f.ticket, await vendorContact()]); return f; }],
    ["declined", () => fixture({ accept: "declined" })],
    ["undecided", () => fixture({ accept: null })],
    ["closed", async () => { const f = await fixture(); await db.query("UPDATE public.maintenance_tickets SET status='closed',closed_at=now() WHERE id=$1", [f.ticket]); return f; }],
    ["owner wait", () => fixture({ amount: 900000 })],
  ];
  for (const [label, make] of nulls) assert.equal(await loadVendorVisit((await make()).token), null, label);
  for (const [label, opts, blocker] of [["no choice", { choice: null }, "no_choice"],
    ["授權進入", { choice: "authorised_entry" }, "authorised_entry"]] as const) {
    const v = await loadVendorVisit((await fixture(opts)).token);
    assert.equal(v?.blocker, blocker, label);
  }
  // Spec-Change: MGT-146-AC11 / VEN-27-AC12: "no version" is a reason only where the company uses estimates.
  const bare = await fixture({ estimate: false });
  await estimatesOn(async () => assert.equal((await loadVendorVisit(bare.token))?.blocker, "no_version", "no version"));
  assert.equal((await loadVendorVisit(bare.token))?.blocker, null, "no version, estimates off");
});

test("R3 staff denials: no tickets.update admin/manager seat, other orgs, sessions, and state refusals write nothing", async () => {
  const f = await fixture();
  const foreign = await fixture({ org: ORG2_ID });
  const coast = await session(USERS.coastAdmin);
  const before = await snapshot();
  for (const user of [USERS.accountant, USERS.maintenance, USERS.owner]) {
    const s = await session(user);
    await assert.rejects(staffSql(user, s, ORG_ID, f.ticket), sqlRefused, user);
    await assert.rejects(svc(user, async c => (await c.query("SELECT app.b095_staff_visit($1,$1,'live',$2,false,$3) r", [ORG_ID, s, f.ticket])).rows[0].r), sqlRefused, user);
  }
  await assert.rejects(staffSql(lease.user, tenantSession, ORG_ID, f.ticket), sqlRefused, "a tenant");
  await assert.rejects(staffSql(USERS.admin, await session(USERS.admin, "revoked"), ORG_ID, f.ticket), sqlRefused, "revoked session");
  const expired = randomUUID();
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()-interval '1 minute')", [expired, USERS.admin, hash(randomUUID())]);
  await assert.rejects(staffSql(USERS.admin, expired, ORG_ID, f.ticket), sqlRefused, "expired session");
  await assert.rejects(staffSql(USERS.admin, tenantSession, ORG_ID, f.ticket), sqlRefused, "someone else's session");
  await assert.rejects(staffSql(null, admin.sessionId, ORG_ID, f.ticket), sqlRefused, "no signed-in caller");
  await assert.rejects(staffSql(USERS.coastAdmin, coast, ORG_ID, f.ticket), sqlRefused, "another org's admin naming this org");
  await assert.rejects(staffSql(USERS.admin, admin.sessionId, ORG_ID, foreign.ticket), sqlRefused, "a ticket of another org");
  await assert.rejects(svc(USERS.admin, async c => (await c.query("SELECT app.b095_staff_record_phone($1,$1,'sandbox',$2,false,$3,$4::uuid,$5::timestamptz) r",
    [ORG_ID, admin.sessionId, f.ticket, randomUUID(), T1])).rows[0].r), sqlRefused, "sandbox / live mismatch");
  await assert.rejects(loadStaffVisit(admin, foreign.ticket), forbidden);
  assert.deepEqual(await snapshot(), before);
  for (const [label, make] of [["no visit choice", () => fixture({ choice: null })], ["授權進入", () => fixture({ choice: "authorised_entry" })],
    ["undecided vendor", () => fixture({ accept: null })], ["vendor link expired", async () => {
      const g = await fixture(); await db.query("UPDATE public.repair_vendor_jobs SET expires_at=now() WHERE id=$1", [g.job]); return g; }],
    ["owner wait", () => fixture({ amount: 900000 })]] as const) {
    const g = await make();
    const prior = await snapshot();
    assert.deepEqual(await staffPhone(g.ticket), { status: "rejected_state" }, label);
    assert.deepEqual(await snapshot(), prior, label);
  }
  // Spec-Change: MGT-146-AC11 / VEN-27-AC12: a missing estimate refuses a phone time only where the company uses estimates.
  const bare = await fixture({ estimate: false });
  await estimatesOn(async () => {
    const prior = await snapshot();
    assert.deepEqual(await staffPhone(bare.ticket), { status: "rejected_state" }, "no estimate version");
    assert.deepEqual(await snapshot(), prior, "no estimate version");
  });
  recorded(await staffPhone(bare.ticket));
});

test("R3 custom role: a native manager whose custom role lacks tickets.update is refused by the SQL gateway itself", async () => {
  const f = await fixture();
  const managerSession = await session(USERS.manager);
  const allow = process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
  const role = randomUUID();
  try {
    process.env.CUSTOM_ROLES_ORG_ALLOWLIST = JSON.stringify([ORG_ID]);
    await orgFlags(ORG_ID, { custom_roles: true });
    await setPlatform("custom_roles", ON);
    await db.query("BEGIN");
    try {
      await db.query("INSERT INTO app.b017_roles(org_id,id,current_revision) VALUES($1,$2,1)", [ORG_ID, role]);
      await db.query("INSERT INTO app.b017_role_revisions(org_id,role_id,revision,grants,created_by) VALUES($1,$2,1,$3::text[],$4)", [ORG_ID, role, ["props.view"], USERS.admin]);
      await db.query(`INSERT INTO app.b017_assignments(org_id,user_id,role_id,revision) VALUES($1,$2,$3,1)
        ON CONFLICT(org_id,user_id) DO UPDATE SET role_id=excluded.role_id,revision=excluded.revision`, [ORG_ID, USERS.manager, role]);
      await db.query("COMMIT");
    } catch (e) { await db.query("ROLLBACK"); throw e; }
    const before = await snapshot();
    await assert.rejects(staffSql(USERS.manager, managerSession, ORG_ID, f.ticket), sqlRefused, "write");
    await assert.rejects(svc(USERS.manager, async c => (await c.query("SELECT app.b095_staff_visit($1,$1,'live',$2,false,$3) r",
      [ORG_ID, managerSession, f.ticket])).rows[0].r), sqlRefused, "read");
    const why = (user: string, sessionId: string) => svc(user, async c => (await c.query("SELECT app.b088_staff_agreement_refusal($1,$1,'live',$2,false,$3) r",
      [ORG_ID, sessionId, f.ticket])).rows[0].r);
    await assert.rejects(why(USERS.manager, managerSession), sqlRefused, "why no time can be saved");
    assert.equal(await why(USERS.admin, await session(USERS.admin)), null, "somebody with the right reads it");
    assert.deepEqual(await snapshot(), before);
  } finally {
    if (allow === undefined) delete process.env.CUSTOM_ROLES_ORG_ALLOWLIST; else process.env.CUSTOM_ROLES_ORG_ALLOWLIST = allow;
    await db.query("UPDATE app.b017_assignments SET role_id=NULL,revision=NULL WHERE org_id=$1 AND role_id=$2", [ORG_ID, role]);
    await db.query("UPDATE app.b017_roles SET retired=true WHERE org_id=$1 AND id=$2", [ORG_ID, role]);
    await db.query("UPDATE public.organizations SET feature_flags=feature_flags-'custom_roles' WHERE id=$1", [ORG_ID]);
    await setPlatform("custom_roles", { enabled: false, allowed_org_ids: [] });
  }
  const managerOk = await session(USERS.manager);
  recorded(await staffSql(USERS.manager, managerOk, ORG_ID, f.ticket));
});

test("replay (all three writers): the stored answer comes back even after the repair closed; another payload is a conflict", async () => {
  const writers: [string, (f: Fixture, start: string, request: ReturnType<typeof randomUUID>) => Promise<unknown>][] = [
    ["propose", (f, start, request) => propose(f, start, null, request)],
    ["vendor phone", (f, start, request) => vendorPhone(f, start, request)],
    ["staff phone", (f, start, request) => staffPhone(f.ticket, start, request)],
  ];
  for (const [label, write] of writers) {
    const f = await fixture();
    const request = randomUUID();
    const first = await write(f, T1, request) as { appointmentId: string };
    recorded(first);
    await db.query("UPDATE public.maintenance_tickets SET status='closed',closed_at=now() WHERE id=$1", [f.ticket]);
    const before = await snapshot();
    assert.deepEqual(await write(f, T1, request), { ...first, replayed: true }, `${label}: replay after close`);
    assert.deepEqual(await write(f, T2, request), { status: "rejected_conflict" }, `${label}: another time`);
    assert.deepEqual(await snapshot(), before, `${label}: replays write nothing`);
    const other = await fixture();
    assert.deepEqual(await write(other, T1, request), { status: "rejected_conflict" }, `${label}: another ticket`);
  }
  const f = await fixture();
  const request = randomUUID();
  recorded(await propose(f, T1, "原因", request));
  assert.deepEqual(await propose(f, T1, "另一個原因", request), { status: "rejected_conflict" }, "another reason");
  assert.deepEqual(await vendorPhone(f, T1, request), { status: "rejected_conflict" }, "another kind");
  assert.deepEqual(await propose(f, "infinity", null, randomUUID()), { status: "rejected_invalid" });
  assert.deepEqual(await propose(f, T1, "a\u0007b"), { status: "rejected_invalid" });
  assert.deepEqual(await propose(f, T1, "x".repeat(501)), { status: "rejected_invalid" });
  assert.deepEqual(await svc(null, async c => (await c.query("SELECT app.b095_vendor_propose($1,false,NULL,$2::timestamptz,NULL) r", [hashVendorToken(f.token), T1])).rows[0].r),
    { status: "rejected_invalid" }, "no request id");
});

test("E3: while B-095 is live the legacy writers write no vendor_proposed row; with either gate OFF they do", async () => {
  const f = await fixture();
  const legacyVendor = (kind: string, reason: string | null = null) => svc(null, async c => (await c.query(
    "SELECT app.b013_record_vendor_appointment($1,$2,$3,$4,$5,$6,$7,NULL,NULL,NULL,$8,$9) r",
    [ORG_ID, f.job, hashVendorToken(f.token), randomUUID(), f.version, kind, T1, reason, createHash("sha256").update(randomUUID()).digest()])).rows[0].r);
  const legacyStaff = () => svc(USERS.admin, async c => (await c.query(
    "SELECT app.b013_record_appointment($1,$1,'live',$2,$3,$4,$5,'vendor_proposed',$6,NULL,NULL,NULL,$7,NULL) r",
    [ORG_ID, admin.sessionId, randomUUID(), f.version, f.job, T1, createHash("sha256").update(randomUUID()).digest()])).rows[0].r);
  const proposals = async () => Number((await db.query("SELECT count(*) n FROM app.b013_repair_appointments WHERE ticket_id=$1 AND event_kind='vendor_proposed'", [f.ticket])).rows[0].n);
  assert.equal((await legacyVendor("vendor_proposed")).status, "rejected_disabled");
  assert.equal((await legacyStaff()).status, "rejected_disabled");
  assert.equal(await proposals(), 0);
  assert.equal((await legacyVendor("vendor_rejected", "不方便")).status, "recorded", "other legacy events are unchanged");
  await orgFlags(ORG_ID, { tenant_visit: false });
  try {
    assert.equal((await legacyVendor("vendor_proposed")).status, "recorded", "tenant_visit OFF: the legacy path is as before");
  } finally { await orgFlags(ORG_ID, { tenant_visit: true }); }
  await orgFlags(ORG_ID, { vendor_job_v3: false });
  try {
    assert.equal((await legacyStaff()).status, "recorded", "vendor_job_v3 OFF: the legacy path is as before");
  } finally { await orgFlags(ORG_ID, { vendor_job_v3: true }); }
});

test("B-088 regression: without an agreement row every time state is what B-088 gives (none, question, agreed, waiting, informed, voided)", async () => {
  const f = await fixture();
  assert.equal((await tenantVisit(f.ticket)).state, "none");
  const p = recorded(await propose(f));
  assert.equal((await tenantVisit(f.ticket)).state, "question");
  assert.equal((await respond(f.ticket, p, "change_requested", ["weekend"])).status, "recorded");
  assert.equal((await tenantVisit(f.ticket)).state, "waiting");
  const q = recorded(await propose(f, T2));
  assert.equal((await respond(f.ticket, q, "accepted")).status, "recorded");
  assert.equal((await tenantVisit(f.ticket)).state, "agreed");
  await svc(null, async c => c.query("SELECT app.b013_record_vendor_appointment($1,$2,$3,$4,$5,'vendor_rejected',NULL,NULL,NULL,NULL,'改天',$6) r",
    [ORG_ID, f.job, hashVendorToken(f.token), randomUUID(), f.version, createHash("sha256").update(randomUUID()).digest()]));
  assert.equal((await tenantVisit(f.ticket)).state, "none", "a later vendor_rejected voids P");
  // 授權進入 with a proposal written before B-095 was live reads informed, exactly as B-088 shipped.
  const g = await fixture({ choice: "authorised_entry" });
  await orgFlags(ORG_ID, { vendor_job_v3: false });
  try {
    assert.equal((await svc(null, async c => (await c.query("SELECT app.b013_record_vendor_appointment($1,$2,$3,$4,$5,'vendor_proposed',$6,NULL,NULL,NULL,NULL,$7) r",
      [ORG_ID, g.job, hashVendorToken(g.token), randomUUID(), g.version, T1, createHash("sha256").update(randomUUID()).digest()])).rows[0].r)).status, "recorded");
  } finally { await orgFlags(ORG_ID, { vendor_job_v3: true }); }
  assert.equal((await tenantVisit(g.ticket)).state, "informed");
  assert.equal(Number((await db.query("SELECT count(*) n FROM app.b095_time_agreements WHERE ticket_id=ANY($1::uuid[])", [[f.ticket, g.ticket]])).rows[0].n), 0);
});

test("R6 locks: B-095 writers serialize with the tenant's answers on the ticket row and never cycle with the legacy writer", { timeout: 120000 }, async () => {
  const proposeSql = "SELECT app.b095_vendor_propose($1,false,$2::uuid,$3::timestamptz,NULL) r";
  // (a) the tenant's 可以 holds the ticket; the proposal waits, then records.
  {
    const f = await fixture();
    const p1 = recorded(await propose(f));
    const tenant = await serviceConnection(lease.user), vendor = await serviceConnection(null);
    try {
      assert.equal((await tenant.query(respondSql, [ORG_ID, tenantSession, f.ticket, randomUUID(), p1, "accepted", []])).rows[0].r.status, "recorded");
      const pid = await pidOf(vendor);
      const pending = vendor.query(proposeSql, [hashVendorToken(f.token), randomUUID(), T2]);
      assert.ok(await waitingOnLock(pid), "(a) the vendor waits on the tenant's ticket lock");
      await tenant.query("COMMIT");
      assert.equal((await pending).rows[0].r.status, "recorded");
      await vendor.query("COMMIT");
    } finally { await tenant.end(); await vendor.end(); }
    assert.equal((await tenantVisit(f.ticket)).state, "question", "(a) the newer proposal is the question");
  }
  // (b) a proposal holds; the tenant's answer to the older proposal waits, then is stale. (c) the same for a staff phone record.
  for (const label of ["(b) proposal", "(c) staff phone record"]) {
    const f = await fixture();
    const p1 = recorded(await propose(f));
    const writer = label.startsWith("(b)") ? await serviceConnection(null) : await serviceConnection(USERS.admin);
    const tenant = await serviceConnection(lease.user);
    try {
      const r = label.startsWith("(b)")
        ? (await writer.query(proposeSql, [hashVendorToken(f.token), randomUUID(), T2])).rows[0].r
        : (await writer.query("SELECT app.b095_staff_record_phone($1,$1,'live',$2,false,$3,$4::uuid,$5::timestamptz) r",
          [ORG_ID, admin.sessionId, f.ticket, randomUUID(), T2])).rows[0].r;
      recorded(r);
      const pid = await pidOf(tenant);
      const answering = tenant.query(respondSql, [ORG_ID, tenantSession, f.ticket, randomUUID(), p1, "accepted", []]);
      assert.ok(await waitingOnLock(pid), `${label}: the tenant waits`);
      await writer.query("COMMIT");
      assert.equal((await answering).rows[0].r.status, "rejected_conflict", `${label}: the answer is checked against the committed proposal`);
      await tenant.query("COMMIT");
    } finally { await writer.end(); await tenant.end(); }
  }
  // (d) the design r1 cycle interleaving: L holds the job SHARE (the legacy writer's first lock); N proposes without waiting;
  // L's legacy vendor_rejected then waits for N's ticket lock; both commit, no 40P01.
  {
    const f = await fixture();
    const legacy = await serviceConnection(null), next = await serviceConnection(null);
    try {
      await legacy.query("SELECT 1 FROM public.repair_vendor_jobs WHERE id=$1 FOR SHARE", [f.job]);
      const nextPid = await pidOf(next);
      const proposing = next.query(proposeSql, [hashVendorToken(f.token), randomUUID(), T1]);
      const outcome = await Promise.race([proposing.then(r => r.rows[0].r), new Promise(resolve => setTimeout(() => resolve("waiting"), 1500))]);
      assert.notEqual(outcome, "waiting", "(d) the B-095 writer does not wait on the job SHARE lock");
      recorded(outcome);
      const legacyPid = await pidOf(legacy);
      const rejecting = legacy.query("SELECT app.b013_record_vendor_appointment($1,$2,$3,$4,$5,'vendor_rejected',NULL,NULL,NULL,NULL,'改天',$6) r",
        [ORG_ID, f.job, hashVendorToken(f.token), randomUUID(), f.version, createHash("sha256").update(randomUUID()).digest()]);
      assert.ok(await waitingOnLock(legacyPid), "(d) the legacy writer waits on the ticket lock");
      assert.ok(nextPid > 0);
      await next.query("COMMIT");
      assert.equal((await rejecting).rows[0].r.status, "recorded");
      await legacy.query("COMMIT");
    } finally { await legacy.end(); await next.end(); }
  }
  // (e) a flag flip waits for a B-095 writer's SHARE lock on the switch row, and for the E3 legacy check's.
  for (const label of ["(e) B-095 writer", "(e) E3 legacy check"]) {
    const f = await fixture();
    const writer = await serviceConnection(null), flipper = await holder();
    try {
      const r = label.endsWith("writer")
        ? (await writer.query(proposeSql, [hashVendorToken(f.token), randomUUID(), T1])).rows[0].r
        : (await writer.query("SELECT app.b013_record_vendor_appointment($1,$2,$3,$4,$5,'vendor_proposed',$6,NULL,NULL,NULL,NULL,$7) r",
          [ORG_ID, f.job, hashVendorToken(f.token), randomUUID(), f.version, T1, createHash("sha256").update(randomUUID()).digest()])).rows[0].r;
      assert.equal(r.status, label.endsWith("writer") ? "recorded" : "rejected_disabled");
      const pid = await pidOf(flipper);
      const flipping = flipper.query("UPDATE public.platform_settings SET value=jsonb_build_object('enabled',false,'allowed_org_ids','[]'::jsonb) WHERE key='vendor_job_v3'");
      assert.ok(await waitingOnLock(pid), `${label}: the flip waits`);
      await writer.query("COMMIT");
      await flipping;
      await flipper.query("ROLLBACK");
    } finally { await writer.end(); await flipper.end(); }
  }
});
