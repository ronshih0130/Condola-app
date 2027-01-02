import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { chooseVisitAgain, respondTime, tenantVisitAsk } from "./b088-visit";
import { proposeVendorVisit, recordStaffPhone } from "./b095-vendor-visit";
import { completeVendorCase, staffReopenRepair } from "./b097-vendor-close";
import { svc } from "./db";
import { confirmPayment, rejectPayment } from "./domain";
import { recordedPaymentsOn, recordedValue } from "./one-transfer";
import { ALLOCATION_BILLS_SQL, type AllocationInvoice } from "./payment-allocation";
import { ORG_ID, USERS } from "./ids";
import { cancelJoin } from "./join-cancel";
import { runLineNow } from "./line/line-now";
import { runLinePushes } from "./line/push-runner";
import { createCapturedLineTransport } from "./line/transport";
import { rememberVerifiedRecipientOn } from "./line/recipient";
import { approvalLineNotes, handoverLineNotes, paymentLineNotes, reopenedLineNotes, visitLineNote } from "./line/staff-note";
import { providerUserHash } from "./line/webhook";
import { resetAndSeed } from "./seed";
import { insertTestAuthSession } from "./test-auth-session";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";
import { hashVendorToken, newVendorToken } from "./vendor-repair-rules";
import { pushText } from "./test-line-text";
import type { LinePushMessage } from "./line/transport";

// PLT-55 / G4, for tests only: a company that sends LINE messages right after a save. Every save goes through the real
// function; the Worker's waitUntil and LINE's address are stand-ins. Disposable database, synthetic people.
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const worker = Symbol.for("__cloudflare-context__"), globals = globalThis as Record<symbol, unknown>;
export const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
/** 22:00 in Taipei: outside every kind of hours a tenant can offer. */
export const LATE1 = day(8) + "T14:00:00.000Z", LATE2 = day(9) + "T14:00:00.000Z";
export const inMinutes = (n: number) => new Date(Math.ceil((Date.now() + n * 60_000) / 60_000) * 60_000).toISOString();
export const pepper = randomBytes(32).toString("hex");
export const switches: Record<string, string> = { LINE_PLATFORM_ENABLED: "true", B137_LINE_PUSH_ENABLED: "true", LINE_LIVE_TRANSPORT: "true",
  LINE_PUSH_QUOTA_GUARD: "true", LINE_PUSH_MONTHLY_LIMIT: "180", BRAND_V2: "true", CONDOLA_SITE_URL: "https://staging.condola.app", CONDOLA_ENV: "staging",
  LINE_RECIPIENT_ENCRYPTION_KEY: randomBytes(32).toString("base64"), LINE_MESSAGING_TOKENS: JSON.stringify({ "local-token": "synthetic-token" }),
  LINE_CHANNEL_SECRETS: JSON.stringify({ "local-ref": { secret: "synthetic", identityPepper: pepper, destination: "synthetic" } }) };
export const OUR_SWITCHES = ["LINE_PLATFORM_ENABLED", "B137_LINE_PUSH_ENABLED", "LINE_LIVE_TRANSPORT"] as const;
export const FLAGS = ["line_platform", "line_push", "notification_delivery_v2", "line_repair_push", "line_dispatch_push", "line_rent_push", "line_tenant_portal",
  "line_vendor_portal", "line_owner_portal", "notification_center_v2", "handoff_notifications_v3", "vendor_account", "payment_results_v2", "notification_events_v2",
  "vendor_job_v3", "vendor_link", "tenant_visit", "repair_approvals", "handover_records"];
export const ON = { enabled: true, allowed_org_ids: [ORG_ID] };

export type Push = { to: string; text: string; key: string };
type Answer = number | Response;
/** LINE's stand-in. `answer` may wait, refuse or lose the answer. */
export const line = { pushes: [] as Push[], work: [] as Promise<unknown>[], answer: ((): Answer => 200) as (push: Push) => Answer | Promise<Answer>, logs: [] as unknown[][] };
export const LINE_MONTH = "You have reached your monthly limit.", LINE_RATE = "The API rate limit has been exceeded. Try again later.";
export const tooMany = (message = LINE_RATE) => new Response(JSON.stringify({ message }), { status: 429 });
export const lost = (): never => { throw new Error("synthetic network failure"); };

export let db: Client;
export const it = { channel: "", provider: "", company: "", property: "", timezone: "" };
export let lease: { id: string; property: string; unit: string | null; room: string | null; contact: string; user: string };
export let admin: Session, tenant: Session;
export const people = new Map<string, string>();

export async function setPlatform(key: string, value: unknown) {
  await db.query("INSERT INTO platform_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [key, JSON.stringify(value)]);
}
export const orgFlags = (patch: Record<string, unknown>) =>
  db.query("UPDATE organizations SET feature_flags=feature_flags||$2::jsonb WHERE id=$1", [ORG_ID, JSON.stringify(patch)]);
export const allowPeople = (more: Record<string, unknown> = {}) => setPlatform("line_push", { ...ON, allowed_contact_ids: [...people.keys()], ...more });
export async function person(userId: string, kind: "staff" | "tenant" | "owner", role: "admin" | "manager" | "accountant" | "maintenance" | null, leaseId: string | null): Promise<Session> {
  const sessionId = await insertTestAuthSession(db, userId);
  return { userId, sessionId, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", kind, role, leaseId,
    email: "synthetic@example.invalid", name: "Synthetic", locale: "zh-TW", calendar: "gregorian" };
}
export async function newUser() {
  const user = randomUUID();
  await db.query("INSERT INTO auth.users(id,email,email_confirmed_at,role,aud) VALUES($1,$2,now(),'authenticated','authenticated')", [user, user + "@example.invalid"]);
  return user;
}
/** Connected two months ago, so that a message moved into the past still finds the connection it was made for. `since` 0: just now. */
export async function link(contact: string, user: string, persona: "tenant" | "vendor" | "owner", since = 60, org = ORG_ID) {
  const to = "U" + randomBytes(16).toString("hex");
  await db.query("UPDATE line_account_links SET status='unlinked',unlinked_at=clock_timestamp(),notification_opt_in=false WHERE contact_id=$1 AND unlinked_at IS NULL", [contact]);
  const identity = (await db.query(`INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona,friend_state)
    VALUES($1,$2,$3,$4,true) RETURNING id`, [it.channel, providerUserHash(it.provider, to, pepper), user, persona])).rows[0].id;
  await db.query(`INSERT INTO line_account_links(org_id,contact_id,line_channel_id,status,linked_at,is_friend,login_identity_id,identity_verified_at,
    notification_opt_in,consented_at,consent_text_key,persona) VALUES($1,$2,$3,'linked',clock_timestamp()-interval '1 day'*$6,true,$4,now(),true,now(),'line.binding.v1',$5)`,
  [org, contact, it.channel, identity, persona, since]);
  people.set(contact, to);
  await remember(contact, persona, org);
  await allowPeople();
}
/** Changes this contact's newest connection. */
export const linkIs = (change: string, contact = lease.contact) => db.query(`UPDATE line_account_links SET ${change}
  WHERE id=(SELECT id FROM line_account_links WHERE contact_id=$1 ORDER BY created_at DESC,id LIMIT 1)`, [contact]);
/** On the list of people LINE may be used for, but never connected. */
export const neverConnected = (contact: string) => { people.set(contact, ""); return allowPeople(); };
/** The address LINE gave us, as a sign-in stores it. The database deletes it when the connection ends. */
const remember = async (contact: string, persona: "tenant" | "vendor" | "owner", org: string) => assert.equal(await svc(null, c =>
  rememberVerifiedRecipientOn(c, { orgId: org, channelId: it.channel, contactId: contact, persona, providerId: it.provider, subject: people.get(contact)!, identityPepper: pepper })), 1);
/** Connected, a friend, and agreed, as before. */
export const linkIsWell = async (contact = lease.contact) => {
  await linkIs("status='linked',unlinked_at=NULL,is_friend=true,notification_opt_in=true,consented_at=now(),consent_text_key='line.binding.v1'", contact);
  const { org_id, persona } = (await db.query("SELECT org_id,persona FROM line_account_links WHERE contact_id=$1 AND unlinked_at IS NULL", [contact])).rows[0];
  await remember(contact, persona, org_id);
};
/** For the time of `work` this contact has an Email address. It must change nothing. */
export async function withEmail<T>(contact: string, work: () => Promise<T>): Promise<T> {
  await db.query("UPDATE contacts SET email='payer@example.invalid' WHERE id=$1", [contact]);
  try { return await work(); } finally { await db.query("UPDATE contacts SET email=NULL WHERE id=$1", [contact]); }
}
export const emails = async () => (await db.query("SELECT count(*)::int n FROM app.b028_delivery_attempts WHERE source_kind='b120_handoff'")).rows[0].n as number;

/** The LINE account that every company uses, set up. */
async function lineAccount() {
  const ch = (await db.query("SELECT id,line_provider_id FROM line_channels WHERE mode='platform_default' AND is_active")).rows[0];
  it.channel = ch.id; it.provider = ch.line_provider_id;
  await db.query("SELECT app.b033_liff_configure($1,'local-tenant','local-vendor','local-owner')", [it.channel]);
  await db.query("UPDATE line_channels SET login_channel_id='local-login',login_channel_secret_ref='local-ref',messaging_access_token_ref='local-token' WHERE id=$1", [it.channel]);
  await db.query("SELECT app.b033_channel_verify($1)", [it.channel]);
  await db.query("SELECT app.b033_org_budget_set($1,$2,date_trunc('month',now() AT TIME ZONE 'Asia/Taipei')::date,180)", [it.channel, ORG_ID]);
}
/** The tests' own connection says what the app says with every transaction. */
const saysSwitchesOn = (client: Client) => client.query("SELECT set_config('app.line_switch','on',false)");

// Older test files keep their own database and their own beforeEach. These four are what a message needs there, so that it is
// still open after the save and `runLineNow` can send it. No Worker context: the save itself never asks LINE.
/** The Worker's switches are on while this file runs. Call once at the top. */
export function workerSwitchesOn() {
  // Without CONDOLA_ENV: the demo data is seeded again before each of these tests, and that is refused on a real environment.
  const { CONDOLA_ENV: _, ...on } = switches; void _;
  const saved = Object.fromEntries(Object.keys(on).map(key => [key, process.env[key]]));
  test.before(() => { Object.assign(process.env, on); });
  test.after(() => { for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
}
/** From here on `db` is this file's connection, the LINE account is set up, and nobody is connected or listed yet. */
export async function useDatabase(client: Client) {
  db = client;
  people.clear();
  await saysSwitchesOn(db);
  await lineAccount();
}
/** What LINE got from one run. */
export async function sentBy(mode: "accepted" | "timeout" | "failed" = "accepted", env: Record<string, string> = {}, runs = 1) {
  const transport = createCapturedLineTransport({ mode });
  for (let i = 0; i < runs; i++) await runLineNow({ env: { ...switches, ...env }, transport });
  return transport.calls.flatMap(call => call.method === "push" ? [{ to: call.request.to, text: pushText(call.request.messages[0]), key: call.request.headers["X-Line-Retry-Key"] }] : []);
}
/** As if the message about this were still open. For tests that look at its text and its link only: LINE isn't asked about it yet. */
export const asIfOpen = async (source: string, client = db) => assert.ok((await client.query(`UPDATE app.b120_handoff_deliveries d SET status='pending',reason=NULL,checked=true,
  close_at=clock_timestamp()+interval '1 day' FROM app.b120_handoff_recipients r JOIN app.b120_handoff_events e ON e.id=r.event_id WHERE d.recipient_id=r.id AND e.source_id=$1`, [source])).rowCount);

/** Call once at the top of a test file with a database for these messages only. */
export function lineNowWorld() {
  disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
  const savedEnv = process.env, savedWorker = globals[worker], savedFetch = globalThis.fetch;
  const saved = { warn: console.warn, error: console.error };
  let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
  test.before(async () => {
    clone = await cloneTestDatabase();
    db = new Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    process.env = { ...savedEnv, DEMO_MODE: "true", ID_DOC_ENCRYPTION_KEY: randomBytes(32).toString("hex") };
    await resetAndSeed();
    process.env = { ...savedEnv, ...switches };
    await db.query("SELECT set_config('app.b120_env_v2','true',false)");
    await saysSwitchesOn(db);
    await db.query("UPDATE organizations SET plan_tier='beta' WHERE id=$1", [ORG_ID]);
    await orgFlags({ ...Object.fromEntries(FLAGS.map(key => [key, true])), vendor_dispatch: true, brand_v2: true, brand_v3: true });
    for (const key of FLAGS) await setPlatform(key, ON);
    await lineAccount();
    // Somebody who rents this one home only: one of the seeded tenants has another home in the other company.
    const l = (await db.query(`SELECT l.id,l.property_id,l.unit_id,l.target_room_id,c.id contact,c.user_id::text uid FROM leases l
      JOIN lease_parties lp ON lp.org_id=l.org_id AND lp.lease_id=l.id AND lp.role='primary'
      JOIN contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id AND c.is_tenant AND c.archived_at IS NULL AND c.user_id IS NOT NULL
      WHERE l.org_id=$1 AND l.status='active' AND l.start_date<=current_date AND (l.end_date IS NULL OR l.end_date>=current_date)
       AND NOT EXISTS(SELECT 1 FROM contacts o WHERE o.user_id=c.user_id AND o.org_id<>c.org_id) ORDER BY l.id LIMIT 1`, [ORG_ID])).rows[0];
    lease = { id: l.id, property: l.property_id, unit: l.unit_id, room: l.target_room_id, contact: l.contact, user: l.uid };
    await db.query("UPDATE contacts SET locale='zh-TW',email=NULL WHERE id=$1", [lease.contact]);
    const names = (await db.query("SELECT o.name company,p.name property,p.timezone FROM properties p JOIN organizations o ON o.id=p.org_id WHERE p.id=$1", [lease.property])).rows[0];
    Object.assign(it, names);
    admin = await person(USERS.admin, "staff", "admin", null);
    tenant = await person(lease.user, "tenant", null, lease.id);
    await link(lease.contact, lease.user, "tenant");
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      const address = new URL(url);
      assert.deepEqual([address.origin, address.pathname.split("/").pop(), address.search], ["https://api.line.me", "push", ""], "only LINE's push address is asked");
      const body = JSON.parse(String(init.body)) as { to: string; messages: LinePushMessage[] };
      const push = { to: body.to, text: pushText(body.messages[0]), key: (init.headers as Record<string, string>)["X-Line-Retry-Key"] };
      line.pushes.push(push);
      const answer = await line.answer(push);
      return typeof answer === "number" ? new Response("{}", { status: answer }) : answer;
    }) as typeof fetch;
    console.warn = (...args) => { line.logs.push(args); };
    console.error = (...args) => { line.logs.push(args); };
  });
  test.beforeEach(() => {
    line.pushes = []; line.work = []; line.logs = []; line.answer = () => 200;
    globals[worker] = { ctx: { waitUntil: (p: Promise<unknown>) => { line.work.push(p); } } };
  });
  test.afterEach(everyMessageEnds);
  test.after(async () => {
    globalThis.fetch = savedFetch; Object.assign(console, saved);
    if (savedWorker === undefined) delete globals[worker]; else globals[worker] = savedWorker;
    try { await db?.end(); } finally { await clone?.cleanup(); process.env = savedEnv; }
  });
}

/** After every case: once their time is over and one run has passed, no message is open, each one has an end with its reason,
 * no request leaves, and nothing of what was sent is stored any more. */
async function everyMessageEnds() {
  await settled();
  await db.query("UPDATE app.b120_handoff_deliveries SET close_at=clock_timestamp()-interval '1 second' WHERE status='pending'");
  await db.query("UPDATE app.b033_push_reservations SET started_at=started_at-interval '20 seconds' WHERE status='dispatching'");
  line.answer = () => 200;
  const before = line.pushes.length;
  await run();
  assert.equal(line.pushes.length, before, "no request after the end");
  assert.deepEqual((await db.query(`SELECT e.kind,d.status,d.reason FROM app.b120_handoff_deliveries d JOIN app.b120_handoff_recipients r ON r.id=d.recipient_id
    JOIN app.b120_handoff_events e ON e.id=r.event_id WHERE d.status NOT IN ('sent','withheld','suppressed') OR (d.status<>'sent' AND d.reason IS NULL)`)).rows, []);
  assert.deepEqual((await db.query("SELECT claim_id FROM app.line_now_texts")).rows, []);
  assert.deepEqual((await db.query("SELECT claim_id FROM app.b033_push_reservations WHERE status IN ('reserved','dispatching','unknown') AND app.line_now_claim(claim_id)")).rows, []);
  // The month begins again for the next case, so that no case waits because of the ones before.
  await db.query("UPDATE app.b033_org_push_budgets SET used=0,reserved=0");
  await db.query("UPDATE line_push_usage SET pushed_count=0,reserved_count=0");
}

export const settled = () => Promise.all(line.work);
/** The next request stays on its way to LINE until `release`; LINE then answers it with `status`, and the others with 200. */
export function onItsWay(status: number, to?: string) {
  let release = () => {}, arrived = () => {}, first = true;
  const wait = new Promise<void>(resolve => { release = resolve; }), asked = new Promise<void>(resolve => { arrived = resolve; });
  line.answer = async push => {
    if (!first || (to && push.to !== to)) return 200;
    first = false;
    arrived();
    await wait;
    return status;
  };
  return { release: () => release(), asked };
}
/** The day's limit is reached for as long as `work` runs: every message is held back. */
export async function noPlace<T>(work: () => Promise<T>, limit = 0): Promise<T> {
  await allowPeople({ daily_limit: limit });
  try { return await work(); } finally { await allowPeople(); }
}
/** The save happens, but the Worker takes no work afterwards: what stays is the next run's. */
export async function cutOff<T>(save: () => Promise<T>): Promise<T> {
  const ctx = globals[worker];
  delete globals[worker];
  try { return await save(); } finally { globals[worker] = ctx; }
}
/** The Worker ends after LINE was asked and before anything can be written down. */
export async function cutOffAfterRequest(save: () => Promise<unknown>) {
  await db.query("REVOKE EXECUTE ON FUNCTION app.line_now_answer(uuid,uuid,text) FROM service_role");
  try { await save(); await settled(); } finally { await db.query("GRANT EXECUTE ON FUNCTION app.line_now_answer(uuid,uuid,text) TO service_role"); }
}
/** While `work` runs, this function of the database raises an error whenever it is called. */
export async function failing<T>(signature: string, work: () => Promise<T>): Promise<T> {
  const name = signature.slice(signature.indexOf(".") + 1, signature.indexOf("("));
  await db.query(`ALTER FUNCTION ${signature} RENAME TO ${name}_away`);
  try { return await work(); } finally { await db.query(`ALTER FUNCTION ${signature.replace(name, name + "_away")} RENAME TO ${name}`); }
}
/** The run every 15 minutes, and the daily one. */
export const run = () => runLineNow({ env: process.env });
export const daily = () => runLinePushes({ env: process.env, origin: "https://staging.condola.app" });
export async function withEnv<T>(patch: Record<string, string | undefined>, work: () => Promise<T>): Promise<T> {
  const before = process.env;
  process.env = { ...before, ...patch } as NodeJS.ProcessEnv;
  for (const [key, value] of Object.entries(patch)) if (value === undefined) delete process.env[key];
  try { return await work(); } finally { process.env = before; }
}

type Where = { source?: string; ticket?: string };
const MINE = `FROM app.b120_handoff_deliveries d JOIN app.b120_handoff_recipients r ON r.id=d.recipient_id JOIN app.b120_handoff_events e ON e.id=r.event_id
  WHERE (e.source_id=$1 OR e.ticket_id=$2) AND d.reason IS DISTINCT FROM 'test'`;
const mine = (w: Where) => [w.source ?? null, w.ticket ?? null];
/** kind:status or kind:status/reason, oldest first. */
export async function rows(where: Where, persona?: string) {
  return (await db.query(`SELECT e.kind||':'||d.status||coalesce('/'||d.reason,'') AS row ${MINE} AND ($3::text IS NULL OR r.persona=$3) ORDER BY e.admitted_at,e.kind,r.contact_id`,
    [...mine(where), persona ?? null])).rows.map(r => r.row as string);
}
export type Row = { claim_id: string; status: string; close_at: Date; admitted_at: Date; next_try_at: Date | null; first_request_at: Date | null; held_reason: string | null; checked: boolean };
export const row = async (where: Where, persona?: string) =>
  (await db.query<Row>(`SELECT d.*,e.admitted_at ${MINE} AND ($3::text IS NULL OR r.persona=$3) ORDER BY e.admitted_at DESC,e.kind LIMIT 1`, [...mine(where), persona ?? null])).rows[0];
export const place = async (claim: string) => (await db.query("SELECT * FROM app.b033_push_reservations WHERE claim_id=$1", [claim])).rows[0];

/** As if everything about these messages had happened so much earlier: '16 minutes', '3 days'. */
export async function age(where: Where, by: string) {
  const { rows: found } = await db.query(`SELECT d.claim_id,d.notification_id,e.id AS event ${MINE}`, mine(where));
  const claims = found.map(f => f.claim_id), notices = found.map(f => f.notification_id), events = found.map(f => f.event);
  await db.query("BEGIN");
  // Events can't be changed; only the tests' clock does.
  await db.query("ALTER TABLE app.b120_handoff_events DISABLE TRIGGER b120_events_immutable");
  await db.query("UPDATE app.b120_handoff_events SET admitted_at=admitted_at-$2::interval WHERE id=ANY($1::uuid[])", [events, by]);
  await db.query("ALTER TABLE app.b120_handoff_events ENABLE TRIGGER b120_events_immutable");
  await db.query(`UPDATE app.b120_handoff_deliveries SET close_at=close_at-$2::interval,first_request_at=first_request_at-$2::interval,next_try_at=next_try_at-$2::interval,
    limited_at=limited_at-$2::interval,looked_at=looked_at-$2::interval WHERE claim_id=ANY($1::uuid[])`, [claims, by]);
  await db.query(`UPDATE app.b033_push_reservations SET created_at=created_at-$2::interval,started_at=started_at-$2::interval,completed_at=completed_at-$2::interval,
    notification_deadline=notification_deadline-$2::interval,retry_until=retry_until-$2::interval WHERE claim_id=ANY($1::uuid[])`, [claims, by]);
  await db.query("UPDATE app.line_now_texts SET stored_at=stored_at-$2::interval WHERE claim_id=ANY($1::uuid[])", [claims, by]);
  await db.query("UPDATE notifications SET created_at=created_at-$2::interval,scheduled_for=scheduled_for-$2::interval WHERE id=ANY($1::uuid[])", [notices, by]);
  await db.query("COMMIT");
}
/** The next run after the save. */
export const nextRun = async (where: Where) => { await age(where, "16 minutes"); return run(); };
export async function usage() {
  return (await db.query("SELECT day_count AS day,pushed_count AS pushed,reserved_count AS reserved FROM line_push_usage WHERE line_channel_id=$1 ORDER BY period_month DESC LIMIT 1",
    [it.channel])).rows[0] as { day: number; pushed: number; reserved: number };
}

/** Due before the seeded bill (three days ago) also at the beginning of a month. Otherwise every payment settles that one
 * bill, and a later payment for the same bill ends the line of the one before (app.line_now_reported). */
export async function bill(period = day(0).slice(0, 7) + "-01") {
  const invoice = (await db.query(`INSERT INTO invoices(org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,due_date,period_start,status)
    VALUES($1,$2,$3,$4,$5,'TWD',CASE WHEN $6::date>current_date THEN $6::date ELSE least($6::date,current_date-4) END,$6,'open') RETURNING id::text`, [ORG_ID, lease.property, lease.id, lease.contact, randomUUID(), period])).rows[0].id as string;
  await db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor)
    VALUES($1,$2,1,'rent','Synthetic',1000,1000)`, [ORG_ID, invoice]);
  return invoice;
}
/** The tenant reports a payment for one bill of this month, or for one bill in each of `periods`. */
export async function payment(over: { contact?: string; user?: string; periods?: string[]; report?: true; amount?: number } = {}) {
  const periods = over.periods ?? [day(0).slice(0, 7) + "-01"];
  if (!over.report) for (const period of periods) await bill(period);
  return (await db.query(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by)
    VALUES($1,$2,$3,$4,'TWD',$7,$5,'bank_transfer','submitted','tenant_portal',$6) RETURNING id::text`,
  [ORG_ID, lease.property, lease.id, over.contact ?? lease.contact, day(0), over.user ?? lease.user, over.amount ?? 1000 * periods.length])).rows[0].id as string;
}
/** What the page says it showed about payments that may be the same money (MGT-226). */
export async function shown(id: string, client = db) {
  const report = (await client.query("SELECT id::text,org_id::text org,lease_id::text lease,amount_minor::text FROM payments WHERE id=$1", [id])).rows[0];
  const bills = (await client.query<AllocationInvoice>(`SELECT id::text,balance_minor::text,period_start::text FROM invoices WHERE org_id=$1 AND lease_id=$2 AND ${ALLOCATION_BILLS_SQL}`, [report.org, report.lease])).rows;
  return recordedValue(id, await recordedPaymentsOn(client, report.org, report, bills));
}
/** Staff confirm it. These tests pay equal amounts on one lease, so staff looked at the others and said that this is another payment. */
export const confirm = async (id: string, who = admin) => confirmPayment(who, id, { recordedShown: await shown(id) });
/** Staff confirm a payment, and everything the save started has ended. */
export async function paid(over: Parameters<typeof payment>[0] = {}) {
  const id = await payment(over);
  assert.equal((await confirm(id)).status, "confirmed");
  await settled();
  return id;
}
/** Staff don't accept a reported payment, and everything the save started has ended. */
export async function rejected(over: Parameters<typeof payment>[0] = {}) {
  const id = await payment(over);
  await rejectPayment(admin, id, "Synthetic reason", { quiet: true, bell: true });
  await settled();
  return id;
}
/** The other reports of this lease stay older than this one, also when its message is moved into the past: a later report ends the line. */
export const earlierReports = (id: string) => db.query("UPDATE payments SET submitted_at=submitted_at-interval '1 day' WHERE lease_id=$1 AND id<>$2", [lease.id, id]);
/** Pays every bill of the lease that is still open. */
export async function nothingOwed() {
  const owed = Number((await db.query("SELECT coalesce(sum(balance_minor),0) n FROM invoices WHERE org_id=$1 AND lease_id=$2 AND status IN ('open','partially_paid')", [ORG_ID, lease.id])).rows[0].n);
  if (owed > 0) await paid({ report: true, amount: owed });
}
/** The same, but the Worker takes no work after the save. */
export const paidThenCutOff = (over: Parameters<typeof payment>[0] = {}) => cutOff(() => paid(over));

/** A second tenant on the same lease, with their own account and LINE connection. */
export async function coTenant(role: "co_tenant" | "occupant" | "guarantor" = "co_tenant") {
  const user = await newUser(), name = `租客 ${randomUUID().slice(0, 6)}`;
  const contact = (await db.query("INSERT INTO contacts(org_id,is_tenant,display_name,user_id,locale) VALUES($1,true,$2,$3,'zh-TW') RETURNING id::text", [ORG_ID, name, user])).rows[0].id as string;
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4)", [ORG_ID, lease.id, contact, role]);
  await link(contact, user, "tenant");
  return { contact, user, name, leave: () => db.query("DELETE FROM lease_parties WHERE org_id=$1 AND lease_id=$2 AND contact_id=$3", [ORG_ID, lease.id, contact]) };
}

/** A new version of the lease's handover record, sent to its tenants. */
export async function handover() {
  await db.query("INSERT INTO app.handover_records(org_id,lease_id,phase) VALUES($1,$2,'move_in') ON CONFLICT(org_id,lease_id,phase) DO NOTHING", [ORG_ID, lease.id]);
  return (await db.query(`INSERT INTO app.handover_versions(org_id,lease_id,record_id,revision,note,created_by)
    SELECT $1,$2,r.id,coalesce((SELECT max(v.revision) FROM app.handover_versions v WHERE v.record_id=r.id),0)+1,'',$3
    FROM app.handover_records r WHERE r.org_id=$1 AND r.lease_id=$2 AND r.phase='move_in' RETURNING id::text`, [ORG_ID, lease.id, USERS.admin])).rows[0].id as string;
}
export const recordLine = (name: string) => `${NOT_SENT}請直接聯絡${name}查看點交紀錄。`;

/** An administrator cancels this person's join, as on the page. */
export async function cancelTheJoin(contact: string) {
  const version = (await db.query("SELECT app.plt77_join_version($1,$2) v", [ORG_ID, contact])).rows[0].v as string;
  await cancelJoin(admin, { contactId: contact, version, reason: "Synthetic", idempotencyKey: randomUUID() });
}

/** For the time of `work` this person is the one who reports the repairs. */
export async function reporting<T>(who: { contact: string; user: string }, work: () => Promise<T>): Promise<T> {
  const before = { contact: lease.contact, user: lease.user };
  Object.assign(lease, { contact: who.contact, user: who.user });
  try { return await work(); } finally { Object.assign(lease, before); }
}

/** For the time of `work` the same people also have the next lease of the same home. */
export async function renewed<T>(contacts: string[], work: (next: string) => Promise<T>): Promise<T> {
  return leaseIs("end_date=current_date-10", async () => {
    const next = (await db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,previous_lease_id,status,start_date,currency,rent_amount_minor)
      SELECT org_id,property_id,unit_id,target_room_id,id,'active',current_date-9,currency,rent_amount_minor FROM leases WHERE id=$1 RETURNING id::text`, [lease.id])).rows[0].id as string;
    for (const contact of contacts) await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4)", [ORG_ID, next, contact, contact === lease.contact ? "primary" : "co_tenant"]);
    try { return await work(next); } finally { await db.query("UPDATE leases SET status='cancelled' WHERE id=$1", [next]); }
  });
}
/** Changes the lease for the time of `work`. */
export async function leaseIs<T>(change: string, work: () => Promise<T>): Promise<T> {
  const old = (await db.query("SELECT start_date::text,end_date::text,status::text,terminated_on::text FROM leases WHERE id=$1", [lease.id])).rows[0];
  await db.query(`UPDATE leases SET ${change} WHERE id=$1`, [lease.id]);
  try { return await work(); } finally { await db.query("UPDATE leases SET start_date=$2,end_date=$3,status=$4::lease_status,terminated_on=$5 WHERE id=$1", [lease.id, old.start_date, old.end_date, old.status, old.terminated_on]); }
}

export type Repair = { ticket: string; job: string; token: string; vendor: string; vendorName: string };
/** A repair reported by the tenant, with a vendor who is linked to LINE, has the job and has accepted it. `entered`: staff wrote it down for the tenant. */
export async function repair(opts: { shared?: boolean; accepted?: boolean; linked?: boolean; entered?: boolean } = {}): Promise<Repair> {
  const ticket = randomUUID(), job = randomUUID(), token = newVendorToken(), user = await newUser(), vendorName = `師傅 ${randomUUID().slice(0, 6)}`;
  const vendor = (await db.query(`INSERT INTO contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade,locale)
    VALUES($1,true,$2,'+886900000095','plumbing','zh-TW') RETURNING id::text`, [ORG_ID, vendorName])).rows[0].id as string;
  const invite = (await db.query(`INSERT INTO app.b026_vendor_account_invites(org_id,contact_id,user_id,token_hash,created_by,expires_at,claimed_at)
    VALUES($1,$2,$3,$4,$5,now()+interval '1 day',now()) RETURNING id`, [ORG_ID, vendor, user, sha(randomUUID()), USERS.admin])).rows[0].id;
  await db.query("INSERT INTO app.b026_vendor_accounts(org_id,contact_id,user_id,invite_id) VALUES($1,$2,$3,$4)", [ORG_ID, vendor, user, invite]);
  if (opts.linked === false) await neverConnected(vendor); else await link(vendor, user, "vendor");
  await db.query(`INSERT INTO maintenance_tickets(id,org_id,ticket_number,property_id,unit_id,room_id,lease_id,reported_by_contact_id,reported_by_user,
      category,priority,status,title,cost_bearer,owner_approval,assigned_vendor_contact_id)
    SELECT $1,$2,(SELECT max(ticket_number)+1 FROM maintenance_tickets WHERE org_id=$2),$3,$4,$5,$6,$7,$8,'plumbing',priority,'assigned','廚房水龍頭漏水',
      cost_bearer,owner_approval,$9 FROM maintenance_tickets WHERE org_id=$2 ORDER BY id LIMIT 1`,
  [ticket, ORG_ID, lease.property, lease.unit, lease.room, lease.id, lease.contact, opts.entered ? USERS.admin : lease.user, vendor]);
  await db.query(`INSERT INTO repair_vendor_jobs(id,org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,created_by,scope,
      sharing_approved_at,shared_description,vendor_contact_id)
    VALUES($1,$2,$3,$8,'+886900000095','平日白天',$4,clock_timestamp()+interval '20 days',$5,'case_collaboration',
      CASE WHEN $6 THEN clock_timestamp() END,'廚房水龍頭漏水',$7)`, [job, ORG_ID, ticket, hashVendorToken(token), USERS.admin, opts.shared !== false, vendor, vendorName]);
  await db.query("INSERT INTO repair_vendor_secrets(job_id,token) VALUES($1,$2)", [job, token]);
  // The job's own message isn't the subject of the visit tests.
  await db.query(`UPDATE app.b120_handoff_deliveries d SET status='suppressed',reason='test' FROM app.b120_handoff_recipients r
    JOIN app.b120_handoff_events e ON e.id=r.event_id WHERE d.recipient_id=r.id AND e.source_id=$1`, [job]);
  if (opts.accepted !== false) await db.query(`INSERT INTO app.b105_vendor_job_decisions(vendor_job_id,org_id,ticket_id,decision,request_id)
    VALUES($1,$2,$3,'accepted',$4)`, [job, ORG_ID, ticket, randomUUID()]);
  if (!opts.entered) await db.query(`INSERT INTO app.b088_visit_events(org_id,ticket_id,lease_id,choice,slots,reason,actor_user_id,actor_contact_id,request_id)
    VALUES($1,$2,$3,'home',ARRAY['weekday_day','weekend'],'reported',$4,$5,$6)`, [ORG_ID, ticket, lease.id, lease.user, lease.contact, randomUUID()]);
  return { ticket, job, token, vendor, vendorName };
}
export async function appointment(result: Promise<{ status: string; appointmentId?: string }>) {
  const r = await result;
  assert.equal(r.status, "recorded");
  return r.appointmentId!;
}
export const propose = (r: Repair, start: string) => appointment(proposeVendorVisit(r.token, { requestId: randomUUID(), start, reason: null }));
export async function staffPhone(r: Repair, start: string) {
  const reopened = (await db.query("SELECT app.b088_staff_reopen($1,$2)::text id", [ORG_ID, r.ticket])).rows[0].id as string | null;
  return appointment(recordStaffPhone(admin, { ticketId: r.ticket, requestId: randomUUID(), start, ...(reopened ? { reopenId: reopened } : {}) }));
}
export async function respond(r: Repair, id: string, response: "accepted" | "change_requested") {
  assert.equal(await respondTime(tenant, { ticketId: r.ticket, requestId: randomUUID(), appointmentId: id, response,
    slots: response === "accepted" ? [] : ["weekday_evening"] }), "recorded");
}
/** The visit is off: the permission to enter is withdrawn. */
export const cancelVisit = (r: Repair) => db.query(`INSERT INTO app.b088_visit_events(org_id,ticket_id,lease_id,choice,slots,reason,actor_user_id,actor_contact_id,request_id)
  VALUES($1,$2,$3,'home',ARRAY['weekday_day'],'authorisation_withdrawn',$4,$5,$6)`, [ORG_ID, r.ticket, lease.id, lease.user, lease.contact, randomUUID()]);
/** The vendor finishes the repair with a photo, and staff open it again. */
export async function finishAndReopen(r: Repair) {
  const file = randomUUID();
  await db.query("INSERT INTO files(id,org_id,storage_bucket,storage_path,file_name,mime_type,size_bytes) VALUES($1,$2,'ticket-photos-private',$3,'after.jpg','image/jpeg',100)",
    [file, ORG_ID, `org/${ORG_ID}/tickets/${r.ticket}/${file}.jpg`]);
  await db.query("INSERT INTO ticket_attachments(org_id,ticket_id,file_id,is_internal,vendor_job_id,phase) VALUES($1,$2,$3,false,$4,'after')", [ORG_ID, r.ticket, file, r.job]);
  assert.equal((await completeVendorCase(r.token, { requestId: randomUUID(), note: null })).status, "recorded");
  assert.equal((await staffReopenRepair(admin, { ticketId: r.ticket, requestId: randomUUID(), reason: "Synthetic reason" })).status, "reopened");
  await settled();
}
/** After a reopen the tenant says again when somebody is home. No time can be agreed before that. */
export async function answerAgain(r: Repair) {
  const ask = await tenantVisitAsk(tenant, lease.id, r.ticket);
  assert.ok(ask && ask.chooseAgain !== null, "the repair waits for an answer");
  assert.equal(await chooseVisitAgain(tenant, { ticketId: r.ticket, requestId: randomUUID(), reopenId: ask.chooseAgain, slots: ["weekday_day", "weekend"] }), "recorded");
  await settled();
}
export const reopenAndAnswer = async (r: Repair) => { await finishAndReopen(r); await answerAgain(r); };
export const at = async (instant: string) => (await db.query("SELECT to_char($1::timestamptz AT TIME ZONE $2,'FMMM/FMDD HH24:MI') t", [instant, it.timezone])).rows[0].t as string;
export const sentence = (p: Push) => p.text.split("\n")[0];
export const confirmed = async (instant: string) => `${it.property}的到場時間 ${await at(instant)} 已確認。`;
export const toTenant = () => line.pushes.filter(p => p.to === people.get(lease.contact));
export const toVendor = (r: Repair) => line.pushes.filter(p => p.to === people.get(r.vendor));

export const nameOf = async (contact = lease.contact) => (await db.query("SELECT display_name n FROM contacts WHERE id=$1", [contact])).rows[0].n as string;
/** What staff read, or undefined. */
export const note = {
  payment: async (id: string, who = admin) => (await paymentLineNotes(who, [id])).get(id),
  visit: (r: Repair, who = admin) => visitLineNote(who, r.ticket),
  question: (r: Repair, who = admin) => visitLineNote(who, r.ticket, "question"),
  confirmed: (r: Repair, who = admin) => visitLineNote(who, r.ticket, "confirmed"),
  approval: (r: Repair, who = admin) => approvalLineNotes(who, r.ticket),
  reopened: (r: Repair, who = admin) => reopenedLineNotes(who, r.ticket),
  handover: (version: string, who = admin) => handoverLineNotes(who, version),
};
export const NOT_SENT = "LINE 通知未送出，", UNSURE = "無法確認 LINE 通知是否送出，";
export const payLine = (lead: string, name: string) => `${lead}請直接告知${name}繳款結果。`;
export const visitLine = (lead: string, name: string) => `${lead}請直接告知${name}到場時間。`;
export const askLine = (lead: string, name: string) => `${lead}請直接聯絡${name}確認到場時間。`;
