// Each waiting reminder mail is checked once: how often the check runs doesn't depend on the statistics of the tables,
// and which mails go out, in which order, is what the check says for each of them.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { ORG_ID, USERS } from "./ids";
import type { DeliveryAdapter, DeliveryResult } from "./notification-delivery";
import { runRentReminderMail } from "./rent-reminder-mail";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const saved = { ...process.env };
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
const q = (sql: string, values: unknown[] = []) => db.query(sql, values);
const setting = (key: string, value: unknown) =>
  q("INSERT INTO platform_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, JSON.stringify(value)]);

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  // The statistics stay as the test collects them, and every call of a function is counted.
  for (const { t } of (await q("SELECT c.oid::regclass::text t FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind='r' AND n.nspname IN ('app','public')")).rows) {
    await q(`ALTER TABLE ${t} SET (autovacuum_enabled=false)`);
  }
  await q(`ALTER DATABASE "${new URL(clone.url).pathname.slice(1)}" SET track_functions='all'`);
});
test.after(async () => {
  process.env = saved as NodeJS.ProcessEnv;
  await db.end();
  await clone.cleanup();
});
test.beforeEach(async () => {
  process.env = { ...saved, DATABASE_URL: clone.url, HYPERDRIVE_ENABLED: "false", DEMO_MODE: "true", ID_DOC_ENCRYPTION_KEY: randomBytes(32).toString("hex") } as NodeJS.ProcessEnv;
  await resetAndSeed();
  process.env.CONDOLA_ENV = "staging"; // The seed runs only without it. The links in the mails need it.
  await q("UPDATE invoices SET due_date=due_date-400 WHERE due_date > now()::date-60"); // No seeded bill is near a reminder day.
  const listed = { enabled: true, allowed_org_ids: [ORG_ID] };
  for (const key of ["notification_delivery_v2", "handoff_notifications_v3", "rent_reminder_mail", "notification_center_v2"]) await setting(key, listed);
  await setting("rent_reminders_v2", { enabled: false, allowed_org_ids: [] });
  await q(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true,"notification_delivery_v2":true,"handoff_notifications_v3":true,"notification_center_v2":true,"rent_reminders_v2":false}' WHERE id=$1`, [ORG_ID]);
  for (const [type, offset] of [["rent_due", -3], ["rent_overdue", 1]]) {
    await q(`INSERT INTO reminder_rules(org_id,event_type,offsets_days,channels,is_enabled) VALUES($1,$2,ARRAY[$3::smallint],'{email}',true)
      ON CONFLICT(org_id,event_type) DO UPDATE SET offsets_days=excluded.offsets_days,channels=excluded.channels,is_enabled=true`, [ORG_ID, type, offset]);
  }
});

/** Rows only, without what the app adds to them (documents, notices, money postings). */
async function plain(tables: string[], work: () => Promise<unknown>) {
  for (const table of tables) await q(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
  try { await work(); } finally { for (const table of tables) await q(`ALTER TABLE ${table} ENABLE TRIGGER USER`); }
}
type Home = { lease: string; invoice: string; contacts: string[] };
const columns = async (table: string) => (await q(`SELECT string_agg('n.'||quote_ident(column_name),',' ORDER BY ordinal_position) n, string_agg(quote_ident(column_name),',' ORDER BY ordinal_position) c
  FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 AND is_generated='NEVER'`, [table])).rows[0] as { n: string; c: string };
/** `count` homes, each with its own lease, joined tenants (one, or two on every third) and a bill due in `days`. */
async function homes(count: number, days: number): Promise<Home[]> {
  const from = (await q(`SELECT l.id::text lease,l.unit_id::text unit,lp.contact_id::text contact FROM leases l JOIN lease_parties lp ON lp.org_id=l.org_id AND lp.lease_id=l.id AND lp.role='primary'
    JOIN contacts c ON c.id=lp.contact_id WHERE l.org_id=$1 AND c.user_id=$2 AND l.status='active'`, [ORG_ID, USERS.tenant2])).rows[0] as { lease: string; unit: string; contact: string };
  const copy = async (table: string, id: string, change: Record<string, unknown>) => {
    const { n, c } = await columns(table);
    await q(`INSERT INTO ${table}(${c}) SELECT ${n} FROM ${table} s,LATERAL jsonb_populate_record(s,$2::jsonb) n WHERE s.id=$1`, [id, JSON.stringify(change)]);
  };
  const made: Home[] = [];
  for (let i = 0; i < count; i++) {
    const unit = randomUUID(), lease = randomUUID(), contacts: string[] = [];
    await plain(["units", "leases", "contacts", "lease_parties"], async () => {
      await copy("units", from.unit, { id: unit, label: `Synthetic ${unit}`, rental_mode: "whole_unit" });
      await copy("leases", from.lease, { id: lease, unit_id: unit, target_unit_id: unit, target_room_id: null, idempotency_key: null });
      for (const role of i % 3 === 2 ? ["primary", "co_tenant"] : ["primary"]) {
        const contact = randomUUID(), user = randomUUID();
        await q("INSERT INTO auth.users(id,email,last_sign_in_at) VALUES($1,$2,now())", [user, `${user}@example.invalid`]);
        await copy("contacts", from.contact, { id: contact, user_id: user, email: `${contact}@example.invalid`, line_user_id: null, locale: "zh-TW" });
        await q("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4)", [ORG_ID, lease, contact, role]);
        contacts.push(contact);
      }
    });
    const invoice = (await q(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,period_end,status,source)
      SELECT l.org_id,l.property_id,l.id,$2,'TWD',(now() AT TIME ZONE o.timezone)::date+$3::int,'2026-04-01','2026-04-30','open','one_off'
      FROM leases l JOIN organizations o ON o.id=l.org_id WHERE l.id=$1 RETURNING id::text`, [lease, randomUUID(), days])).rows[0].id as string;
    await q("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Rent',1850000,1850000)", [ORG_ID, invoice]);
    made.push({ lease, invoice, contacts });
  }
  return made;
}
/** The same plans and bills, as if they had been made the day before. */
const dayLater = (made: Home[]) => plain(["app.b010_source_events", "invoices"], async () => {
  await q("UPDATE app.b010_source_events SET local_date=local_date-1");
  await q("UPDATE invoices SET due_date=due_date-1 WHERE id=ANY($1::uuid[])", [made.map(home => home.invoice)]);
});
const schedule = async (home: Home) => (await q("SELECT app.rent_reminder_mail_schedule($1,$2,now()) AS n", [ORG_ID, home.invoice])).rows[0].n as number | null;
const claim = async (client: Client = db) => (await client.query<{ attempt_id: string; token: string }>("SELECT * FROM app.rent_reminder_mail_claim($1,120)", [ORG_ID])).rows[0];
/** Until every other connection to this database is gone: it has finished its work and handed in its counts. */
async function alone() {
  for (let tries = 0; tries < 1200; tries++) {
    if (!(await q("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND backend_type='client backend' AND pid<>pg_backend_pid()")).rowCount) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail("a connection stays open");
}
/** The calls that `work` makes on connections of its own, by name of the function. */
async function calls(work: (client: Client) => Promise<unknown>) {
  const read = async () => new Map((await q("SELECT funcname,sum(calls)::int n FROM pg_stat_user_functions WHERE schemaname='app' GROUP BY 1")).rows.map(row => [row.funcname as string, row.n as number]));
  await alone();
  const before = await read(), client = new Client({ connectionString: clone.url });
  await client.connect();
  try { await work(client); } finally { await client.end(); }
  await alone();
  const after = await read();
  return (name: string) => (after.get(name) ?? 0) - (before.get(name) ?? 0);
}
const waitingIds = async () => (await q("SELECT id::text FROM app.b028_delivery_attempts WHERE source_kind='b136_rent' ORDER BY created_at,id")).rows.map(row => row.id as string);
/** A sender that sends nothing. It keeps what it was given. */
function fake(answer: (given: string[]) => Promise<DeliveryResult> = async () => ({ result: "accepted" })) {
  const given: string[] = [];
  const adapter: DeliveryAdapter = { channel: "email", async deliver(request) { given.push(request.message!.to); return answer(given); } };
  return { given, run: () => runRentReminderMail(undefined, { adapter, ready: async () => ({ ok: true }) as never }) };
}

test("with old statistics, planning checks each tenant of the bill and taking a mail checks that mail", async () => {
  await homes(1, 3).then(([home]) => schedule(home));
  await q("ANALYZE"); // Collected while one mail was waiting.
  const made = await homes(15, 3);
  const planning = await calls(async client => {
    for (const home of made) await client.query("SELECT app.rent_reminder_mail_schedule($1,$2,now())", [ORG_ID, home.invoice]);
  });
  assert.equal((await waitingIds()).length, 21);
  assert.equal(planning("b136_tenant_current"), 20, "15 bills with 20 tenants");
  const taking = await calls(claim);
  assert.equal(taking("b136_email_claim_current"), 1);
  assert.equal(taking("b136_admission_current"), 1);
  assert.equal(taking("b136_tenant_current"), 1);
  // The whole run: one check when a mail is taken and one right before it is sent.
  const { given, run } = fake();
  const running = await calls(run);
  assert.equal(given.length, 20);
  assert.equal(running("b136_admission_current"), 40);
});

test("mails that may not go out are checked once each; what was left over from the day before isn't checked", async () => {
  const old = await homes(6, 3);
  for (const home of old) await schedule(home);
  await dayLater(old);
  await q("ANALYZE");
  const today = await homes(4, 3);
  for (const home of today) await schedule(home);
  await q("UPDATE invoices SET status='paid',paid_minor=total_minor WHERE id=ANY($1::uuid[])", [today.slice(0, 2).map(home => home.invoice)]);
  const taking = await calls(async client => {
    const taken = await claim(client);
    assert.equal(taken.attempt_id, (await waitingIds())[8 + 2]);
  });
  assert.equal(taking("b136_admission_current"), 3, "two paid bills, then the one that goes out");
  assert.equal((await expected()).length, 2, "the last two of today");
  await q("UPDATE organizations SET timezone='Not/A_Zone' WHERE id=$1", [ORG_ID]);
  assert.equal(await claim(), undefined, "a company without a valid time zone sends nothing");
});

test("a run that didn't send in time: the next day brings neither its mail nor a late one", async () => {
  const [due, late] = [...await homes(1, 3), ...await homes(1, -1)];
  for (const home of [due, late]) assert.equal(await schedule(home), 1);
  await dayLater([due, late]);
  const { given, run } = fake();
  // Now 2 days before the due date, and the second day overdue.
  assert.deepEqual(await run(), { planned: 0, processed: 0, accepted: 0, failed: 0, skipped: null });
  assert.deepEqual(given, []);
});

/** The rule, asked for one row after the other: the order of the waiting mails, and of these the ones that may go out. */
async function expected() {
  const rows = (await q(`SELECT id::text FROM app.b028_delivery_attempts a WHERE org_id=$1 AND source_kind='b136_rent' AND channel='email' AND status='queued' AND suppression_reason IS NULL
    AND b120_provider_started_at IS NULL AND attempt<5 AND created_at>clock_timestamp()-interval '2 days' ORDER BY created_at,id`, [ORG_ID])).rows;
  const ids: string[] = [];
  for (const { id } of rows) if ((await q("SELECT app.b136_email_claim_current($1,$2,clock_timestamp()) ok", [ORG_ID, id])).rows[0].ok) ids.push(id);
  return ids;
}
test("the same mails in the same order, over many situations", { timeout: 300_000 }, async () => {
  let seed = 20261223;
  const pick = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
  const seen = new Set<string>();
  for (let round = 0; round < 12; round++) {
    const made = [...await homes(4, 3), ...await homes(4, -1)];
    if (round % 2) await q("ANALYZE");
    for (const home of made) await schedule(home);
    await q("SELECT setseed(0.5)");
    for (const home of made) {
      const what = ["opted out", "paid", "lease ended", "archived", "no Email", "taken before", "older", "same time", "report waiting", "nothing"][pick(10)];
      seen.add(what);
      const contact = home.contacts[pick(home.contacts.length)];
      const mails = "source_id IN (SELECT id FROM app.b136_rent_admissions WHERE invoice_id=$1)";
      if (what === "opted out") await q("INSERT INTO app.b120_handoff_preferences(org_id,persona,contact_id,handoff_action) VALUES($1,'tenant',$2,false)", [ORG_ID, contact]);
      if (what === "paid") await q("UPDATE invoices SET status='paid',paid_minor=total_minor WHERE id=$1", [home.invoice]);
      if (what === "lease ended") await plain(["leases"], () => q("UPDATE leases SET terminated_on=start_date+1 WHERE id=$1", [home.lease]));
      if (what === "archived") await q("UPDATE contacts SET archived_at=now() WHERE id=$1", [contact]);
      if (what === "no Email") await q("UPDATE contacts SET email=NULL WHERE id=$1", [contact]);
      if (what === "taken before") await q(`UPDATE app.b028_delivery_attempts SET attempt=5 WHERE ${mails}`, [home.invoice]);
      if (what === "older") await q(`UPDATE app.b028_delivery_attempts SET created_at=created_at-(random()*interval '60 hours') WHERE ${mails}`, [home.invoice]);
      if (what === "same time") await q(`UPDATE app.b028_delivery_attempts SET created_at=date_trunc('hour',created_at) WHERE ${mails}`, [home.invoice]);
      if (what === "report waiting") await q(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,payer_account_last5,status,source,submitted_by)
        SELECT org_id,property_id,id,$2,'TWD',100,now()::date,'bank_transfer','12345','submitted','tenant_portal',(SELECT user_id FROM contacts WHERE id=$2) FROM leases WHERE id=$1`, [home.lease, contact]);
    }
    const want = await expected(), got: string[] = [];
    for (let taken = await claim(); taken; taken = await claim()) got.push(taken.attempt_id);
    assert.deepEqual(got, want, `round ${round}`);
    assert.ok(want.length > 0);
    // What was taken here is over. What was refused stays in front of the next round.
    await q("UPDATE app.b028_delivery_attempts SET b120_provider_started_at=now() WHERE status='claimed'");
  }
  assert.equal(seen.size, 10);
});

test("two runs at once take different mails, in turn", async () => {
  for (const home of await homes(6, 3)) await schedule(home);
  const want = await expected();
  const [a, b] = [new Client({ connectionString: clone.url }), new Client({ connectionString: clone.url })];
  await a.connect(); await b.connect();
  try {
    await a.query("BEGIN"); await b.query("BEGIN");
    const first = await claim(a), second = await claim(b), third = await claim(a), fourth = await claim(b);
    assert.deepEqual([first, second, third, fourth].map(row => row.attempt_id), want.slice(0, 4));
    await a.query("ROLLBACK"); await b.query("COMMIT");
    assert.deepEqual([(await claim()).attempt_id, (await claim()).attempt_id, (await claim()).attempt_id], [want[0], want[2], want[4]]);
  } finally { await a.end(); await b.end(); }
});

test("a step that takes too long never sends a mail twice: it is still waiting, or it counts as sent", { timeout: 120_000 }, async () => {
  const [home] = await homes(1, 3);
  // The step waits for a lock that this test holds until the job has given up.
  const slow = async (status: string) => {
    await q("SELECT pg_advisory_lock(229)");
    await q(`CREATE FUNCTION public.slow_step() RETURNS trigger LANGUAGE plpgsql SET lock_timeout=0 AS $$ BEGIN PERFORM pg_advisory_xact_lock(229); RETURN NEW; END $$;
      CREATE TRIGGER slow_step BEFORE UPDATE ON app.b028_delivery_attempts FOR EACH ROW WHEN (NEW.status='${status}' AND OLD.status<>'${status}') EXECUTE FUNCTION public.slow_step()`);
  };
  /** The database finishes the step on its own. */
  const finished = async () => { await q("SELECT pg_advisory_unlock(229)"); await alone(); };
  const fast = () => q("DROP FUNCTION public.slow_step() CASCADE");
  const state = async () => (await q("SELECT status,b120_provider_started_at IS NOT NULL AS started FROM app.b028_delivery_attempts WHERE source_kind='b136_rent'")).rows;
  const { given, run } = fake();
  // Taking the mail takes longer than the step may: nothing was handed over.
  await slow("claimed");
  assert.equal((await run()).processed, 0);
  await finished();
  assert.deepEqual([given, await state()], [[], [{ status: "claimed", started: false }]]);
  await fast();
  await q("UPDATE app.b028_delivery_attempts SET claim_expires_at=now()-interval '1 second'");
  // The mail goes out, and writing that down takes too long.
  await slow("accepted");
  await run();
  assert.equal(given.length, 1);
  await finished();
  assert.deepEqual(await state(), [{ status: "accepted", started: true }]);
  await fast();
  await run();
  assert.equal(given.length, 1);
  assert.equal(home.contacts.length, 1);
});
