import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { Client } from "pg";
import { respondTime } from "./b088-visit";
import { proposeVendorVisit, recordStaffPhone, recordVendorPhone } from "./b095-vendor-visit";
import { svc } from "./db";
import { confirmPayment, rejectPayment, reversePayment } from "./domain";
import { ORG_ID, USERS } from "./ids";
import { rejectedReportHistory } from "./b169-history";
import { runLinePushes, runLineSendNow } from "./line/push-runner";
import { rememberVerifiedRecipientOn } from "./line/recipient";
import { paymentLineNotes, visitLineNote } from "./line/staff-note";
import { providerUserHash } from "./line/webhook";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";
import { approveVendorSharing } from "./vendor-repair";
import { hashVendorToken, newVendorToken } from "./vendor-repair-rules";

// PLT-55 / G4: sending right after the save. Every save goes through the real function, the Worker's waitUntil and
// LINE's address are stand-ins, and the rest is the code that runs in production. Disposable database, synthetic people.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const worker = Symbol.for("__cloudflare-context__"), globals = globalThis as Record<symbol, unknown>;
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
/** 22:00 in Taipei: outside every kind of hours a tenant can offer. */
const LATE1 = day(8) + "T14:00:00.000Z", LATE2 = day(9) + "T14:00:00.000Z";
const pepper = randomBytes(32).toString("hex");
const switches = { LINE_PLATFORM_ENABLED: "true", B137_LINE_PUSH_ENABLED: "true", LINE_LIVE_TRANSPORT: "true", LINE_PUSH_QUOTA_GUARD: "true",
  LINE_PUSH_MONTHLY_LIMIT: "180", BRAND_V2: "true", CONDOLA_SITE_URL: "https://staging.condola.app", CONDOLA_ENV: "staging",
  LINE_RECIPIENT_ENCRYPTION_KEY: randomBytes(32).toString("base64") };
const FLAGS = ["line_platform", "line_push", "notification_delivery_v2", "line_repair_push", "line_dispatch_push", "line_rent_push", "line_tenant_portal",
  "line_vendor_portal", "notification_center_v2", "handoff_notifications_v3", "vendor_account", "payment_results_v2", "notification_events_v2",
  "vendor_job_v3", "vendor_link", "tenant_visit", "repair_approvals"];
const ON = { enabled: true, allowed_org_ids: [ORG_ID] };
const savedEnv = process.env, savedWorker = globals[worker], savedFetch = globalThis.fetch;
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client;
let channel = "", provider = "", company = "", propertyName = "", timezone = "";
let lease: { id: string; property: string; unit: string | null; room: string | null; contact: string; user: string };
let admin: Session, tenant: Session;
const people = new Map<string, string>();

type Push = { to: string; text: string; key: string };
/** LINE's stand-in. `answer` may wait, refuse or lose the answer. */
let pushes: Push[] = [], work: Promise<unknown>[] = [];
let answer: () => Promise<number> | number = () => 200;
globalThis.fetch = (async (url: string, init: RequestInit) => {
  assert.equal(String(url), "https://api.line.me/v2/bot/message/push", "only LINE's push address is asked");
  const body = JSON.parse(String(init.body)) as { to: string; messages: { text: string }[] };
  pushes.push({ to: body.to, text: body.messages[0].text, key: (init.headers as Record<string, string>)["X-Line-Retry-Key"] });
  return new Response("{}", { status: await answer() });
}) as typeof fetch;

async function setPlatform(key: string, value: unknown) {
  await db.query(`INSERT INTO platform_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`, [key, JSON.stringify(value)]);
}
const orgFlags = (patch: Record<string, unknown>) =>
  db.query("UPDATE organizations SET feature_flags=feature_flags||$2::jsonb WHERE id=$1", [ORG_ID, JSON.stringify(patch)]);
const allowPeople = () => setPlatform("line_push", { ...ON, allowed_contact_ids: [...people.keys()] });
async function person(userId: string, kind: Session["kind"], role: Session["role"], leaseId: string | null): Promise<Session> {
  const sessionId = randomUUID();
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours')", [sessionId, userId, sha(randomUUID())]);
  return { userId, sessionId, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", kind, role, leaseId,
    email: "synthetic@example.invalid", name: "Synthetic", locale: "zh-TW", calendar: "gregorian" };
}
async function link(contact: string, user: string, persona: "tenant" | "vendor") {
  const to = "U" + randomBytes(16).toString("hex");
  await db.query("DELETE FROM line_account_links WHERE contact_id=$1", [contact]);
  const identity = (await db.query(`INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona,friend_state)
    VALUES($1,$2,$3,$4,true) RETURNING id`, [channel, providerUserHash(provider, to, pepper), user, persona])).rows[0].id;
  await db.query(`INSERT INTO line_account_links(org_id,contact_id,line_channel_id,status,linked_at,is_friend,login_identity_id,identity_verified_at,
    notification_opt_in,consented_at,consent_text_key,persona) VALUES($1,$2,$3,'linked',now(),true,$4,now(),true,now(),'line.binding.v1',$5)`,
  [ORG_ID, contact, channel, identity, persona]);
  assert.equal(await svc(null, c => rememberVerifiedRecipientOn(c, { orgId: ORG_ID, channelId: channel, contactId: contact, persona,
    providerId: provider, subject: to, identityPepper: pepper })), 1);
  people.set(contact, to);
  await allowPeople();
}

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  process.env = { ...savedEnv, DEMO_MODE: "true", ID_DOC_ENCRYPTION_KEY: randomBytes(32).toString("hex") };
  await resetAndSeed();
  process.env = { ...savedEnv, ...switches };
  await db.query("SELECT set_config('app.b120_env_v2','true',false)");
  await db.query("UPDATE organizations SET plan_tier='beta' WHERE id=$1", [ORG_ID]);
  await orgFlags({ ...Object.fromEntries(FLAGS.map(key => [key, true])), vendor_dispatch: true, brand_v2: true, brand_v3: true });
  for (const key of FLAGS) await setPlatform(key, ON);
  const ch = (await db.query("SELECT id,line_provider_id FROM line_channels WHERE mode='platform_default' AND is_active")).rows[0];
  channel = ch.id; provider = ch.line_provider_id;
  await db.query("SELECT app.b033_liff_configure($1,'local-tenant','local-vendor','local-owner')", [channel]);
  await db.query("UPDATE line_channels SET login_channel_id='local-login',login_channel_secret_ref='local-ref',messaging_access_token_ref='local-token' WHERE id=$1", [channel]);
  await db.query("SELECT app.b033_channel_verify($1)", [channel]);
  await db.query("SELECT app.b033_org_budget_set($1,$2,date_trunc('month',now() AT TIME ZONE 'Asia/Taipei')::date,180)", [channel, ORG_ID]);
  process.env.LINE_CHANNEL_SECRETS = JSON.stringify({ "local-ref": { secret: "synthetic", identityPepper: pepper, destination: "synthetic" } });
  process.env.LINE_MESSAGING_TOKENS = JSON.stringify({ "local-token": "synthetic-token" });
  const l = (await db.query(`SELECT l.id,l.property_id,l.unit_id,l.target_room_id,c.id contact,c.user_id::text uid FROM leases l
    JOIN lease_parties lp ON lp.org_id=l.org_id AND lp.lease_id=l.id AND lp.role='primary'
    JOIN contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id AND c.is_tenant AND c.archived_at IS NULL AND c.user_id IS NOT NULL
    WHERE l.org_id=$1 AND l.status='active' AND l.start_date<=current_date AND (l.end_date IS NULL OR l.end_date>=current_date) ORDER BY l.id LIMIT 1`, [ORG_ID])).rows[0];
  lease = { id: l.id, property: l.property_id, unit: l.unit_id, room: l.target_room_id, contact: l.contact, user: l.uid };
  await db.query("UPDATE contacts SET locale='zh-TW',email=NULL WHERE id=$1", [lease.contact]);
  const names = (await db.query("SELECT o.name company,p.name property,p.timezone FROM properties p JOIN organizations o ON o.id=p.org_id WHERE p.id=$1", [lease.property])).rows[0];
  ({ company, property: propertyName, timezone } = names);
  admin = await person(USERS.admin, "staff", "admin", null);
  tenant = await person(lease.user, "tenant", null, lease.id);
  await link(lease.contact, lease.user, "tenant");
});
test.beforeEach(() => {
  pushes = []; work = []; answer = () => 200;
  globals[worker] = { ctx: { waitUntil: (p: Promise<unknown>) => { work.push(p); } } };
});
test.after(async () => {
  globalThis.fetch = savedFetch;
  if (savedWorker === undefined) delete globals[worker]; else globals[worker] = savedWorker;
  try { await db?.end(); } finally { await clone?.cleanup(); process.env = savedEnv; }
});

type Repair = { ticket: string; job: string; token: string; vendor: string };
/** A repair reported by the tenant, with a vendor who is linked to LINE, has the job and has accepted it. */
async function repair(opts: { shared?: boolean; accepted?: boolean } = {}): Promise<Repair> {
  const ticket = randomUUID(), job = randomUUID(), token = newVendorToken(), user = randomUUID();
  const vendor = (await db.query(`INSERT INTO contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade,locale)
    VALUES($1,true,$2,'+886900000095','plumbing','zh-TW') RETURNING id::text`, [ORG_ID, `師傅 ${randomUUID().slice(0, 6)}`])).rows[0].id as string;
  await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [user, user + "@example.invalid"]);
  const invite = (await db.query(`INSERT INTO app.b026_vendor_account_invites(org_id,contact_id,user_id,token_hash,created_by,expires_at,claimed_at)
    VALUES($1,$2,$3,$4,$5,now()+interval '1 day',now()) RETURNING id`, [ORG_ID, vendor, user, sha(randomUUID()), USERS.admin])).rows[0].id;
  await db.query("INSERT INTO app.b026_vendor_accounts(org_id,contact_id,user_id,invite_id) VALUES($1,$2,$3,$4)", [ORG_ID, vendor, user, invite]);
  await link(vendor, user, "vendor");
  await db.query(`INSERT INTO maintenance_tickets(id,org_id,ticket_number,property_id,unit_id,room_id,lease_id,reported_by_contact_id,reported_by_user,
      category,priority,status,title,cost_bearer,owner_approval,assigned_vendor_contact_id)
    SELECT $1,$2,(SELECT max(ticket_number)+1 FROM maintenance_tickets WHERE org_id=$2),$3,$4,$5,$6,$7,$8,'plumbing',priority,'assigned','廚房水龍頭漏水',
      cost_bearer,owner_approval,$9 FROM maintenance_tickets WHERE org_id=$2 ORDER BY id LIMIT 1`,
  [ticket, ORG_ID, lease.property, lease.unit, lease.room, lease.id, lease.contact, lease.user, vendor]);
  await db.query(`INSERT INTO repair_vendor_jobs(id,org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,created_by,scope,
      sharing_approved_at,shared_description,vendor_contact_id)
    VALUES($1,$2,$3,'Synthetic vendor','+886900000095','平日白天',$4,clock_timestamp()+interval '20 days',$5,'case_collaboration',
      CASE WHEN $6 THEN clock_timestamp() END,'廚房水龍頭漏水',$7)`, [job, ORG_ID, ticket, hashVendorToken(token), USERS.admin, opts.shared !== false, vendor]);
  await db.query("INSERT INTO repair_vendor_secrets(job_id,token) VALUES($1,$2)", [job, token]);
  // The job's own message isn't the subject of the visit tests.
  await db.query(`UPDATE app.b120_handoff_deliveries d SET status='suppressed',reason='test' FROM app.b120_handoff_recipients r
    JOIN app.b120_handoff_events e ON e.id=r.event_id WHERE d.recipient_id=r.id AND e.source_id=$1`, [job]);
  if (opts.accepted !== false) await db.query(`INSERT INTO app.b105_vendor_job_decisions(vendor_job_id,org_id,ticket_id,decision,request_id)
    VALUES($1,$2,$3,'accepted',$4)`, [job, ORG_ID, ticket, randomUUID()]);
  await db.query(`INSERT INTO app.b088_visit_events(org_id,ticket_id,lease_id,choice,slots,reason,actor_user_id,actor_contact_id,request_id)
    VALUES($1,$2,$3,'home',ARRAY['weekday_day','weekend'],'reported',$4,$5,$6)`, [ORG_ID, ticket, lease.id, lease.user, lease.contact, randomUUID()]);
  return { ticket, job, token, vendor };
}
async function payment() {
  const period = day(0).slice(0, 7) + "-01";
  const invoice = (await db.query(`INSERT INTO invoices(org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,due_date,period_start,status)
    VALUES($1,$2,$3,$4,$5,'TWD',$6,$6,'open') RETURNING id`, [ORG_ID, lease.property, lease.id, lease.contact, randomUUID(), period])).rows[0].id;
  await db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor)
    VALUES($1,$2,1,'rent','Synthetic',1000,1000)`, [ORG_ID, invoice]);
  return (await db.query(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by)
    VALUES($1,$2,$3,$4,'TWD',1000,$5,'bank_transfer','submitted','tenant_portal',$6) RETURNING id::text`,
  [ORG_ID, lease.property, lease.id, lease.contact, period, lease.user])).rows[0].id as string;
}

const settled = () => Promise.all(work);
/** The save happens, but the Worker takes no work afterwards: what stays is the daily run's. */
async function withoutSending<T>(save: () => Promise<T>): Promise<T> {
  const ctx = globals[worker];
  delete globals[worker];
  try { return await save(); } finally { globals[worker] = ctx; }
}
const daily = () => runLinePushes({ env: process.env, origin: "https://staging.condola.app" });
const now = (source: "payment" | "vendor_job" | "visit", id: string) => runLineSendNow(source, id, Date.now() + 8_000);
async function appointment(result: Promise<{ status: string; appointmentId?: string }>) {
  const r = await result;
  assert.equal(r.status, "recorded");
  return r.appointmentId!;
}
const propose = (r: Repair, start: string) => appointment(proposeVendorVisit(r.token, { requestId: randomUUID(), start, reason: null }));
const staffPhone = (r: Repair, start: string) => appointment(recordStaffPhone(admin, { ticketId: r.ticket, requestId: randomUUID(), start }));
async function respond(r: Repair, id: string, response: "accepted" | "change_requested") {
  assert.equal(await respondTime(tenant, { ticketId: r.ticket, requestId: randomUUID(), appointmentId: id, response,
    slots: response === "accepted" ? [] : ["weekday_evening"] }), "recorded");
}
/** kind: status or status/reason, oldest first. */
async function rows(where: { ticket?: string; source?: string }) {
  return (await db.query(`SELECT e.kind||':'||d.status||coalesce('/'||d.reason,'') AS row FROM app.b120_handoff_deliveries d
    JOIN app.b120_handoff_recipients r ON r.id=d.recipient_id JOIN app.b120_handoff_events e ON e.id=r.event_id
    WHERE (e.ticket_id=$1 OR e.source_id=$2) AND d.reason IS DISTINCT FROM 'test' ORDER BY e.admitted_at,e.kind`,
  [where.ticket ?? null, where.source ?? null])).rows.map(r => r.row as string);
}
const at = async (instant: string) => (await db.query(`SELECT to_char($1::timestamptz AT TIME ZONE $2,'YYYY-MM-DD HH24:MI') t`, [instant, timezone])).rows[0].t as string;
const sentence = (p: Push) => p.text.split("\n")[0];
const confirmed = async (instant: string) => `${propertyName}的到場時間 ${await at(instant)} 已確認。`;
/** Nobody else's messages are waiting when a test ends, so that the next one counts only its own. */
test.afterEach(async () => {
  await settled();
  await db.query("UPDATE app.b120_handoff_deliveries SET status='suppressed',reason='test' WHERE status='pending'");
});

test("B: a confirmed and a refused payment reach the payer right after the save; the daily run adds nothing", async () => {
  const ok = await payment();
  assert.equal((await confirmPayment(admin, ok)).status, "confirmed");
  await settled();
  assert.deepEqual(pushes.map(p => p.to), [people.get(lease.contact)]);
  assert.match(sentence(pushes[0]), new RegExp(`^${company}已確認你 \\d+ 月的繳款 NT\\$10。$`));
  assert.deepEqual(await rows({ source: ok }), ["payment_confirmed:sent"]);
  const no = await payment();
  await rejectPayment(admin, no, "Synthetic reason", { quiet: true, bell: true });
  await settled();
  assert.match(sentence(pushes[1]), new RegExp(`^${company}未能確認你 \\d+ 月的繳款回報，請查看原因。$`));
  await daily();
  assert.equal(pushes.length, 2, "one message for each payment");
});

test("X: the question about a visit time reaches the tenant right after the vendor sends it", async () => {
  const r = await repair();
  await propose(r, LATE1);
  await settled();
  assert.deepEqual(pushes.map(p => [p.to, sentence(p)]),
    [[people.get(lease.contact), `${company}安排的師傅希望於 ${await at(LATE1)} 到場處理「漏水」，請確認是否方便。`]]);
  await daily();
  assert.equal(pushes.length, 1);
});

test("C: a new job reaches the vendor when staff approve what is shared", async () => {
  const r = await repair({ shared: false, accepted: false });
  await approveVendorSharing(admin, r.ticket, r.job, { description: "廚房水龍頭漏水", attachmentIds: [] });
  await settled();
  assert.deepEqual(pushes.map(p => [p.to, sentence(p)]), [[people.get(r.vendor), `${company}派給你一件維修：${propertyName}・漏水。`]]);
  assert.ok(pushes[0].text.endsWith("/v/" + r.token));
  await daily();
  assert.equal(pushes.length, 1);
});

test("D: who is told of a confirmed visit time depends on who already knows it", async t => {
  const told = async (r: Repair) => {
    await settled();
    return pushes.map(p => [p.to === people.get(r.vendor) ? "vendor" : p.to === people.get(lease.contact) ? "tenant" : "?", sentence(p)]).sort();
  };
  await t.test("the tenant accepts in the app: the vendor only", async () => {
    const r = await repair();
    const id = await withoutSending(() => propose(r, LATE1));
    pushes = []; work = [];
    await respond(r, id, "accepted");
    assert.deepEqual(await told(r), [["vendor", await confirmed(LATE1)]]);
  });
  await t.test("staff record a phone call: both", async () => {
    const r = await repair();
    pushes = []; work = [];
    await staffPhone(r, LATE1);
    const text = await confirmed(LATE1);
    assert.deepEqual(await told(r), [["tenant", text], ["vendor", text]]);
    assert.deepEqual(await rows({ ticket: r.ticket }), ["vendor_time_confirmed:sent", "visit_agreed:sent"]);
    // The vendor's bell shows it too. The tenant has the repair page.
    assert.deepEqual((await db.query(`SELECT e.kind,r.persona FROM app.b028_center_recipients r JOIN app.b028_center_events e ON e.id=r.event_id
      WHERE e.ticket_id=$1 AND e.kind LIKE '%time%'`, [r.ticket])).rows, [{ kind: "vendor_time_confirmed", persona: "vendor_job" }]);
  });
  await t.test("the vendor picks a time inside the offered hours: the tenant only", async () => {
    const r = await repair();
    pushes = []; work = [];
    // 11:00 in Taipei in two days: within the week in which a chosen time counts as agreed. Any day of the week is offered.
    const start = new Date(day(2) + "T03:00:00.000Z");
    await propose(r, start.toISOString());
    assert.deepEqual(await told(r), [["tenant", await confirmed(start.toISOString())]]);
    assert.deepEqual(await rows({ ticket: r.ticket }), ["visit_agreed_in_slots:sent"]);
  });
  await t.test("the vendor records a phone call: nobody", async () => {
    const r = await repair();
    pushes = []; work = [];
    await appointment(recordVendorPhone(r.token, { requestId: randomUUID(), start: LATE1 }));
    await daily();
    assert.deepEqual(await told(r), []);
    assert.deepEqual(await rows({ ticket: r.ticket }), []);
  });
});

test("D: staff record the time the tenant already accepted: nobody is told a second time", async () => {
  const r = await repair();
  const id = await withoutSending(() => propose(r, LATE1));
  await db.query("UPDATE app.b120_handoff_deliveries SET status='suppressed',reason='test' WHERE status='pending'");
  await respond(r, id, "accepted");
  await settled();
  assert.deepEqual(pushes.map(p => p.to), [people.get(r.vendor)], "the vendor learned it from the tenant's yes");
  await staffPhone(r, LATE1);
  await settled();
  await daily();
  assert.equal(pushes.length, 1);
  await staffPhone(r, LATE2);
  await settled();
  assert.equal(pushes.length, 3, "another time is news for both");
});

test("D: the same time again while the first message still waits: the vendor is told once", async () => {
  const r = await repair();
  await withoutSending(async () => { await respond(r, await propose(r, LATE1), "accepted"); await staffPhone(r, LATE1); });
  await daily();
  assert.deepEqual(pushes.map(p => [p.to, sentence(p)]), [[people.get(r.vendor), await confirmed(LATE1)]]);
});

test("D: the same time again after LINE refused the first message: both are told", async t => {
  t.mock.method(console, "warn", () => {});
  const r = await repair();
  answer = () => 400;
  await staffPhone(r, LATE1);
  await settled();
  assert.equal(pushes.length, 2);
  answer = () => 200;
  pushes = [];
  await staffPhone(r, LATE1);
  await settled();
  assert.deepEqual(pushes.map(p => p.to).sort(), [people.get(lease.contact), people.get(r.vendor)].sort());
  await daily();
  assert.equal(pushes.length, 2);
});

test("a tenant who has moved out gets no question and no agreed time, unless a newer lease of the same home names them", async t => {
  const successor = async (contact: string) => {
    const id = (await db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,target_room_id,status,start_date,end_date,currency,rent_amount_minor)
      SELECT org_id,property_id,unit_id,target_unit_id,target_room_id,'active',current_date,NULL,currency,rent_amount_minor FROM leases WHERE id=$1 RETURNING id`, [lease.id])).rows[0].id;
    await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, id, contact]);
    return id as string;
  };
  const other = (await db.query("INSERT INTO contacts(org_id,is_tenant,display_name) VALUES($1,true,'Synthetic') RETURNING id::text", [ORG_ID])).rows[0].id as string;
  for (const [name, next, reached] of [["nobody lives there now", null, false], ["somebody else lives there now", other, false],
    ["they have a newer lease, not linked to the old one", lease.contact, true]] as const) await t.test(name, async () => {
    const asked = await repair(), agreed = await repair();
    await withoutSending(async () => { await propose(asked, LATE1); await staffPhone(agreed, LATE1); });
    await db.query("UPDATE leases SET status='ended' WHERE id=$1", [lease.id]);
    const newer = next && await successor(next);
    pushes = [];
    try {
      await daily();
      assert.equal(pushes.filter(p => p.to === people.get(lease.contact)).length, reached ? 2 : 0);
      assert.equal(pushes.filter(p => p.to === people.get(agreed.vendor)).length, 1, "the vendor's message doesn't depend on it");
    } finally {
      if (newer) await db.query("UPDATE leases SET status='ended' WHERE id=$1", [newer]);
      await db.query("UPDATE leases SET status='active' WHERE id=$1", [lease.id]);
      await db.query("UPDATE app.b120_handoff_deliveries SET status='suppressed',reason='test' WHERE status='pending'");
    }
  });
});

/** The same change, once before the first try and once before the daily run: the message never goes out and its row is
 * closed. The change itself may bring a new message, which isn't the subject here. */
function notNeeded(name: string, arrange: () => Promise<{ source: "payment" | "vendor_job" | "visit"; id: string; ticket?: string; change: () => Promise<unknown>; expected: string[] }>) {
  for (const path of ["right before the first try", "when the daily run picks it up"] as const) test(`not needed, ${path}: ${name}`, async () => {
    const f = await withoutSending(arrange);
    const waiting = (await db.query("SELECT claim_id::text FROM app.b120_handoff_deliveries WHERE status='pending'")).rows.map(row => row.claim_id as string);
    assert.equal(waiting.length, f.expected.length, "the message is waiting");
    const sent = () => pushes.filter(push => waiting.includes(push.key));
    await withoutSending(f.change);
    if (path === "right before the first try") await now(f.source, f.id); else await daily();
    assert.deepEqual(sent(), []);
    const after = await rows({ ticket: f.ticket, source: f.id });
    for (const row of f.expected) assert.ok(after.includes(row), `${row} in ${after.join(", ")}`);
    await db.query("UPDATE contacts SET email='synthetic@example.invalid' WHERE id=$1", [lease.contact]);
    try { await daily(); } finally { await db.query("UPDATE contacts SET email=NULL WHERE id=$1", [lease.contact]); }
    assert.deepEqual(sent(), [], "nor later");
    assert.deepEqual(await rows({ ticket: f.ticket, source: f.id }), after);
  });
}
const NOT_NEEDED = "suppressed/not_needed";
notNeeded("B, a confirmed payment that was voided since", async () => {
  const id = await payment();
  await confirmPayment(admin, id);
  return { source: "payment", id, change: () => reversePayment(admin, id, "Synthetic reason"), expected: [`payment_confirmed:${NOT_NEEDED}`] };
});
for (const [name, change] of [
  ["answered in the app", (r: Repair, id: string) => respond(r, id, "accepted")],
  ["answered on the phone, recorded by staff", (r: Repair) => staffPhone(r, LATE2)],
  ["the repair is closed", (r: Repair) => db.query("UPDATE maintenance_tickets SET status='cancelled' WHERE id=$1", [r.ticket])],
  ["a newer question took its place", (r: Repair) => propose(r, LATE2)],
] as const) notNeeded(`X, ${name}`, async () => {
  const r = await repair(), id = await propose(r, LATE1);
  return { source: "visit", id, ticket: undefined, change: () => change(r, id), expected: [`visit_proposed:${NOT_NEEDED}`] };
});
for (const [name, change] of [
  ["the job went to somebody else", async (r: Repair) => {
    const other = (await db.query("INSERT INTO contacts(org_id,is_vendor,display_name) VALUES($1,true,'Other vendor') RETURNING id", [ORG_ID])).rows[0].id;
    await db.query("UPDATE maintenance_tickets SET assigned_vendor_contact_id=$2 WHERE id=$1", [r.ticket, other]);
  }],
  ["the job was cancelled", (r: Repair) => db.query("UPDATE repair_vendor_jobs SET active=false,revoked_at=clock_timestamp() WHERE id=$1", [r.job])],
] as const) notNeeded(`C, ${name}`, async () => {
  const r = await repair({ shared: false, accepted: false });
  await approveVendorSharing(admin, r.ticket, r.job, { description: "廚房水龍頭漏水", attachmentIds: [] });
  return { source: "vendor_job", id: r.job, change: () => change(r), expected: [`dispatch_assigned:${NOT_NEEDED}`] };
});
for (const [name, change] of [
  ["the tenant asks for another time", (r: Repair, id: string) => respond(r, id, "change_requested")],
  ["the job was cancelled", (r: Repair) => db.query("UPDATE repair_vendor_jobs SET active=false,revoked_at=clock_timestamp() WHERE id=$1", [r.job])],
  ["the repair is closed", (r: Repair) => db.query("UPDATE maintenance_tickets SET status='closed' WHERE id=$1", [r.ticket])],
  ["the visit is over", async (_r: Repair, id: string) => {
    // Three hours ago, although the message itself is new: the 72 hours aren't the only limit.
    await db.query("ALTER TABLE app.b013_repair_appointments DISABLE TRIGGER USER");
    try { await db.query("UPDATE app.b013_repair_appointments SET proposed_start=clock_timestamp()-interval '3 hours' WHERE id=$1", [id]); }
    finally { await db.query("ALTER TABLE app.b013_repair_appointments ENABLE TRIGGER USER"); }
  }],
] as const) notNeeded(`D, ${name}`, async () => {
  const r = await repair(), id = await staffPhone(r, LATE1);
  return { source: "visit", id, ticket: r.ticket, change: () => change(r, id),
    expected: [`vendor_time_confirmed:${NOT_NEEDED}`, `visit_agreed:${NOT_NEEDED}`] };
});

test("D: after a change only the newest time is sent", async () => {
  const r = await repair();
  await withoutSending(() => staffPhone(r, LATE1));
  await withoutSending(() => staffPhone(r, LATE2));
  await daily();
  const text = await confirmed(LATE2);
  assert.deepEqual(pushes.map(sentence), [text, text]);
  assert.deepEqual(await rows({ ticket: r.ticket }), [`vendor_time_confirmed:${NOT_NEEDED}`, `visit_agreed:${NOT_NEEDED}`,
    "vendor_time_confirmed:sent", "visit_agreed:sent"]);
});

test("the save never waits for LINE, and no database transaction is open while LINE is asked", async () => {
  let release!: () => void;
  const asked = new Promise<void>(resolve => { release = resolve; });
  let reached!: () => void;
  const reachedLine = new Promise<void>(resolve => { reached = resolve; });
  answer = async () => { reached(); await asked; return 200; };
  const id = await payment();
  try {
    assert.deepEqual(await confirmPayment(admin, id), { paymentId: id, status: "confirmed" });
    await Promise.race([reachedLine, new Promise((_, no) => { setTimeout(() => no(new Error("LINE wasn't asked")), 20_000).unref(); })]);
    const open = await db.query(`SELECT count(*)::int n FROM pg_stat_activity
      WHERE datname=current_database() AND pid<>pg_backend_pid() AND state LIKE 'idle in transaction%'`);
    assert.equal(open.rows[0].n, 0);
  } finally { release(); }
  await settled();
  assert.deepEqual(await rows({ source: id }), ["payment_confirmed:sent"]);
});

test("LINE refuses, or nothing can be scheduled: the person sees the same answer, and the save stands", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  answer = () => 400;
  const refused = await payment();
  assert.deepEqual(await confirmPayment(admin, refused), { paymentId: refused, status: "confirmed" });
  await settled();
  assert.equal(pushes.length, 1);
  assert.doesNotMatch((await rows({ source: refused }))[0], /:sent/);
  globals[worker] = { ctx: { waitUntil: () => { throw new Error("synthetic"); } } };
  const unscheduled = await payment();
  assert.deepEqual(await confirmPayment(admin, unscheduled), { paymentId: unscheduled, status: "confirmed" });
  assert.deepEqual(await rows({ source: unscheduled }), ["payment_confirmed:pending"]);
  answer = () => 200;
  await daily();
  assert.deepEqual(await rows({ source: unscheduled }), ["payment_confirmed:sent"]);
  assert.deepEqual(warn.mock.calls.map(c => c.arguments), [["line_send_now_not_scheduled"]]);
});

test("the sending after the save and the daily run at the same moment: one message", async () => {
  answer = async () => { await new Promise(resolve => setTimeout(resolve, 300)); return 200; };
  const id = await payment();
  await confirmPayment(admin, id);
  await Promise.all([settled(), daily(), daily()]);
  assert.equal(pushes.length, 1);
  assert.deepEqual(await rows({ source: id }), ["payment_confirmed:sent"]);
});

test("LINE's answer is lost: the next try has the same key, and LINE's 'already accepted' closes the message", async t => {
  t.mock.method(console, "warn", () => {});
  answer = () => { throw new Error("synthetic network failure"); };
  const id = await payment();
  await confirmPayment(admin, id);
  await settled();
  assert.deepEqual(await rows({ source: id }), ["payment_confirmed:pending"]);
  answer = () => 409;
  await daily();
  assert.equal(pushes.length, 2);
  assert.equal(pushes[1].key, pushes[0].key);
  assert.deepEqual(pushes[1], pushes[0], "word for word the same request");
  assert.deepEqual(await rows({ source: id }), ["payment_confirmed:sent"]);
});

/** As if this message had been written and tried so many hours earlier. */
async function age(source: string, hours: number) {
  const { claim, notice, event } = (await db.query(`SELECT d.claim_id claim,d.notification_id notice,e.id event FROM app.b120_handoff_deliveries d
    JOIN app.b120_handoff_recipients r ON r.id=d.recipient_id JOIN app.b120_handoff_events e ON e.id=r.event_id WHERE e.source_id=$1`, [source])).rows[0];
  const back = `interval '1 hour'*$2`;
  // Events can't be changed; only the test's own clock does.
  await db.query("BEGIN");
  await db.query("ALTER TABLE app.b120_handoff_events DISABLE TRIGGER b120_events_immutable");
  await db.query(`UPDATE app.b120_handoff_events SET admitted_at=admitted_at-${back} WHERE id=$1`, [event, hours]);
  await db.query("ALTER TABLE app.b120_handoff_events ENABLE TRIGGER b120_events_immutable");
  // The company's messages were switched on before that, too.
  await db.query(`UPDATE app.b120_admission_epochs SET became_on_at=became_on_at-${back.replace("$2", "$1")}`, [hours]);
  await db.query("COMMIT");
  await db.query(`UPDATE notifications SET created_at=created_at-${back},scheduled_for=scheduled_for-${back} WHERE id=$1`, [notice, hours]);
  await db.query(`UPDATE app.b033_push_reservations SET created_at=created_at-${back},started_at=started_at-${back},completed_at=completed_at-${back},
    notification_deadline=notification_deadline-${back},retry_until=retry_until-${back} WHERE claim_id=$1`, [claim, hours]);
  await db.query(`UPDATE deliveries SET queued_at=queued_at-${back} WHERE b033_claim_id=$1`, [claim, hours]);
  return claim as string;
}
const attempt = async (claim: string) => (await db.query(`SELECT r.status reservation,r.has_unknown,x.status delivery,x.error,
  (SELECT count(*)::int FROM app.b028_delivery_attempts a JOIN app.b120_handoff_deliveries d ON d.recipient_id=a.source_id WHERE d.claim_id=$1) emails
  FROM app.b033_push_reservations r JOIN deliveries x ON x.b033_claim_id=r.claim_id AND x.channel='line' WHERE r.claim_id=$1`, [claim])).rows[0];

for (const [name, first] of [["too many requests", () => 429], ["LINE's own error", () => 500], ["no answer", () => { throw new Error("synthetic"); }]] as const)
  test(`${name} right after the save, and the daily run many hours later: asked again with the same key`, async t => {
    t.mock.method(console, "warn", () => {});
    answer = first;
    const id = await payment();
    await confirmPayment(admin, id);
    await settled();
    assert.deepEqual(await rows({ source: id }), ["payment_confirmed:pending"]);
    await age(id, 23);
    answer = () => 200;
    await daily();
    assert.equal(pushes.length, 2);
    assert.deepEqual(pushes[1], pushes[0], "the same request with the same key");
    assert.deepEqual(await rows({ source: id }), ["payment_confirmed:sent"]);
  });

test("no clear answer until LINE's key ends, and no Email address: recorded as unknown, and never sent again", async t => {
  t.mock.method(console, "warn", () => {});
  answer = () => 500;
  const id = await payment();
  await confirmPayment(admin, id);
  await settled();
  await age(id, 23);
  await daily();
  assert.equal(pushes.length, 2);
  assert.deepEqual(await rows({ source: id }), ["payment_confirmed:pending"]);
  const claim = await age(id, 1);
  answer = () => 200;
  await daily();
  await daily();
  assert.equal(pushes.length, 2, "LINE doesn't know the key any more: asking again could be a second message");
  assert.deepEqual(await rows({ source: id }), ["payment_confirmed:withheld/line_unknown"]);
  assert.deepEqual(await attempt(claim), { reservation: "expired", has_unknown: true, delivery: "failed", error: "line_unknown_possible_duplicate", emails: 0 });
  assert.equal((await db.query("SELECT code FROM app.line_pending_items($1,clock_timestamp()) WHERE claim=$2", [ORG_ID, claim])).rows[0].code, "terminal");
});

test("no clear answer, an Email address, but no Email in the person's language: recorded as unknown, not left waiting", async t => {
  t.mock.method(console, "warn", () => {});
  await db.query("UPDATE contacts SET email='payer@example.invalid',locale='en' WHERE id=$1", [lease.contact]);
  try {
    answer = () => 500;
    const id = await payment();
    await confirmPayment(admin, id);
    await settled();
    assert.equal(pushes.length, 1);
    const claim = await age(id, 24);
    await daily();
    assert.deepEqual(await rows({ source: id }), ["payment_confirmed:withheld/line_unknown"]);
    assert.equal((await attempt(claim)).emails, 0);
  } finally { await db.query("UPDATE contacts SET email=NULL,locale='zh-TW' WHERE id=$1", [lease.contact]); }
});

test("no clear answer, and an Email address: the daily run sends one Email and doesn't ask LINE again", async t => {
  t.mock.method(console, "warn", () => {});
  await db.query("UPDATE contacts SET email='payer@example.invalid' WHERE id=$1", [lease.contact]);
  try {
    answer = () => 500;
    const id = await payment();
    await confirmPayment(admin, id);
    await settled();
    assert.deepEqual(await rows({ source: id }), ["payment_confirmed:pending"]);
    const claim = await age(id, 18);
    answer = () => 200;
    await daily();
    await daily();
    assert.equal(pushes.length, 1);
    assert.deepEqual(await rows({ source: id }), ["payment_confirmed:email/line_unknown_possible_duplicate"]);
    assert.equal((await attempt(claim)).emails, 1);
  } finally { await db.query("UPDATE contacts SET email=NULL WHERE id=$1", [lease.contact]); }
});

test("LINE says no and there is no Email address: the daily run closes the message", async () => {
  answer = () => 400;
  const id = await payment();
  await confirmPayment(admin, id);
  await settled();
  await daily();
  assert.equal(pushes.length, 1);
  assert.deepEqual(await rows({ source: id }), ["payment_confirmed:withheld/line_refused"]);
});

test("switching LINE on later sends no old payment result", async () => {
  const old = await payment(), young = await payment();
  await withoutSending(async () => { await confirmPayment(admin, old); await rejectPayment(admin, young, "Synthetic reason", { quiet: true, bell: true }); });
  await age(old, 26);
  await age(young, 23);
  assert.deepEqual(await now("payment", old), []);
  await daily();
  assert.equal(pushes.length, 1);
  assert.deepEqual([await rows({ source: old }), await rows({ source: young })], [["payment_confirmed:suppressed/too_old"], ["payment_rejected:sent"]]);
});

test("the daily limit: no message above it, and the next day's run sends what waited", async t => {
  const usage = async () => (await db.query("SELECT day_count,pushed_count,reserved_count FROM line_push_usage WHERE line_channel_id=$1", [channel])).rows[0];
  const limit = async (daily_limit: unknown) => setPlatform("line_push", { ...ON, allowed_contact_ids: [...people.keys()], daily_limit });
  const send = async () => { const id = await payment(); await confirmPayment(admin, id); await settled(); return id; };
  try {
    await send();
    const before = await usage();
    assert.ok(before.day_count > 0);
    await limit(before.day_count + 1);
    await send();
    const waits = await send();
    assert.equal(pushes.length, 2);
    assert.deepEqual(await usage(), { ...before, day_count: before.day_count + 1, pushed_count: before.pushed_count + 1 });
    assert.deepEqual(await rows({ source: waits }), ["payment_confirmed:pending"]);
    await db.query("UPDATE line_push_usage SET usage_day=usage_day-1 WHERE line_channel_id=$1", [channel]);
    await daily();
    assert.equal(pushes.length, 3);
    assert.deepEqual(await rows({ source: waits }), ["payment_confirmed:sent"]);
    assert.equal((await usage()).day_count, 1);
    for (const broken of ["20", -1, 1.5, null, 0]) await t.test(`a limit of ${JSON.stringify(broken)} refuses everything`, async () => {
      await limit(broken); await send();
      assert.deepEqual(pushes, []);
    });
    assert.equal((await db.query("SELECT count(*)::int n FROM app.b033_quota_alerts")).rows[0].n, 0, "the month's limit isn't reached");
  } finally { await allowPeople(); }
});

for (const which of ["daily", "monthly"] as const) test(`the last free place of the ${which} limit: two saves at the same moment send one message; lifted, the other goes out`, async () => {
  const usage = async () => (await db.query("SELECT day_count,pushed_count+reserved_count used FROM line_push_usage WHERE line_channel_id=$1", [channel])).rows[0];
  const free = async (places: number) => {
    const { day_count, used } = await usage();
    if (which === "daily") await setPlatform("line_push", { ...ON, allowed_contact_ids: [...people.keys()], daily_limit: day_count + places });
    else process.env.LINE_PUSH_MONTHLY_LIMIT = String(used + places);
  };
  await confirmPayment(admin, await payment());
  await settled();
  pushes = [];
  const before = await usage(), ids = [await payment(), await payment()];
  const all = async () => (await Promise.all(ids.map(source => rows({ source })))).flat().sort();
  answer = async () => { await new Promise(resolve => setTimeout(resolve, 200)); return 200; };
  try {
    await free(1);
    await Promise.all(ids.map(id => confirmPayment(admin, id)));
    await settled();
    assert.equal(pushes.length, 1);
    assert.deepEqual(await usage(), { day_count: before.day_count + 1, used: before.used + 1 });
    assert.deepEqual(await all(), ["payment_confirmed:pending", "payment_confirmed:sent"]);
    await daily();
    assert.equal(pushes.length, 1, "still full");
    await free(1);
    await daily();
    assert.equal(pushes.length, 2);
    assert.notEqual(pushes[0].key, pushes[1].key);
    assert.deepEqual(await all(), ["payment_confirmed:sent", "payment_confirmed:sent"]);
  } finally { process.env.LINE_PUSH_MONTHLY_LIMIT = switches.LINE_PUSH_MONTHLY_LIMIT; await allowPeople(); }
});

test("cut off before anything was reserved: the daily run sends it, although its five minutes are long over", async () => {
  const id = await payment();
  await withoutSending(() => confirmPayment(admin, id));
  const { recipient, claim } = (await db.query(`SELECT r.id recipient,d.claim_id claim FROM app.b120_handoff_deliveries d JOIN app.b120_handoff_recipients r ON r.id=d.recipient_id
    JOIN app.b120_handoff_events e ON e.id=r.event_id WHERE e.source_id=$1`, [id])).rows[0];
  await svc(null, c => c.query("SELECT app.b120_context($1,$2,true)", [ORG_ID, recipient]));
  await db.query(`UPDATE notifications SET created_at=created_at-interval '9 hours',scheduled_for=scheduled_for-interval '9 hours'
    WHERE id=(SELECT notification_id FROM app.b120_handoff_deliveries WHERE claim_id=$1)`, [claim]);
  assert.deepEqual(await now("payment", id), [], "a second try right after the save isn't made");
  await daily();
  assert.equal(pushes.length, 1);
  assert.deepEqual(await rows({ source: id }), ["payment_confirmed:sent"]);
});

test("read again right before sending: friend, consent, setting, role, allowed list, company switches, monthly limit", async t => {
  const contact = () => lease.contact;
  const cases: [string, () => Promise<unknown>, () => Promise<unknown>][] = [
    ["no friend any more", () => db.query("UPDATE line_account_links SET is_friend=false WHERE contact_id=$1", [contact()]),
      () => db.query("UPDATE line_account_links SET is_friend=true WHERE contact_id=$1", [contact()])],
    ["LINE messages turned off", () => db.query("UPDATE line_account_links SET notification_opt_in=false WHERE contact_id=$1", [contact()]),
      () => db.query("UPDATE line_account_links SET notification_opt_in=true WHERE contact_id=$1", [contact()])],
    ["result messages turned off", () => db.query("INSERT INTO app.b120_handoff_preferences(org_id,persona,contact_id,handoff_result) VALUES($1,'tenant',$2,false)", [ORG_ID, contact()]),
      () => db.query("DELETE FROM app.b120_handoff_preferences WHERE contact_id=$1", [contact()])],
    ["not a tenant of this lease any more", () => db.query("DELETE FROM lease_parties WHERE lease_id=$1 AND contact_id=$2", [lease.id, contact()]),
      () => db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, lease.id, contact()])],
    ["not on the list of allowed people", () => setPlatform("line_push", { ...ON, allowed_contact_ids: [randomUUID()] }), allowPeople],
    ["the company's rent messages off", () => orgFlags({ line_rent_push: false }), () => orgFlags({ line_rent_push: true })],
    ["the platform's LINE messages off", () => setPlatform("line_push", { enabled: false, allowed_org_ids: [ORG_ID], allowed_contact_ids: [...people.keys()] }), allowPeople],
  ];
  for (const [name, off, on] of cases) await t.test(name, async () => {
    const id = await payment();
    await withoutSending(() => confirmPayment(admin, id));
    await off();
    try { await now("payment", id); assert.deepEqual(pushes, []); } finally { await on(); }
  });
  await t.test("the monthly limit is reached", async () => {
    const used = Number((await db.query("SELECT sum(pushed_count+reserved_count) n FROM line_push_usage WHERE line_channel_id=$1", [channel])).rows[0].n);
    assert.ok(used > 0);
    process.env.LINE_PUSH_MONTHLY_LIMIT = String(used);
    const id = await payment();
    try { await confirmPayment(admin, id); await settled(); assert.deepEqual(pushes, []); }
    finally { process.env.LINE_PUSH_MONTHLY_LIMIT = switches.LINE_PUSH_MONTHLY_LIMIT; }
    assert.doesNotMatch((await rows({ source: id }))[0], /:sent/);
  });
});

test("while one of the Worker's switches is off, a save starts nothing", async () => {
  for (const key of ["LINE_PLATFORM_ENABLED", "B137_LINE_PUSH_ENABLED", "LINE_LIVE_TRANSPORT", "LINE_PUSH_QUOTA_GUARD", "LINE_PUSH_MONTHLY_LIMIT"] as const) {
    delete process.env[key];
    try { await confirmPayment(admin, await payment()); } finally { process.env[key] = switches[key]; }
    assert.equal(work.length, 0, key);
  }
  assert.deepEqual(pushes, []);
});

test("another company's id, an unknown id and a sandbox reach nobody", async (t: TestContext) => {
  assert.deepEqual(await now("payment", randomUUID()), []);
  const id = await payment();
  await withoutSending(() => confirmPayment(admin, id));
  assert.deepEqual(await now("vendor_job", id), [], "a payment is no job");
  assert.deepEqual(await now("visit", id), []);
  for (const role of ["anon", "authenticated"]) await t.test(role, async () => {
    assert.equal((await db.query(`SELECT has_function_privilege($1,'app.b120_line_of(text,uuid,boolean,text[],jsonb)','EXECUTE')
      OR has_function_privilege($1,'app.b120_close_unanswered(uuid,text[],jsonb)','EXECUTE')
      OR has_function_privilege($1,'app.b120_staff_note(uuid,boolean,text,uuid[])','EXECUTE') p`, [role])).rows[0].p, false);
  });
  assert.deepEqual(pushes, []);
});

// PLT-55-AC16: what staff read when a tenant without an Email address didn't get the message.
const tenantName = async (contact = lease.contact) => (await db.query("SELECT display_name n FROM contacts WHERE id=$1", [contact])).rows[0].n as string;
const paymentNote = async (id: string, who = admin) => (await paymentLineNotes(who, [id])).get(id);
const visitNote = (r: Repair, who = admin) => visitLineNote(who, r.ticket);
const linkIs = (change: string) => db.query(`UPDATE line_account_links SET ${change} WHERE contact_id=$1`, [lease.contact]);
const linkIsWell = () => linkIs("is_friend=true,notification_opt_in=true,consented_at=now(),consent_text_key='line.binding.v1'");

test("AC16: refused or unclear, staff read it at once; it goes when a later attempt is accepted", async t => {
  t.mock.method(console, "warn", () => {});
  const name = await tenantName();
  const id = await payment();
  answer = () => 500;
  await confirmPayment(admin, id);
  assert.equal(await paymentNote(id), undefined, "nothing while LINE is still being asked");
  await settled();
  assert.equal(await paymentNote(id), `無法確認 LINE 通知是否送出，請直接告知${name}繳款結果。`);
  assert.equal(await paymentNote(id, { ...admin, locale: "en" }),
    `We can't confirm that the LINE message was sent. Please tell ${name} the payment result directly.`);
  answer = () => 200;
  await daily();
  assert.equal(await paymentNote(id), undefined);

  const r = await repair();
  answer = () => 400;
  await staffPhone(r, LATE1);
  await settled();
  assert.equal(await visitNote(r), `LINE 通知未送出，請直接告知${name}到場時間。`);
  answer = () => 200;
  await staffPhone(r, LATE2);
  await settled();
  assert.equal(await visitNote(r), undefined, "the new time arrived");
});

test("AC16: with an Email address there is no line, nor for the question about a time", async t => {
  t.mock.method(console, "warn", () => {});
  answer = () => 400;
  const id = await payment(), r = await repair();
  await db.query("UPDATE contacts SET email='payer@example.invalid' WHERE id=$1", [lease.contact]);
  try {
    await confirmPayment(admin, id);
    await settled();
    assert.equal(await paymentNote(id), undefined);
  } finally { await db.query("UPDATE contacts SET email=NULL WHERE id=$1", [lease.contact]); }
  await propose(r, LATE1);
  await settled();
  assert.equal(await visitNote(r), undefined);
});

test("AC16: connected, but not to be reached: the same line. Said no, switched off or not connected: none", async t => {
  const name = await tenantName(), refused = `LINE 通知未送出，請直接告知${name}繳款結果。`;
  const cases: [string, string | undefined, () => Promise<unknown>, () => Promise<unknown>][] = [
    ["not a friend", refused, () => linkIs("is_friend=false"), linkIsWell],
    ["friendship unknown", refused, () => linkIs("is_friend=NULL"), linkIsWell],
    ["hasn't answered about these messages yet", refused, () => linkIs("notification_opt_in=false,consented_at=NULL,consent_text_key=NULL"), linkIsWell],
    ["said no", undefined, () => linkIs("notification_opt_in=false"), linkIsWell],
    ["turned the messages off", undefined, () => db.query("INSERT INTO app.b120_handoff_preferences(org_id,persona,contact_id,handoff_result) VALUES($1,'tenant',$2,false)", [ORG_ID, lease.contact]),
      () => db.query("DELETE FROM app.b120_handoff_preferences WHERE contact_id=$1", [lease.contact])],
    ["not connected", undefined, () => linkIs("status='unlinked',unlinked_at=now()"), () => linkIs("status='linked',unlinked_at=NULL")],
    ["the company's rent messages off", undefined, async () => { await linkIs("is_friend=false"); await orgFlags({ line_rent_push: false }); },
      async () => { await linkIsWell(); await orgFlags({ line_rent_push: true }); }],
    ["the platform's LINE messages off", undefined, async () => { await linkIs("is_friend=false"); await setPlatform("line_push", { enabled: false, allowed_org_ids: [ORG_ID] }); },
      async () => { await linkIsWell(); await allowPeople(); }],
    ["the Worker's LINE messages off", undefined, async () => { await linkIs("is_friend=false"); process.env.B137_LINE_PUSH_ENABLED = "false"; },
      async () => { await linkIsWell(); process.env.B137_LINE_PUSH_ENABLED = "true"; }],
    ["not on the list of allowed people", undefined, async () => { await linkIs("is_friend=false"); await setPlatform("line_push", { ...ON, allowed_contact_ids: [randomUUID()] }); },
      async () => { await linkIsWell(); await allowPeople(); }],
  ];
  for (const [title, expected, off, on] of cases) await t.test(title, async () => {
    await off();
    try {
      const id = await payment();
      await confirmPayment(admin, id);
      await settled();
      assert.deepEqual(pushes, []);
      assert.equal(await paymentNote(id), expected);
    } finally { await on(); }
  });
});

test("AC16: waiting for a free place in the limit isn't a refusal", async () => {
  const id = await payment();
  await db.query("UPDATE platform_settings SET value=value||'{\"daily_limit\":0}' WHERE key='line_push'");
  try { await confirmPayment(admin, id); await settled(); assert.deepEqual(pushes, []); assert.equal(await paymentNote(id), undefined); }
  finally { await allowPeople(); }
});

test("AC16: it ends with a new report, after 14 days, and when the visit begins, changes or is cancelled", async t => {
  t.mock.method(console, "warn", () => {});
  answer = () => 400;
  const reported = await payment();
  await rejectPayment(admin, reported, "Synthetic reason", { quiet: true, bell: true });
  await settled();
  assert.ok(await paymentNote(reported));
  await payment();
  assert.equal(await paymentNote(reported), undefined, "the tenant has reported again");
  const old = await payment();
  await confirmPayment(admin, old);
  await settled();
  await db.query("UPDATE payments SET submitted_at=submitted_at-interval '30 days' WHERE lease_id=$1", [lease.id]);
  await age(old, 13 * 24);
  assert.ok(await paymentNote(old));
  await age(old, 25);
  assert.equal(await paymentNote(old), undefined);

  const r = await repair(), begun = await repair();
  await staffPhone(r, LATE1);
  await settled();
  assert.ok(await visitNote(r));
  answer = () => 200;
  await propose(r, LATE2);
  await settled();
  assert.equal(await visitNote(r), undefined, "another time is being asked");
  answer = () => 400;
  const id = await staffPhone(begun, LATE1);
  await settled();
  assert.ok(await visitNote(begun));
  await db.query("ALTER TABLE app.b013_repair_appointments DISABLE TRIGGER USER");
  try { await db.query("UPDATE app.b013_repair_appointments SET proposed_start=clock_timestamp()-interval '1 minute' WHERE id=$1", [id]); }
  finally { await db.query("ALTER TABLE app.b013_repair_appointments ENABLE TRIGGER USER"); }
  assert.equal(await visitNote(begun), undefined, "the visit has begun");
});

test("AC16: on a shared lease only the tenant the message was for is named, and only to this company's staff", async t => {
  t.mock.method(console, "warn", () => {});
  const user = randomUUID();
  await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [user, user + "@example.invalid"]);
  const other = (await db.query(`INSERT INTO contacts(org_id,is_tenant,display_name,user_id,locale) VALUES($1,true,'合租人 甲',$2,'zh-TW') RETURNING id::text`, [ORG_ID, user])).rows[0].id as string;
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')", [ORG_ID, lease.id, other]);
  await link(other, user, "tenant");
  answer = () => 400;
  const id = await payment();
  await db.query("UPDATE payments SET payer_contact_id=$2,submitted_by=$3 WHERE id=$1", [id, other, user]);
  await rejectPayment(admin, id, "Synthetic reason", { quiet: true, bell: true });
  await settled();
  const expected = "LINE 通知未送出，請直接告知合租人 甲繳款結果。";
  assert.equal(await paymentNote(id), expected);
  assert.ok(!expected.includes(await tenantName()));
  const history = await rejectedReportHistory(admin, lease.id, day(0).slice(0, 7));
  assert.equal(history.state, "ready");
  const line = history.state === "ready" && history.lines.find(l => l.id === id);
  assert.ok(line);
  assert.equal(line.lineNote, expected);
  // What the database answers has no reason in it, and a page gets only the sentence.
  assert.deepEqual((await svc(null, c => c.query("SELECT * FROM app.b120_staff_note($1,true,'payment',$2)", [ORG_ID, [id]]))).rows,
    [{ about_id: id, state: "refused", tenant: "合租人 甲" }]);
  assert.doesNotMatch(JSON.stringify(history), /line_refused|line_failed|released|is_friend/);
  for (const [who, session] of Object.entries<Session>({ tenant, owner: { ...admin, kind: "owner", role: null }, vendor: { ...admin, kind: "vendor", role: null } as unknown as Session,
    maintenance: { ...admin, role: "maintenance" }, sandbox: { ...admin, environment: "sandbox" } })) assert.equal(await paymentNote(id, session), undefined, who);
  assert.deepEqual((await svc(null, c => c.query("SELECT * FROM app.b120_staff_note($1,true,'payment',$2)", [randomUUID(), [id]]))).rows, [], "another company");
});
