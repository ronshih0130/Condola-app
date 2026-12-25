// Rent reminder mail on a database: planning, sending through the real sendMail with a fake provider, and what stops it.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { POST } from "../app/api/cron/reminders/route";
import { ORG_ID, USERS } from "./ids";
import { sendMail, useEmailBinding as setBinding } from "./mail";
import { runRentReminderMail, STEP_LIMIT_MS } from "./rent-reminder-mail";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
type Mail = { to: string; subject: string; text?: string; html?: string; replyTo?: string };
type Bill = { invoice: string; lease: string };
const TENANT = "tenant-one@example.test", SECOND = "tenant-two@example.test";
const saved = { ...process.env }, realFetch = globalThis.fetch;
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client, bill: Bill, contact: string;
let mails: Mail[], onSend: () => Promise<void>;

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  globalThis.fetch = async () => { throw new Error("No network in this test"); };
});
test.after(async () => {
  globalThis.fetch = realFetch;
  setBinding(undefined);
  await db.end();
  await clone.cleanup();
});
test.beforeEach(async () => {
  process.env = { ...saved, DATABASE_URL: clone.url, HYPERDRIVE_ENABLED: "false", DEMO_MODE: "true", ID_DOC_ENCRYPTION_KEY: randomBytes(32).toString("hex") } as NodeJS.ProcessEnv;
  await resetAndSeed();
  await db.query("DELETE FROM app.b033_line_limits"); // The mail count of the day.
  Object.assign(process.env, { CONDOLA_ENV: "staging", MAIL_PROVIDER: "cloudflare", MAIL_ALLOWED_RECIPIENTS: `${TENANT},${SECOND}`,
    MAIL_ALLOWED_UNTIL: new Date(Date.now() + 86_400_000).toISOString(), MAIL_DAILY_LIMIT: "30", CRON_SECRET: "synthetic-cron-test" });
  mails = [];
  onSend = async () => {};
  setBinding({ async send(message) { mails.push(message as Mail); await onSend(); return { messageId: `fake-${mails.length}` }; } });
  // Only the bills of these tests are near a reminder day.
  await db.query("UPDATE invoices SET due_date=due_date-400 WHERE due_date > now()::date-60");
  const seeded = (await db.query<{ lease: string; contact: string }>(`SELECT l.id::text AS lease,c.id::text AS contact FROM leases l
    JOIN lease_parties lp ON lp.org_id=l.org_id AND lp.lease_id=l.id AND lp.role='primary' JOIN contacts c ON c.id=lp.contact_id
    WHERE l.org_id=$1 AND c.user_id=$2 AND l.status='active'`, [ORG_ID, USERS.tenant2])).rows[0];
  contact = seeded.contact;
  await db.query("UPDATE contacts SET email=$2,locale='zh-TW' WHERE id=$1", [contact, TENANT]);
  bill = await newBill(seeded.lease, 3);
  await switchOn();
});

const mine = () => mails.filter(mail => [TENANT, SECOND].includes(mail.to));
const run = () => runRentReminderMail();
/** `days` from today, on the company's calendar. Today is `days` before the due date, or after it when negative. */
async function newBill(lease: string, days: number, amount = 1_850_000): Promise<Bill> {
  const invoice = (await db.query<{ id: string }>(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,period_end,status,source)
    SELECT l.org_id,l.property_id,l.id,$2,'TWD',(now() AT TIME ZONE o.timezone)::date+$3::int,'2026-04-01','2026-04-30','open','one_off'
    FROM leases l JOIN organizations o ON o.id=l.org_id WHERE l.id=$1 RETURNING id::text`, [lease, randomUUID(), days])).rows[0].id;
  await db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor)
    VALUES($1,$2,1,'rent','Rent',$3::bigint,$3::bigint)`, [ORG_ID, invoice, amount]);
  return { invoice, lease };
}
const due = async (invoice: string, days: number) => (await db.query<{ day: string }>(`UPDATE invoices i SET due_date=(now() AT TIME ZONE o.timezone)::date+$2::int
  FROM organizations o WHERE o.id=i.org_id AND i.id=$1 RETURNING to_char(i.due_date,'YYYY-MM-DD') AS day`, [invoice, days])).rows[0].day;
const pay = (invoice: string) => db.query("UPDATE invoices SET status='paid',paid_minor=total_minor WHERE id=$1", [invoice]);
async function setting(key: string, value: unknown) {
  await db.query("INSERT INTO platform_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, JSON.stringify(value)]);
}
const orgFlags = (flags: Record<string, boolean>) => db.query("UPDATE organizations SET feature_flags=feature_flags||$2::jsonb WHERE id=$1", [ORG_ID, JSON.stringify(flags)]);
const listed = { enabled: true, allowed_org_ids: [ORG_ID] };
async function switchOn() {
  for (const key of ["notification_delivery_v2", "handoff_notifications_v3", "notification_center_v2", "rent_reminder_mail"]) await setting(key, listed);
  await setting("rent_reminders_v2", { enabled: false, allowed_org_ids: [] });
  await orgFlags({ brand_v2: true, brand_v3: true, notification_delivery_v2: true, handoff_notifications_v3: true, notification_center_v2: true, rent_reminders_v2: false });
  for (const [type, offset] of [["rent_due", -3], ["rent_overdue", 1]]) {
    await db.query(`INSERT INTO reminder_rules(org_id,event_type,offsets_days,channels,is_enabled) VALUES($1,$2,ARRAY[$3::smallint],'{email}',true)
      ON CONFLICT(org_id,event_type) DO UPDATE SET offsets_days=excluded.offsets_days,channels=excluded.channels,is_enabled=true`, [ORG_ID, type, offset]);
  }
}
const attempts = async () => (await db.query<{ status: string; failure_code: string | null; provider_ref: string | null }>(
  "SELECT status,failure_code,provider_ref FROM app.b028_delivery_attempts WHERE source_kind='b136_rent' ORDER BY created_at,id")).rows;
const written = async () => (await db.query<{ events: number; owners: number; admissions: number; attempts: number }>(`SELECT
  (SELECT count(*)::int FROM app.b010_source_events) events,(SELECT count(*)::int FROM app.b136_rent_event_owners) owners,
  (SELECT count(*)::int FROM app.b136_rent_admissions) admissions,(SELECT count(*)::int FROM app.b028_delivery_attempts) attempts`)).rows[0];
const nothing = { events: 0, owners: 0, admissions: 0, attempts: 0 };

test("a tenant gets one mail 3 days before the due date and one on the first day overdue, on no other day", async () => {
  for (const days of [7, 4, 2, 1, 0, -2, -7]) {
    await due(bill.invoice, days);
    await run();
  }
  assert.equal(mails.length, 0);
  assert.deepEqual(await written(), nothing);
  const before = await due(bill.invoice, 3);
  assert.deepEqual(await run(), { planned: 1, processed: 1, accepted: 1, failed: 0, skipped: null });
  const [y, m, d] = before.split("-").map(Number);
  assert.equal(mails[0].to, TENANT);
  assert.equal(mails[0].subject, `[測試] 租多啦｜4 月帳單將於 ${y}年${m}月${d}日 到期`);
  assert.match(mails[0].text!, /4 月帳單尚欠 NT\$18,500/);
  assert.ok(mails[0].text!.includes(`/t/pay?lease=${bill.lease}&via=n`), "TEN-64-AC7: the link names the lease");
  await due(bill.invoice, -1);
  assert.equal((await run()).accepted, 1);
  assert.equal(mails[1].subject, "[測試] 租多啦｜4 月帳單已過繳款日");
  assert.equal(mails.length, 2);
  // At most two for one bill, also when its due date moves later.
  for (const days of [3, -1]) { await due(bill.invoice, days); await run(); }
  assert.equal(mails.length, 2);
  assert.deepEqual((await attempts()).map(a => [a.status, a.provider_ref]), [["accepted", "fake-1"], ["accepted", "fake-2"]]);
});

test("a bill paid between the start of the run and the send gets nothing", async () => {
  const second = await newBill(bill.lease, 3);
  onSend = async () => { await pay(bill.invoice); await pay(second.invoice); };
  const result = await run();
  assert.equal(result.planned, 2);
  assert.equal(mails.length, 1, "the second bill was paid while the first mail went out");
  assert.deepEqual((await attempts()).map(a => a.status).sort(), ["accepted", "queued"]);
  assert.equal((await run()).processed, 0);
  assert.equal(mails.length, 1);
});

test("paid and partly paid bills", async () => {
  await db.query("UPDATE invoices SET status='partially_paid',paid_minor=850000 WHERE id=$1", [bill.invoice]);
  await pay((await newBill(bill.lease, 3)).invoice);
  await run();
  assert.equal(mails.length, 1);
  assert.match(mails[0].text!, /尚欠 NT\$10,000/);
});

test("a second run and two runs at once send nothing twice", async () => {
  await Promise.all([run(), run()]);
  assert.equal(mails.length, 1);
  assert.deepEqual(await run(), { planned: 0, processed: 0, accepted: 0, failed: 0, skipped: null });
  assert.equal(mails.length, 1);
});

test("a bill that someone else is changing is tried again in the same run", async () => {
  const other = new Client({ connectionString: clone.url });
  await other.connect();
  try {
    await other.query("BEGIN");
    await other.query("SELECT 1 FROM invoices WHERE id=$1 FOR UPDATE", [bill.invoice]);
    const running = run();
    await new Promise(resolve => setTimeout(resolve, 3000)); // The planner waits 2 seconds at most.
    await other.query("COMMIT");
    assert.deepEqual(await running, { planned: 1, processed: 1, accepted: 1, failed: 0, skipped: null });
  } finally { await other.end(); }
});

test("a crash after the provider accepted the mail and before that was written down never sends it again", async () => {
  // The claim is gone when the result comes back, so writing it down fails as it would after a crash.
  onSend = async () => { await db.query("UPDATE app.b028_delivery_attempts SET claim_token_hash=repeat('0',64) WHERE source_kind='b136_rent'"); };
  assert.equal((await run()).failed, 1);
  assert.equal(mails.length, 1);
  await run();
  await db.query("UPDATE app.b028_delivery_attempts SET claim_expires_at=now()-interval '1 second' WHERE source_kind='b136_rent'");
  await run();
  await run();
  assert.equal(mails.length, 1);
  assert.deepEqual(await attempts(), [{ status: "unknown", failure_code: "b120_started_expired", provider_ref: null }]);
});

test("one mail that can't be written down doesn't stop the others", async () => {
  await newBill(bill.lease, 3);
  onSend = async () => { if (mails.length === 1) await db.query("UPDATE app.b028_delivery_attempts SET claim_token_hash=repeat('0',64) WHERE status='claimed'"); };
  const result = await run();
  assert.deepEqual([result.accepted, result.failed, mails.length], [2, 1, 2]);
  assert.deepEqual((await attempts()).map(a => a.status).sort(), ["accepted", "claimed"]);
});

test("a crash before the mail was handed over sends it once in the next run", async () => {
  await db.query("SELECT app.rent_reminder_mail_schedule($1,$2,now())", [ORG_ID, bill.invoice]);
  assert.equal((await db.query("SELECT * FROM app.rent_reminder_mail_claim($1,120)", [ORG_ID])).rowCount, 1);
  await run();
  assert.equal(mails.length, 0, "still claimed by the run that stopped");
  await db.query("UPDATE app.b028_delivery_attempts SET claim_expires_at=now()-interval '1 second'");
  await run();
  await run();
  assert.equal(mails.length, 1);
});

test("a provider that refuses or gives no answer is not asked again", async () => {
  setBinding({ async send(message) { mails.push(message as Mail); return { rejected: true }; } });
  await run();
  await run();
  assert.equal(mails.length, 1);
  await due(bill.invoice, -1);
  setBinding({ async send(message) { mails.push(message as Mail); throw new Error("gone"); } });
  await run();
  await run();
  assert.equal(mails.length, 2);
  assert.deepEqual((await attempts()).map(a => [a.status, a.failure_code]), [["failed", "mail_refused"], ["unknown", "mail_unknown"]]);
});

test("MGT-203-AC1: a bill issued late counts from its own due date, not from its rent month or payment day", async () => {
  // April's bill, issued today and due in 7 days.
  await due(bill.invoice, 7);
  await run();
  assert.equal(mails.length, 0);
  const day = await due(bill.invoice, 3);
  await run();
  const [y, m, d] = day.split("-").map(Number);
  assert.equal(mails.length, 1);
  assert.match(mails[0].text!, new RegExp(`4 月帳單尚欠 .*將於 ${y}年${m}月${d}日 到期`));
});

test("every other kind stays exactly as it was", async () => {
  await db.query("DELETE FROM app.b028_delivery_attempts");
  for (const kind of ["b028_event", "b120_handoff", "line_notification", "invitation", "rent_due", "rent_overdue", "owner_payment_reminder"]) {
    await db.query(`INSERT INTO app.b028_delivery_attempts(org_id,source_kind,source_id,recipient_key,channel,created_at)
      VALUES($1,$2,$3,$4,'email',now()-interval '1 day')`, [ORG_ID, kind, randomUUID(), "tenant:" + contact]);
  }
  const rows = async () => (await db.query("SELECT * FROM app.b028_delivery_attempts WHERE source_kind<>'b136_rent' ORDER BY id")).rows;
  const before = await rows();
  assert.equal((await run()).accepted, 1);
  assert.equal(mails.length, 1);
  assert.deepEqual(await rows(), before);
});

for (const [name, change, sent] of [
  ["another address", { MAIL_ALLOWED_RECIPIENTS: "someone-else@example.invalid" }, 0],
  ["no list", { MAIL_ALLOWED_RECIPIENTS: "" }, 0],
  ["after the end date", { MAIL_ALLOWED_UNTIL: new Date(Date.now() - 1000).toISOString() }, 0],
  ["no daily number", { MAIL_DAILY_LIMIT: "" }, 0],
  ["over the daily number of 30, shared with the other test mails", { MAIL_DAILY_LIMIT: "30" }, 29],
] as const) {
  test(`staging filter: ${name}`, async () => {
    Object.assign(process.env, change);
    if (sent) {
      for (let i = 1; i < 32; i++) await newBill(bill.lease, 3);
      assert.equal((await sendMail({ to: SECOND, subject: "Synthetic", text: "x", html: "x" }, "joining_code")).ok, true);
      mails = [];
    }
    const result = await run();
    assert.equal(mails.length, sent);
    assert.equal(result.accepted, sent);
    const rows = await attempts();
    assert.equal(rows.length, sent ? 32 : 1);
    assert.equal(rows.filter(a => a.status === "failed" && a.failure_code === "mail_refused").length, rows.length - sent);
    await run();
    assert.equal(mails.length, sent);
  });
}

test("off, malformed or missing: nothing is sent and nothing is written", async () => {
  for (const value of [{ enabled: false, allowed_org_ids: [ORG_ID] }, { enabled: "true", allowed_org_ids: [ORG_ID] }, { enabled: true },
    { enabled: true, allowed_org_ids: ORG_ID }, { enabled: true, allowed_org_ids: [ORG_ID, "x"] }, { enabled: true, allowed_org_ids: [randomUUID()] }, "on", null]) {
    await setting("rent_reminder_mail", value);
    await run();
    assert.deepEqual(await written(), nothing);
  }
  await db.query("DELETE FROM platform_settings WHERE key='rent_reminder_mail'");
  assert.deepEqual(await run(), { planned: 0, processed: 0, accepted: 0, failed: 0, skipped: "off" });
  // The database refuses on its own too.
  assert.equal((await db.query("SELECT app.rent_reminder_mail_schedule($1,$2,now()) AS id", [ORG_ID, bill.invoice])).rows[0].id, null);
  assert.deepEqual(await written(), nothing);
  assert.equal(mails.length, 0);
});

test("each other switch and each company rule also closes it", async () => {
  const off = { enabled: false, allowed_org_ids: [] };
  const closes: [string, () => Promise<unknown>][] = [
    ["notification_delivery_v2", () => setting("notification_delivery_v2", off)],
    ["handoff_notifications_v3", () => setting("handoff_notifications_v3", off)],
    ["company handoff_notifications_v3", () => orgFlags({ handoff_notifications_v3: false })],
    ["Brand 3.0", () => orgFlags({ brand_v3: false })],
    // TEN-65-AC3: the switch stands on the page of the bell.
    ["the bell", () => setting("notification_center_v2", off)],
    ["company bell", () => orgFlags({ notification_center_v2: false })],
    ["rule off", () => db.query("UPDATE reminder_rules SET is_enabled=false WHERE org_id=$1", [ORG_ID])],
    ["rule for LINE only", () => db.query("UPDATE reminder_rules SET channels='{line}' WHERE org_id=$1", [ORG_ID])],
    ["other days", () => db.query("UPDATE reminder_rules SET offsets_days='{-5,0}' WHERE org_id=$1", [ORG_ID])],
    ["company setting", () => db.query(`UPDATE organizations SET settings=settings||'{"email_tenant_rent_overdue":false}' WHERE id=$1`, [ORG_ID])],
  ];
  for (const [name, close] of closes) {
    await close();
    await run();
    assert.equal(mails.length, 0, name);
    assert.deepEqual(await attempts(), [], name);
    await resetRows();
    await switchOn();
    await db.query("UPDATE organizations SET settings=settings-'email_tenant_rent_overdue' WHERE id=$1", [ORG_ID]);
  }
  await run();
  assert.equal(mails.length, 1);
});

test("turned off during a run: the next mail stays unsent", async () => {
  await newBill(bill.lease, 3);
  onSend = () => setting("rent_reminder_mail", { enabled: false, allowed_org_ids: [ORG_ID] });
  await run();
  assert.equal(mails.length, 1);
  assert.deepEqual((await attempts()).map(a => a.status).sort(), ["accepted", "queued"]);
});

async function resetRows() {
  await db.query("ALTER TABLE app.b028_delivery_attempt_events DISABLE TRIGGER USER");
  for (const table of ["b028_delivery_attempt_events", "b028_delivery_attempts", "b136_rent_admissions", "b136_rent_event_owners", "b010_source_events"]) await db.query(`DELETE FROM app.${table}`);
  await db.query("ALTER TABLE app.b028_delivery_attempt_events ENABLE TRIGGER USER");
}
/** A second person on the lease. `joined` false: given a login when the lease was made, but never joined. */
async function coTenant(email: string | null, role = "co_tenant", joined = true, adder: Client = db) {
  const user = randomUUID();
  await db.query("INSERT INTO auth.users(id,email,last_sign_in_at) VALUES($1,$2,CASE WHEN $3 THEN now() END)", [user, `${user}@example.test`, joined]);
  const id = (await db.query<{ id: string }>("INSERT INTO contacts(org_id,display_name,is_tenant,email,user_id,phone_e164) VALUES($1,'Synthetic second',true,$2,$3,'+886900000222') RETURNING id::text", [ORG_ID, email, user])).rows[0].id;
  await adder.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4)", [ORG_ID, bill.lease, id, role]);
  return id;
}
const to = () => mails.map(mail => mail.to).sort();
const BOTH = [TENANT, SECOND].sort();

test("two tenants on a lease: each gets their own, at most two per person for one bill", async () => {
  await coTenant(SECOND);
  await coTenant("occupant@example.test", "occupant");
  assert.equal((await run()).planned, 2);
  await run();
  assert.deepEqual(to(), BOTH);
  await due(bill.invoice, -1);
  await run();
  for (const days of [3, -1]) { await due(bill.invoice, days); await run(); }
  assert.deepEqual(to(), [...BOTH, ...BOTH].sort());
});

test("MGT-204: a run while a second tenant is being added waits for that and mails both, also when it takes over 2 seconds", async () => {
  const adder = new Client({ connectionString: clone.url });
  await adder.connect();
  try {
    await adder.query("BEGIN");
    await coTenant(SECOND, "co_tenant", true, adder);
    const running = run();
    await new Promise(resolve => setTimeout(resolve, 3000)); // The planner waits 2 seconds, then tries again.
    await adder.query("COMMIT");
    assert.deepEqual(await running, { planned: 2, processed: 2, accepted: 2, failed: 0, skipped: null });
    assert.deepEqual(to(), BOTH);
  } finally { await adder.end(); }
});

test("MGT-204: a second tenant who is added while the reminder is planned waits for the plan; the first one's mail goes out once", async () => {
  const planner = new Client({ connectionString: clone.url }), adder = new Client({ connectionString: clone.url });
  await planner.connect(); await adder.connect();
  try {
    await planner.query("BEGIN");
    const plan = (invoice: string) => planner.query("SELECT app.rent_reminder_mail_schedule($1,$2,now()) AS people", [ORG_ID, invoice]);
    assert.equal((await plan(bill.invoice)).rows[0].people, 1);
    let added = false;
    const adding = coTenant(SECOND, "co_tenant", true, adder).then(() => { added = true; });
    const pid = (adder as unknown as { processID: number }).processID;
    for (let i = 0; !(await db.query("SELECT cardinality(pg_blocking_pids($1)) > 0 AS yes", [pid])).rows[0].yes; i++) {
      assert.ok(i < 200, "not waiting");
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    // Another bill of the same lease in the same transaction asks for nothing that the waiting side holds.
    const other = await newBill(bill.lease, 3);
    assert.equal((await plan(other.invoice)).rows[0].people, 1);
    assert.equal(added, false);
    await planner.query("COMMIT");
    await adding;
  } finally { await planner.end(); await adder.end(); }
  assert.equal((await run()).accepted, 2);
  assert.deepEqual(to(), [TENANT, TENANT]);
});

test("only tenants who are on the lease now and have joined", async () => {
  const second = await coTenant(SECOND);
  await coTenant("never-joined@example.test", "co_tenant", false);
  const user = (await db.query<{ user_id: string }>("SELECT user_id FROM contacts WHERE id=$1", [second])).rows[0].user_id;
  const states: [string, () => Promise<unknown>, () => Promise<unknown>][] = [
    ["join cancelled", () => db.query("UPDATE contacts SET user_id=NULL WHERE id=$1", [second]), () => db.query("UPDATE contacts SET user_id=$2 WHERE id=$1", [second, user])],
    ["taken off the lease", () => db.query("DELETE FROM lease_parties WHERE contact_id=$1", [second]),
      () => db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')", [ORG_ID, bill.lease, second])],
  ];
  for (const [name, leave, back] of states) {
    // Before planning.
    await leave();
    await run();
    assert.deepEqual(to(), [TENANT], name);
    await resetRows();
    await back();
    // Between planning and sending.
    mails = [];
    await db.query("SELECT app.rent_reminder_mail_schedule($1,$2,now())", [ORG_ID, bill.invoice]);
    assert.equal((await attempts()).length, 2);
    await leave();
    await run();
    assert.deepEqual(to(), [TENANT], name);
    await resetRows();
    await back();
    mails = [];
  }
  await run();
  assert.deepEqual(to(), BOTH, "never-joined still gets nothing");
});

test("each mail names only its own reader, in both languages", async () => {
  const second = await coTenant(SECOND);
  await db.query("UPDATE contacts SET display_name='Synthetic first',phone_e164='+886900000111' WHERE id=$1", [contact]);
  await db.query("UPDATE contacts SET locale='en' WHERE id=$1", [second]);
  // The second tenant has paid 1,234, and staff confirmed it.
  await db.query(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,payer_account_last5,status,source,submitted_by,confirmed_by,confirmed_at)
    SELECT org_id,property_id,id,$2,'TWD',123400,now()::date,'bank_transfer','54321','confirmed','manager_entry',$3,$3,now() FROM leases WHERE id=$1`, [bill.lease, second, USERS.tenant2]);
  await db.query("UPDATE invoices SET status='partially_paid',paid_minor=123400 WHERE id=$1", [bill.invoice]);
  for (const days of [3, -1]) { await due(bill.invoice, days); await run(); }
  assert.equal(mails.length, 4);
  for (const mail of mails) {
    const [own, other] = mail.to === TENANT ? [/Synthetic first你好/, /Synthetic second|900000222|tenant-two/] : [/Hello Synthetic second,/, /Synthetic first|900000111|tenant-one/];
    const all = [mail.subject, mail.text, mail.html, mail.replyTo].join("\n");
    assert.match(mail.text!, own);
    assert.match(all, /NT\$17,266/);
    assert.doesNotMatch(all, other);
    assert.doesNotMatch(all, /1,234|54321/);
  }
  assert.match(mails.find(mail => mail.to === SECOND)!.subject, /^\[測試\] Condola \| Your April bill is due on [A-Z][a-z]+ \d{1,2}, \d{4}$/);
});

test("paid by either tenant, or a report from either: neither gets a mail, also when it happens between the two mails", async () => {
  const second = await coTenant(SECOND);
  const events: [string, () => Promise<unknown>][] = [
    ["paid", () => pay(bill.invoice)], ["report by the first", () => report(contact)], ["report by the second", () => report(second)],
  ];
  for (const [name, happen] of events) for (const when of ["before", "between"] as const) {
    mails = [];
    if (when === "before") await happen(); else onSend = async () => { onSend = async () => {}; await happen(); };
    await run();
    await run();
    assert.equal(mails.length, when === "before" ? 0 : 1, `${name}, ${when}`);
    await resetRows();
    await db.query("UPDATE payments SET status='rejected',rejected_reason='Synthetic' WHERE lease_id=$1 AND status='submitted'", [bill.lease]);
    bill = await newBill(bill.lease, 3);
  }
});

test("on staging two tenants use two of the 30", async () => {
  await coTenant(SECOND);
  process.env.MAIL_DAILY_LIMIT = "3";
  await newBill(bill.lease, 3);
  const result = await run();
  assert.deepEqual([result.planned, result.accepted, mails.length], [4, 3, 3]);
});

test("the limit counts people in both steps and keeps the tenants of one bill together; what is left out is logged once", async t => {
  await coTenant(SECOND);
  for (let i = 0; i < 3; i++) await newBill(bill.lease, 3);
  const errors = t.mock.method(console, "error", () => {});
  const left = () => errors.mock.calls.map(call => call.arguments).filter(line => line[0] === "rent_reminder_mail_left_out").map(line => line[1]);
  const result = await runRentReminderMail(undefined, { limit: 3 });
  assert.deepEqual([result.planned, result.accepted], [4, 4], "2 bills with 2 people each");
  assert.deepEqual(left(), [{ reason: "limit", companies: 0, bills: 2, mails: 0, planned: 4, sent: 4 }]);
  await run();
  assert.equal(mails.length, 8);
  assert.equal(left().length, 1, "nothing was left out this time");
});

test("the step ends within its time: a slow sender leaves the rest unsent, logs one line, and the older mails still start", async t => {
  for (let i = 0; i < 5; i++) await newBill(bill.lease, 3);
  const errors = t.mock.method(console, "error", () => {});
  let clock = 0;
  onSend = async () => { clock += 100_000; }; // Each mail takes 100 seconds.
  const result = await runRentReminderMail(undefined, { elapsed: () => clock });
  assert.deepEqual([result.planned, result.accepted, result.failed], [6, 2, 0], "a third would need more than the 40 seconds left");
  assert.deepEqual(errors.mock.calls.map(call => call.arguments), [["rent_reminder_mail_left_out", { reason: "time", companies: 0, bills: 0, mails: 4, planned: 6, sent: 2 }]]);
  // Time already gone when planning starts: nothing is planned or taken up.
  let gone = 0;
  const ready = async () => { gone = STEP_LIMIT_MS; return { ok: true as const, provider: "cloudflare" as const }; };
  assert.equal((await runRentReminderMail(undefined, { ready, elapsed: () => gone })).processed, 0);
  assert.deepEqual(errors.mock.calls.at(-1)!.arguments[1], { reason: "time", companies: 1, bills: 0, mails: 0, planned: 0, sent: 0 });
  assert.equal(mails.length, 2);
});

test("a tenant's row held at the wrong moment: tried again in the same run, else given back and sent by the next run", async t => {
  const errors = t.mock.method(console, "error", () => {});
  const other = new Client({ connectionString: clone.url });
  await other.connect();
  try {
    for (const [held, sent] of [[3000, 1], [7000, 0]] as const) {
      mails = [];
      await db.query("SELECT app.rent_reminder_mail_schedule($1,$2,now())", [ORG_ID, bill.invoice]);
      await other.query("BEGIN");
      await other.query("SELECT 1 FROM contacts WHERE id=$1 FOR UPDATE", [contact]);
      const running = run();
      await new Promise(resolve => setTimeout(resolve, held)); // The start step waits 2 seconds, twice.
      await other.query("COMMIT");
      assert.equal((await running).accepted, sent);
      assert.deepEqual((await attempts()).map(a => a.status), [sent ? "accepted" : "queued"]);
      if (!sent) {
        assert.ok(errors.mock.calls.some(call => call.arguments[0] === "rent_reminder_mail_left_out" && call.arguments[1].mails === 1));
        assert.equal((await run()).accepted, 1);
      }
      assert.equal(mails.length, 1);
      await resetRows();
    }
  } finally { await other.end(); }
});

test("a row of more than two days ago is not taken up any more; one of the longest possible day still is", async () => {
  // The reminder is of today in both cases, so only the age of the row differs.
  for (const [hours, sent] of [[25, 1], [49, 0]]) {
    await db.query("SELECT app.rent_reminder_mail_schedule($1,$2,now())", [ORG_ID, bill.invoice]);
    await db.query("UPDATE app.b028_delivery_attempts SET created_at=clock_timestamp()-make_interval(hours=>$1)", [hours]);
    assert.equal((await run()).accepted, sent, `${hours} hours`);
    assert.deepEqual((await attempts()).map(a => a.status), [sent ? "accepted" : "queued"]);
    await resetRows();
  }
});

test("only a claim that was never started goes back", async () => {
  await db.query("SELECT app.rent_reminder_mail_schedule($1,$2,now())", [ORG_ID, bill.invoice]);
  type Claim = { attempt_id: string; token: string };
  const claim = async () => (await db.query<Claim>("SELECT * FROM app.rent_reminder_mail_claim($1,120)", [ORG_ID])).rows[0];
  const release = async (c: Claim, token = c.token) => (await db.query<{ n: number }>("SELECT app.rent_reminder_mail_release($1,$2,$3) AS n", [ORG_ID, [c.attempt_id], [token]])).rows[0].n;
  const first = await claim();
  assert.equal(await release(first, "another token"), 0);
  assert.equal(await release(first), 1);
  assert.equal(await release(first), 0);
  const second = await claim();
  assert.equal(second.attempt_id, first.attempt_id);
  assert.equal(await release(first), 0, "the token of an earlier claim");
  await db.query("BEGIN");
  await db.query("SELECT set_config('app.active_org_id',$1,true)", [ORG_ID]);
  await db.query("SELECT app.b136_email_start($1,$2,$3)", [ORG_ID, second.attempt_id, second.token]);
  await db.query("COMMIT");
  assert.equal(await release(second), 0, "started");
  await db.query("UPDATE app.b028_delivery_attempts SET claim_expires_at=now()-interval '1 second'");
  await run();
  assert.equal(mails.length, 0);
  assert.deepEqual((await attempts()).map(a => a.status), ["unknown"]);
});

/** A tenant's payment report: 1,000 of a bill of 18,500 unless given. */
async function report(contactId: string, amount = 100_000) {
  return (await db.query<{ id: string }>(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,payer_account_last5,status,source,submitted_by)
    SELECT org_id,property_id,id,$2,'TWD',$3,now()::date,'bank_transfer','12345','submitted','tenant_portal',$4 FROM leases WHERE id=$1 RETURNING id::text`,
  [bill.lease, contactId, amount, USERS.tenant2])).rows[0].id;
}
const refuse = (id: string) => db.query("UPDATE payments SET status='rejected',rejected_reason='Synthetic' WHERE id=$1", [id]);
/** The same rows as if the plan had been made the day before. */
async function nextDay() {
  for (const table of ["app.b010_source_events", "invoices"]) await db.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
  await db.query("UPDATE app.b010_source_events SET local_date=local_date-1");
  await db.query("UPDATE invoices SET due_date=due_date-1 WHERE id=$1", [bill.invoice]);
  for (const table of ["app.b010_source_events", "invoices"]) await db.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
}

test("a payment report waiting before planning: nothing is planned, for either tenant's report and any amount", async () => {
  const second = await coTenant(SECOND);
  for (const [who, amount] of [[contact, 100], [second, 100], [contact, 1_850_000]] as const) {
    const id = await report(who, amount);
    for (const days of [3, -1]) {
      await due(bill.invoice, days);
      await run();
      assert.equal(mails.length, 0);
      assert.deepEqual(await written(), nothing);
    }
    await db.query("DELETE FROM payments WHERE id=$1", [id]).catch(() => refuse(id));
  }
  await run();
  assert.deepEqual(to(), BOTH, "no report is waiting any more");
});

test("a payment report that arrives between planning and sending stops the mail", async () => {
  await newBill(bill.lease, 3);
  onSend = async () => { await report(contact); };
  assert.equal((await run()).planned, 2);
  assert.equal(mails.length, 1, "the report came in while the first mail went out");
  await run();
  assert.equal(mails.length, 1);
  assert.deepEqual((await attempts()).map(a => a.status).sort(), ["accepted", "queued"]);
});

test("a payment report that arrives after a mail was claimed stops it too", async () => {
  await db.query("SELECT app.rent_reminder_mail_schedule($1,$2,now())", [ORG_ID, bill.invoice]);
  const claim = (await db.query<{ attempt_id: string; token: string }>("SELECT * FROM app.rent_reminder_mail_claim($1,120)", [ORG_ID])).rows[0];
  const id = await report(contact);
  await db.query("SELECT set_config('app.active_org_id',$1,false)", [ORG_ID]);
  const start = async () => (await db.query("SELECT app.b136_email_start($1,$2,$3) AS context", [ORG_ID, claim.attempt_id, claim.token])).rows[0].context;
  assert.equal(await start(), null);
  await refuse(id);
  assert.equal((await start())?.email, TENANT, "only the report held it back");
});

test("a report refused after the day has passed brings no late mail; the overdue mail follows its own date", async () => {
  // One bill was planned before the report came, the other wasn't.
  await db.query("SELECT app.rent_reminder_mail_schedule($1,$2,now())", [ORG_ID, bill.invoice]);
  const other = await newBill(bill.lease, 3);
  const id = await report(contact);
  await run();
  await nextDay();
  await due(other.invoice, 2);
  await refuse(id);
  await run();
  assert.equal(mails.length, 0);
  assert.deepEqual((await attempts()).map(a => a.status), ["queued"]);
  await due(bill.invoice, -1);
  await due(other.invoice, -1);
  await run();
  assert.deepEqual(mails.map(mail => mail.subject), Array(2).fill("[測試] 租多啦｜4 月帳單已過繳款日"));
});

test("no Email, an archived contact and a tenant who turned reminders off get nothing", async () => {
  for (const [name, change] of [
    ["no Email", "UPDATE contacts SET email=NULL WHERE id=$1"],
    ["archived", "UPDATE contacts SET archived_at=now() WHERE id=$1"],
    ["turned off", `INSERT INTO app.b120_handoff_preferences(org_id,persona,contact_id,handoff_action) SELECT org_id,'tenant',id,false FROM contacts WHERE id=$1`],
  ]) {
    await db.query(change, [contact]);
    await run();
    assert.equal(mails.length, 0, name);
    assert.equal((await attempts()).some(a => a.status === "accepted"), false, name);
    await resetRows();
    await db.query("DELETE FROM app.b120_handoff_preferences WHERE contact_id=$1", [contact]);
    await db.query("UPDATE contacts SET email=$2,archived_at=NULL,locale='zh-TW' WHERE id=$1", [contact, TENANT]);
  }
  await run();
  assert.equal(mails.length, 1);
});

test("a tenant who has left gets nothing; on the day of the move-out the reminder still goes", async () => {
  await due(bill.invoice, -1);
  const left = (days: number) => db.query("UPDATE leases l SET moved_out_on=(now() AT TIME ZONE o.timezone)::date+$2::int FROM organizations o WHERE o.id=l.org_id AND l.id=$1", [bill.lease, days]);
  await left(-1);
  await run();
  assert.equal(mails.length, 0);
  assert.deepEqual(await written(), nothing);
  await left(0);
  await run();
  assert.equal(mails.length, 1);
});

const cron = () => POST(new Request("https://example.invalid/api/cron/reminders", { method: "POST", headers: { "x-cron-secret": "synthetic-cron-test" } }));

test("the daily job: tenants get the new mail only, staff keep the older one, and a second run adds nothing", async () => {
  process.env.CONDOLA_ENV = "production"; // The provider is fake. This is the path without the staging list.
  await due(bill.invoice, -1);
  assert.equal((await cron()).status, 200);
  assert.deepEqual(mine().map(mail => mail.subject), ["租多啦｜4 月帳單已過繳款日"]);
  const staff = mails.filter(mail => /4 月帳單尚未繳清$/.test(mail.subject));
  assert.ok(staff.length > 0, "the older staff mail still goes");
  const count = mails.length;
  assert.equal((await cron()).status, 200);
  assert.equal(mails.length, count);
});

test("the older tenant mail and the new one never both go, in either order", async () => {
  process.env.CONDOLA_ENV = "production";
  await due(bill.invoice, -1);
  await cron();
  assert.equal(mine().length, 1);
  await orgFlags({ brand_v3: false, handoff_notifications_v3: false });
  await cron();
  assert.equal(mine().length, 1, "back on the older brand on the same day");

  await switchOn();
  await orgFlags({ brand_v3: false });
  await due((await newBill(bill.lease, -1)).invoice, -1);
  await cron();
  assert.equal(mine().length, 2, "a company without Brand 3.0 keeps the older tenant mail");
  await orgFlags({ brand_v3: true });
  await cron();
  assert.equal(mine().length, 2, "Brand 3.0 on the same day");
});

test("MGT-216: whom the staff lease page names gets no mail, and every other tenant on the lease does", async () => {
  const named = async () => (await db.query<{ contact_id: string; reason: string }>("SELECT contact_id::text,reason FROM app.rent_reminder_mail_left_out($1,$2)", [ORG_ID, bill.lease])).rows;
  const rule = (type: string, on: boolean) => db.query("UPDATE reminder_rules SET is_enabled=$3 WHERE org_id=$1 AND event_type=$2", [ORG_ID, type, on]);
  const second = await coTenant(SECOND);
  const user = (await db.query<{ id: string }>("SELECT user_id::text AS id FROM contacts WHERE id=$1", [second])).rows[0].id;
  const off = "INSERT INTO app.b120_handoff_preferences(org_id,persona,contact_id,handoff_action) SELECT org_id,'tenant',id,false FROM contacts WHERE id=$1";
  const older = "INSERT INTO app.b010_tenant_due_preferences(org_id,user_id,due_enabled) SELECT org_id,user_id,false FROM contacts WHERE id=$1";
  for (const [name, change, overdue, reason, before, after] of [
    ["nothing", "SELECT $1::uuid", true, null, true, true],
    ["never joined", "UPDATE auth.users SET last_sign_in_at=NULL WHERE id=(SELECT user_id FROM contacts WHERE id=$1)", true, "not_joined", false, false],
    ["turned off", off, true, "turned_off", false, false],
    // Spec-Change: TEN-65-AC1 — only 「輪到我」 decides; the older choice changes neither the mails nor the names.
    ["the older switch, with an overdue reminder", older, true, null, true, true],
    ["the older switch, without an overdue reminder", older, false, null, true, false],
    ["no Email", "UPDATE contacts SET email=NULL WHERE id=$1", true, "no_email", false, false],
  ] as const) {
    await db.query(change, [second]); await rule("rent_overdue", overdue);
    assert.deepEqual(await named(), reason ? [{ contact_id: second, reason }] : [], `MGT216_JOB ${name}`);
    for (const [days, reached] of [[3, before], [-1, after]] as const) {
      mails = []; await resetRows(); await due(bill.invoice, days); await run();
      const everybody = days === 3 || overdue ? [TENANT] : [];
      assert.deepEqual(to(), reached ? [...everybody, SECOND].sort() : everybody, `MGT216_JOB ${name}, ${days} days before the due date`);
    }
    await rule("rent_overdue", true);
    await db.query("DELETE FROM app.b120_handoff_preferences WHERE contact_id=$1", [second]);
    await db.query("DELETE FROM app.b010_tenant_due_preferences WHERE user_id=$1", [user]);
    await db.query("UPDATE contacts SET email=$2 WHERE id=$1", [second, SECOND]);
    await db.query("UPDATE auth.users SET last_sign_in_at=now() WHERE id=$1", [user]);
  }
});

test("TEN-65-AC1: the older choice, on or off, counts for nothing before or after the due date; 輪到我 does", async () => {
  const user = (await db.query<{ id: string }>("SELECT user_id::text AS id FROM contacts WHERE id=$1", [contact])).rows[0].id;
  for (const [olderOn, on, expected] of [[false, true, 1], [true, false, 0], [false, false, 0], [true, true, 1]] as const) for (const days of [3, -1]) {
    await db.query("INSERT INTO app.b010_tenant_due_preferences(org_id,user_id,due_enabled) VALUES($1,$2,$3) ON CONFLICT(org_id,user_id) DO UPDATE SET due_enabled=excluded.due_enabled", [ORG_ID, user, olderOn]);
    await db.query("DELETE FROM app.b120_handoff_preferences WHERE contact_id=$1", [contact]);
    await db.query("INSERT INTO app.b120_handoff_preferences(org_id,persona,contact_id,handoff_action) VALUES($1,'tenant',$2,$3)", [ORG_ID, contact, on]);
    mails = []; await resetRows(); await due(bill.invoice, days); await run();
    assert.equal(mails.length, expected, `TEN65_ONE_SWITCH older ${olderOn}, 輪到我 ${on}, ${days} days before the due date`);
  }
});

test("MGT-216-AC5: the months the staff lease page names people under are the ones with a bill the job reminds about", async () => {
  const months = async () => (await db.query<{ m: string | null }>("SELECT m FROM app.rent_reminder_mail_months($1,$2) m WHERE m='2026-04'", [ORG_ID, bill.lease])).rows.length;
  const settle = "UPDATE invoices SET status='paid',paid_minor=total_minor WHERE lease_id=$1 AND period_start='2026-04-01' AND id<>$2";
  await db.query(settle, [bill.lease, bill.invoice]);
  const check = async (expected: number, name: string) => {
    mails = []; await resetRows(); await run();
    assert.deepEqual([mails.length, await months()], [expected, expected], `MGT216_RENT_BILL ${name}`);
  };
  await check(1, "rent");
  await db.query("UPDATE invoice_lines SET charge_type='utility' WHERE invoice_id=$1", [bill.invoice]);
  await check(0, "electricity alone");
  await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,2,'rent','Rent',100,100)", [ORG_ID, bill.invoice]);
  await check(1, "rent and electricity");
  await pay(bill.invoice);
  await check(0, "paid");
});

test("this setting opens Email only, and only the service can plan or claim", async () => {
  await run();
  assert.deepEqual((await db.query("SELECT line_planned,email_planned FROM app.b136_rent_admissions")).rows, [{ line_planned: false, email_planned: true }]);
  assert.deepEqual((await db.query("SELECT * FROM app.b136_pending_line($1,now(),100)", [ORG_ID])).rows, []);
  const rights = (await db.query<{ name: string; service: boolean; others: boolean }>(`SELECT p.proname AS name,has_function_privilege('service_role',p.oid,'EXECUTE') AS service,
    has_function_privilege('anon',p.oid,'EXECUTE') OR has_function_privilege('authenticated',p.oid,'EXECUTE') AS others
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='app' AND p.proname LIKE 'rent_reminder_mail%' ORDER BY 1`)).rows;
  assert.deepEqual(rights, [
    { name: "rent_reminder_mail_allows", service: false, others: false },
    // Spec-Change: MGT-229 — five new functions: the one rule for a bill, who may not have got a reminder and the line of a run (both for the
    // service), and since when the setting names a company.
    { name: "rent_reminder_mail_bill", service: false, others: false },
    // Spec-Change: MGT-216 — two new functions: the reminder days (private) and who is left out (read by the service for the staff lease page).
    { name: "rent_reminder_mail_claim", service: true, others: false }, { name: "rent_reminder_mail_days", service: false, others: false },
    { name: "rent_reminder_mail_fence", service: false, others: false }, { name: "rent_reminder_mail_left_out", service: true, others: false },
    { name: "rent_reminder_mail_missing", service: true, others: false },
    // Spec-Change: TEN-65-AC2 and MGT-216-AC5 — the tenant's and the staff lease page ask the service whether reminders are on and for which months.
    { name: "rent_reminder_mail_months", service: true, others: false }, { name: "rent_reminder_mail_named", service: false, others: false },
    { name: "rent_reminder_mail_on", service: true, others: false }, { name: "rent_reminder_mail_release", service: true, others: false },
    { name: "rent_reminder_mail_report_waiting", service: false, others: false },
    { name: "rent_reminder_mail_schedule", service: true, others: false }, { name: "rent_reminder_mail_since_hook", service: false, others: false },
    { name: "rent_reminder_mail_tenants", service: false, others: false }, { name: "rent_reminder_mail_through", service: true, others: false },
  ]);
});
