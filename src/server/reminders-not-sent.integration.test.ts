// MGT-229: who may not have received a payment reminder, on a cloned database. The job runs as it is, with a sender that sends
// nothing. The page's clock is given to the reader; the job's day is today in Taipei.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { governCustomRole } from "./b017-custom-role-governance";
import { buildStoredConsent } from "./consent";
import { svc } from "./db";
import { ORG2_ID, ORG_ID, USERS } from "./ids";
import type { DeliveryAdapter, DeliveryResult } from "./notification-delivery";
import { rentReminderHomes, type Home } from "./rent-reminder-homes-fixture";
import { runRentReminderMail } from "./rent-reminder-mail";
import { legacyReminderStore, runDueReminders } from "./reminders";
import { listRemindersNotSent, readRemindersNotSentOn, remindersNotSentTurn } from "./reminders-not-sent";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { readTodayPage } from "./today-page-load";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const saved = { ...process.env };
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
const q = (sql: string, values: unknown[] = []) => db.query(sql, values);
const { setting, remindersOn, plain, homes, calls } = rentReminderHomes(q, () => clone.url);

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
  await oneDay();
  process.env = { ...saved, DATABASE_URL: clone.url, HYPERDRIVE_ENABLED: "false", DEMO_MODE: "true", ID_DOC_ENCRYPTION_KEY: randomBytes(32).toString("hex") } as NodeJS.ProcessEnv;
  await resetAndSeed();
  process.env.CONDOLA_ENV = "staging"; // The seed runs only without it. The links in the mails need it.
  await q("DELETE FROM app.rent_reminder_mail_runs");
  await remindersOn();
  for (const key of ["today_home", "today_dash"]) await setting(key, { enabled: true, allowed_org_ids: [ORG_ID] });
  await q("UPDATE organizations SET feature_flags=feature_flags||'{\"today_home\":true,\"today_dash\":true}' WHERE id=$1", [ORG_ID]);
  await onSince("20 days");
});

/** The reminders have been on for that long. */
const onSince = (ago: string) => plain(["app.b120_admission_epochs", "app.b028_delivery_on_transitions"], async () => {
  await q("UPDATE app.rent_reminder_mail_since SET since=now()-$1::interval", [ago]);
  await q("UPDATE app.b120_admission_epochs SET became_on_at=became_on_at-$1::interval", [ago]);
  await q("UPDATE app.b028_delivery_on_transitions SET became_on_at=became_on_at-$1::interval", [ago]);
});
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei" }).format(new Date());
/** That time in Taipei, `days` after today. */
const at = (time: string, days = 0) => new Date(Date.parse(`${today()}T${time}:00+08:00`) + days * 86_400_000);
const day = (days: number) => new Date(Date.parse(`${today()}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
let TEN: Date;
/** The job, the page and the database read the real clock, so no test begins on one day in Taipei and ends on the next. */
const oneDay = async () => {
  const left = at("00:00", 1).getTime() - Date.now();
  if (left < 60_000) await new Promise(done => setTimeout(done, left + 100));
  TEN = at("10:00");
};
const row = (now = TEN) => svc(null, client => readRemindersNotSentOn(client, ORG_ID, now));
const none = { state: "ready", people: 0, brokenOn: null }, people = (n: number) => ({ ...none, people: n }), broken = (on: string) => ({ ...none, brokenOn: on });
const admin = { kind: "staff", role: "admin", orgId: ORG_ID, liveOrgId: ORG_ID, userId: USERS.admin, name: "Staff", email: "", environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null } as unknown as Session;
/** Somebody signed in. */
const session = async (user: string, role: string | null, extra: Partial<Session> = {}) => {
  const sessionId = randomUUID();
  await q("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [sessionId, user, randomBytes(32).toString("hex")]);
  return { ...admin, userId: user, sessionId, role, ...extra } as Session;
};
const member = async (role: string) => {
  const user = randomUUID();
  await q("INSERT INTO auth.users(id,email,email_confirmed_at,role,aud) VALUES($1,$2,now(),'authenticated','authenticated')", [user, `${user}@example.invalid`]);
  await q("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,$3::org_role,'active')", [ORG_ID, user, role]);
  return user;
};
const missing = async (now = TEN) => (await q("SELECT invoice_id::text invoice,contact_id::text contact FROM app.rent_reminder_mail_missing($1,$2)", [ORG_ID, now.toISOString()])).rows
  .map(found => `${found.invoice} ${found.contact}`).sort();
const lines = async () => (await q("SELECT run_on::text AS day,sent,failed,left_over FROM app.rent_reminder_mail_runs WHERE org_id=$1 ORDER BY run_on", [ORG_ID])).rows;
/** The job was through on the five days after today. */
const laterRuns = () => q("INSERT INTO app.rent_reminder_mail_runs(org_id,run_on,sent,failed,left_over) SELECT $1,$2::date+n,0,0,0 FROM generate_series(1,5) n", [ORG_ID, today()]);
const pay = (home: Home) => q("UPDATE invoices SET status='paid',paid_minor=total_minor WHERE id=$1", [home.invoice]);
const optOut = (contact: string) => q("INSERT INTO app.b120_handoff_preferences(org_id,persona,contact_id,handoff_action) VALUES($1,'tenant',$2,false)", [ORG_ID, contact]);
const report = (home: Home, contact: string) => q(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,payer_account_last5,status,source,submitted_by)
  SELECT org_id,property_id,id,$2,'TWD',100,now()::date,'bank_transfer','12345','submitted','tenant_portal',(SELECT user_id FROM contacts WHERE id=$2) FROM leases WHERE id=$1`, [home.lease, contact]);
/** The job with a sender that answers for each address. `stopAfter`: its time is over after that many. */
async function job({ answer = () => ({ result: "accepted" }), stopAfter = Infinity, limit, clock }: { answer?: (to: string, nth: number) => DeliveryResult; stopAfter?: number; limit?: number; clock?: () => Date } = {}) {
  const given: string[] = [];
  const adapter: DeliveryAdapter = { channel: "email", async deliver(request) { given.push(request.message!.to); return answer(given.at(-1)!, given.length); } };
  await runRentReminderMail(clock, { adapter, ready: async () => ({ ok: true }) as never, elapsed: () => given.length >= stopAfter ? 200_000 : 0, ...(limit ? { limit } : {}) });
  return given;
}
/** The older mails to staff, which the same job sends after the tenants' reminders. */
async function staffMails() {
  const send = async () => ({ ok: true as const, messageId: randomUUID() });
  await runDueReminders(undefined, { ready: async () => ({ ok: true }) as never, origin: () => "https://example.invalid", store: legacyReminderStore(undefined, send as never) });
  return (await q("SELECT target_id::text id FROM email_log WHERE kind='rent_overdue_admin' AND threshold=1")).rows.map(found => found.id as string);
}
const REFUSED: DeliveryResult = { result: "failed", failureCode: "mail_refused" };

test("a run that doesn't start: nothing at 09:30, the day at 10:00, and its bills in the list, until the third day is over", async () => {
  const made = await homes(4, 3);
  const five = made.flatMap(home => home.contacts.map(contact => `${home.invoice} ${contact}`)).sort();
  assert.equal(five.length, 5);
  assert.deepEqual(await row(at("09:59")), none);
  assert.deepEqual(await row(at("10:00")), broken(today()));
  assert.deepEqual(await missing(), five);
  const list = await listRemindersNotSent(admin, TEN);
  assert.equal(list.length, 5);
  assert.deepEqual([list[0].dueDate, list[0].month, list[0].daysLate, list[0].balance, list[0].currency], [day(3), "2026-04", 0, "1850000", "TWD"]);
  assert.deepEqual(new Set(list.map(one => one.leaseId)), new Set(made.map(home => home.lease)));
  // Read again on the days after it: the same until the end of the third day.
  await laterRuns();
  assert.deepEqual(await row(at("23:59", 3)), broken(today()));
  assert.deepEqual(await row(at("00:00", 4)), none);
});

test("a run that breaks off after three of five: the day, and the two others in the list", async () => {
  await homes(4, 3);
  const given = await job({ stopAfter: 3 });
  assert.equal(given.length, 3);
  assert.deepEqual(await lines(), []);
  assert.deepEqual(await row(), broken(today()));
  assert.equal((await listRemindersNotSent(admin, TEN)).length, 2);
});

test("two of five refused in a complete run: 2; one pays: 1; a payment report waits: 0; nothing on the fourth day", async () => {
  const made = await homes(5, 3); // Six people; the third home has two.
  await optOut(made[2].contacts[1]);
  assert.equal((await job({ answer: to => [made[0], made[1]].some(home => to.startsWith(home.contacts[0])) ? REFUSED : { result: "accepted" } })).length, 5);
  assert.deepEqual(await lines(), [{ day: today(), sent: 3, failed: 2, left_over: 0 }]);
  assert.deepEqual(await row(), people(2));
  const [first, second] = [made[0], made[1]];
  assert.deepEqual(await missing(), [first, second].map(home => `${home.invoice} ${home.contacts[0]}`).sort());
  await pay(first);
  assert.deepEqual(await row(), people(1));
  await laterRuns();
  assert.deepEqual([await row(at("23:59", 3)), await row(at("12:00", 4))], [people(1), none]);
  await report(second, second.contacts[0]);
  assert.deepEqual(await row(), none);
});

test("people are counted, not mails; a mail whose result isn't known, or that nobody took, counts too", async () => {
  const [one, two, three] = await homes(3, 3);
  // A second bill of the first tenant, and the third home's roommates.
  await q("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,period_end,status,source) SELECT org_id,property_id,lease_id,$2,currency,due_date,period_start,period_end,'open',source FROM invoices WHERE id=$1", [one.invoice, randomUUID()]);
  await q("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) SELECT i.org_id,i.id,1,'rent','Rent',1000,1000 FROM invoices i WHERE i.lease_id=$1 AND i.id<>$2 AND NOT EXISTS(SELECT 1 FROM invoice_lines l WHERE l.invoice_id=i.id)", [one.lease, one.invoice]);
  assert.equal((await job({ answer: (_to, nth) => nth % 2 ? REFUSED : { result: "unknown", failureCode: "mail_unknown" } })).length, 5);
  assert.deepEqual(await row(), people(4));
  assert.equal((await listRemindersNotSent(admin, TEN)).length, 5);
  assert.deepEqual([two.contacts.length, three.contacts.length], [1, 2]);
  // Left waiting: the run was through, the mail never taken.
  await q("UPDATE app.b028_delivery_attempts SET status='queued',b120_provider_started_at=NULL,claim_token=NULL,claimed_at=NULL,claim_expires_at=NULL WHERE source_kind='b136_rent' AND status IN ('failed','unknown')").catch(() => {});
  assert.deepEqual(await row(), people(4));
});

test("beyond the limit of one run: the people left over count, and only those", async () => {
  for (const count of [2, 2, 1]) await homes(count, 3); // One tenant each: those of one bill stay together.
  assert.equal((await job({ limit: 2 })).length, 2);
  assert.equal((await lines())[0].left_over, 3);
  const left = (await missing()).map(line => line.split(" ")[0]);
  assert.equal(new Set(left).size, 3);
  assert.deepEqual(await row(), people(3));
});

test("never counted: no Email, not joined, turned off, and a tenant whose LINE message arrived", async () => {
  const made = await homes(5, 3);
  const [noEmail, notJoined, two, off, arrived] = made;
  await q("UPDATE contacts SET email=NULL WHERE id=$1", [noEmail.contacts[0]]);
  await q("UPDATE auth.users SET last_sign_in_at=NULL,email_confirmed_at=NULL WHERE id=(SELECT user_id FROM contacts WHERE id=$1)", [notJoined.contacts[0]]);
  await q("UPDATE contacts SET user_id=NULL WHERE id=$1", [notJoined.contacts[0]]);
  await optOut(off.contacts[0]);
  const others = [...two.contacts, ...arrived.contacts];
  assert.equal((await missing()).length, others.length, "before a run");
  assert.equal((await job({ answer: () => REFUSED })).length, others.length);
  assert.deepEqual(await row(), people(others.length));
  await plain(["app.b037_rent_push_claims"], () => q(`INSERT INTO app.b037_rent_push_claims(org_id,event_id,kind,version,recipient_contact_id,reminder_offset,lease_id,notification_id,state)
    SELECT $1,e.id,e.kind,1,$2,-3,e.lease_id,(SELECT n.id FROM notifications n WHERE n.org_id=$1 LIMIT 1),'sent' FROM app.b010_source_events e WHERE e.invoice_id=$3`, [ORG_ID, arrived.contacts[0], arrived.invoice]));
  assert.deepEqual(await row(), people(others.length - 1));
});

test("nothing due: a complete run says nothing, a missing one names no day; before the switch no day is asked for", async () => {
  await job();
  assert.deepEqual(await lines(), [{ day: today(), sent: 0, failed: 0, left_over: 0 }]);
  assert.deepEqual(await row(), none);
  await q("DELETE FROM app.rent_reminder_mail_runs");
  assert.deepEqual(await row(), none);
  await homes(1, 3);
  assert.deepEqual(await row(), broken(today()));
  // Switched off and on again after that day's start.
  await setting("rent_reminder_mail", { enabled: false, allowed_org_ids: [ORG_ID] });
  assert.deepEqual(await row(), none);
  await setting("rent_reminder_mail", { enabled: true, allowed_org_ids: [ORG_ID] });
  await q("UPDATE app.rent_reminder_mail_since SET since=$1", [at("09:01").toISOString()]);
  assert.deepEqual(await row(), none);
});

test("one day broke off and another was through: only the day is named, the latest one; the list has both", async () => {
  const [now, before] = [await homes(1, 3), await homes(1, 2)];
  assert.equal((await job({ answer: () => REFUSED })).length, 1);
  assert.deepEqual(await row(), { ...people(1), brokenOn: day(-1) });
  assert.deepEqual((await listRemindersNotSent(admin, TEN)).map(one => one.leaseId), [before[0].lease, now[0].lease], "the earliest due date first");
  const late = await homes(1, 0); // Its reminder was due three days ago.
  assert.deepEqual((await row() as { brokenOn: string }).brokenOn, day(-1));
  assert.equal((await missing()).length, 3);
  const overdue = await homes(1, -1);
  await q("DELETE FROM app.rent_reminder_mail_runs");
  assert.deepEqual(await row(), broken(today()));
  assert.deepEqual((await listRemindersNotSent(admin, TEN)).map(one => [one.leaseId, one.daysLate])[0], [overdue[0].lease, 1]);
  assert.equal(late.length, 1);
});

/** What planning makes of one bill, on a connection that takes it back: the rows and the answer. */
async function planned(fn: string, invoice: string) {
  await q("BEGIN");
  try {
    const answer = (await q(`SELECT app.${fn}($1,$2,now()) n`, [ORG_ID, invoice])).rows[0].n as number | null;
    const rows = (await q(`SELECT a.contact_id::text contact,a.kind,a.email_planned,a.suppression_reason,t.status,t.suppression_reason why FROM app.b136_rent_admissions a
      LEFT JOIN app.b028_delivery_attempts t ON t.source_kind='b136_rent' AND t.source_id=a.id WHERE a.invoice_id=$1 ORDER BY 1`, [invoice])).rows;
    return { answer, rows };
  } finally { await q("ROLLBACK"); }
}
test("over many situations: planning as before the shared rule, and the list of a run that didn't start is exactly what planning would send", { timeout: 300_000 }, async () => {
  // Planning as it was: its three lines in place of the rule.
  await q(`DO $$ DECLARE d text:=pg_get_functiondef('app.rent_reminder_mail_schedule(uuid,uuid,timestamptz)'::regprocedure); n text; BEGIN
    n:=replace(d,$n$ v_kind:=app.rent_reminder_mail_bill(p_org,p_invoice,v_today);
 IF v_kind IS NULL THEN RETURN NULL; END IF;
$n$,$o$ SELECT k.kind INTO v_kind FROM app.rent_reminder_mail_days(p_org) k WHERE k.days=v_today-v_due;
 IF v_kind IS NULL THEN RETURN NULL; END IF;
 IF app.rent_reminder_mail_report_waiting(p_org,v_lease) THEN RETURN NULL; END IF;
$o$); IF n=d THEN RAISE EXCEPTION 'planning reads differently'; END IF;
    EXECUTE replace(n,'app.rent_reminder_mail_schedule(','app.schedule_before('); END $$`);
  let seed = 20261224;
  const pick = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
  const SITUATIONS = ["nothing", "opted out", "paid", "void", "lease ended", "moved out before", "moves out today", "archived", "no Email", "blank Email", "not joined", "report waiting", "no rent line", "older mail", "not a tenant", "another day"];
  const seen = new Map<string, number>();
  let sent = 0, nothing = 0, blanks = 0;
  for (let round = 0; round < 10; round++) {
    const made = [...await homes(5, 3), ...await homes(5, -1)];
    if (round % 2) await q("ANALYZE");
    for (const home of made) {
      // A third of the bills stay as they are, the others get one or two situations.
      for (let times = pick(3); times > 0; times--) {
        const what = SITUATIONS[pick(SITUATIONS.length)], contact = home.contacts[pick(home.contacts.length)];
        let happened = true;
        if (what === "opted out") await optOut(contact).catch(() => { happened = false; });
        if (what === "paid") await plain(["invoices"], () => q("UPDATE invoices SET status='paid',paid_minor=total_minor WHERE id=$1 AND status<>'void'", [home.invoice]));
        if (what === "void") await plain(["invoices"], () => q("UPDATE invoices SET status='void',voided_at=now(),void_reason='Synthetic' WHERE id=$1 AND status<>'paid'", [home.invoice]));
        if (what === "lease ended") await plain(["leases"], () => q("UPDATE leases SET terminated_on=start_date+1 WHERE id=$1", [home.lease]));
        if (what === "moved out before") await plain(["leases"], () => q("UPDATE leases SET moved_out_on=$2::date-1 WHERE id=$1", [home.lease, today()]));
        if (what === "moves out today") await plain(["leases"], () => q("UPDATE leases SET moved_out_on=$2::date WHERE id=$1", [home.lease, today()]));
        if (what === "archived") await q("UPDATE contacts SET archived_at=now() WHERE id=$1", [contact]);
        if (what === "no Email") await q("UPDATE contacts SET email=NULL WHERE id=$1", [contact]);
        if (what === "blank Email") await plain(["contacts"], () => q("UPDATE contacts SET email=repeat(' ',$2) WHERE id=$1", [contact, ++blanks]));
        if (what === "not joined") await plain(["contacts"], () => q("UPDATE contacts SET user_id=NULL WHERE id=$1", [contact]));
        if (what === "report waiting") await report(home, home.contacts[0]).catch(() => { happened = false; });
        if (what === "no rent line") await plain(["invoice_lines"], () => q("UPDATE invoice_lines SET charge_type='utility' WHERE invoice_id=$1", [home.invoice]));
        if (what === "older mail") await q("INSERT INTO email_log(org_id,kind,target_id,threshold) SELECT $1,'rent_overdue_tenant',id,$3::date-due_date FROM invoices WHERE id=$2 AND due_date<$3::date ON CONFLICT DO NOTHING", [ORG_ID, home.invoice, today()]);
        if (what === "not a tenant") await plain(["contacts"], () => q("UPDATE contacts SET is_tenant=false,is_owner=true WHERE id=$1", [contact]));
        if (what === "another day") await plain(["invoices"], () => q("UPDATE invoices SET due_date=due_date-30 WHERE id=$1", [home.invoice]));
        if (happened) seen.set(what, (seen.get(what) ?? 0) + 1);
      }
    }
    const listed = await missing(), would: string[] = [];
    for (const home of made) {
      const plan = await planned("rent_reminder_mail_schedule", home.invoice);
      assert.deepEqual(plan, await planned("schedule_before", home.invoice), `round ${round}`);
      const mails = plan.rows.filter(one => one.email_planned && !one.suppression_reason && one.status === "queued");
      would.push(...mails.map(one => `${home.invoice} ${one.contact}`));
      if (mails.length) sent++; else nothing++;
    }
    assert.deepEqual(listed, would.sort(), `round ${round}`);
    // And once they are planned and not sent, the same people are still in it.
    for (const home of made) await q("SELECT app.rent_reminder_mail_schedule($1,$2,now())", [ORG_ID, home.invoice]);
    assert.deepEqual(await missing(), listed, `round ${round}, planned`);
    await plain(["invoices"], () => q("UPDATE invoices SET due_date=due_date-400 WHERE id=ANY($1::uuid[])", [made.map(home => home.invoice)]));
  }
  assert.deepEqual(SITUATIONS.filter(what => !seen.has(what)), []);
  assert.ok(sent > 20 && nothing > 20, `${sent} with a mail, ${nothing} without`);
  await q("DROP FUNCTION app.schedule_before(uuid,uuid,timestamptz)");
});

test("with old statistics, opening the page asks the rule once a bill and the rest once a tenant", async () => {
  await homes(1, 3);
  await q("ANALYZE");
  await homes(15, 3);
  const asked = await calls(client => readRemindersNotSentOn(client, ORG_ID, TEN));
  assert.equal(asked("rent_reminder_mail_bill"), 16);
  assert.equal(asked("mgt172_contact_joined"), 21);
  assert.equal(asked("b120_category_allowed"), 21);
  const listed = await calls(async () => assert.equal((await listRemindersNotSent(admin, TEN)).length, 21));
  assert.equal(listed("rent_reminder_mail_bill"), 16);
  // Off: one setting is read, and the function isn't asked.
  await setting("rent_reminder_mail", { enabled: true, allowed_org_ids: [] });
  assert.deepEqual(await remindersNotSentTurn(admin), { state: "off" });
  assert.equal((await calls(() => readTodayPage(admin)))("rent_reminder_mail_missing"), 0);
});

test("the run's line is written once a day and kept for 35 days, for nobody else to read", async () => {
  await q("INSERT INTO app.rent_reminder_mail_runs(org_id,run_on,sent,failed,left_over) VALUES($1,$2::date-36,1,0,0),($1,$2::date-30,1,0,0)", [ORG_ID, today()]);
  await homes(2, 3);
  await job();
  await job();
  assert.deepEqual((await lines()).map(line => line.day), [day(-30), today()]);
  assert.deepEqual(await row(), none);
  for (const role of ["anon", "authenticated", "service_role"]) {
    assert.equal((await q("SELECT bool_or(has_table_privilege($1,t,'SELECT,INSERT,UPDATE,DELETE')) ok FROM unnest(ARRAY['app.rent_reminder_mail_runs','app.rent_reminder_mail_since']) t", [role])).rows[0].ok, false);
    assert.equal((await q("SELECT has_function_privilege($1,'app.rent_reminder_mail_missing(uuid,timestamptz)','EXECUTE') ok", [role])).rows[0].ok, role === "service_role");
  }
});

test("a run that starts late: the day until then, afterwards the number or nothing", async () => {
  const made = await homes(3, 3); // Four people; the third home has two.
  assert.deepEqual(await row(at("10:00")), broken(today()));
  assert.deepEqual(await row(at("13:29")), broken(today()));
  assert.equal((await job({ clock: () => at("13:30"), answer: to => to.startsWith(made[0].contacts[0]) ? REFUSED : { result: "accepted" } })).length, 4);
  assert.deepEqual(await row(at("13:35")), people(1));
  assert.deepEqual(await missing(at("13:35")), [`${made[0].invoice} ${made[0].contacts[0]}`]);
});
test("a run that starts late and sends every mail leaves nothing to say", async () => {
  await homes(3, 3);
  assert.deepEqual(await row(at("13:29")), broken(today()));
  assert.equal((await job({ clock: () => at("13:30") })).length, 4);
  assert.deepEqual(await row(at("13:35")), none);
});

test("planning fails for a bill, staff get their mail about it, and a second start passes over it: its tenant stays in the row", { timeout: 120_000 }, async () => {
  const [overdue] = await homes(1, -1), [due] = await homes(1, 3);
  const other = new Client({ connectionString: clone.url });
  await other.connect();
  try {
    await other.query("BEGIN");
    await other.query("SELECT 1 FROM invoices WHERE id=ANY($1::uuid[]) FOR UPDATE", [[overdue.invoice, due.invoice]]);
    assert.equal((await job()).length, 0);
  } finally { await other.query("ROLLBACK"); await other.end(); }
  assert.deepEqual([await lines(), await row()], [[], broken(today())]);
  assert.deepEqual(await staffMails(), [overdue.invoice]);
  assert.deepEqual((await job()).map(to => to.split("@")[0]), due.contacts);
  assert.equal((await lines()).length, 1);
  assert.deepEqual(await row(), people(1));
  assert.deepEqual((await listRemindersNotSent(admin, TEN)).map(one => one.leaseId), [overdue.lease]);
  await pay(overdue);
  assert.deepEqual(await row(), none);
});
test("on a day without trouble staff get that mail too, and nobody stands in the row for it", async () => {
  const [sent, paid, noAddress, saidNo, notJoined] = await homes(5, -1); // The third home has two tenants.
  for (const contact of noAddress.contacts) await q("UPDATE contacts SET email=NULL WHERE id=$1", [contact]);
  await optOut(saidNo.contacts[0]);
  const user = (await q("SELECT user_id::text id FROM contacts WHERE id=$1", [notJoined.contacts[0]])).rows[0].id;
  await plain(["contacts"], () => q("UPDATE contacts SET user_id=NULL WHERE id=$1", [notJoined.contacts[0]]));
  assert.equal((await job()).length, 2);
  assert.deepEqual((await staffMails()).sort(), [sent, paid, noAddress, saidNo, notJoined].map(home => home.invoice).sort());
  assert.deepEqual(await row(), none);
  // What changes afterwards doesn't bring them in either.
  await pay(paid);
  for (const contact of noAddress.contacts) await q("UPDATE contacts SET email=$2 WHERE id=$1", [contact, `${contact}@example.invalid`]);
  await q("DELETE FROM app.b120_handoff_preferences WHERE contact_id=$1", [saidNo.contacts[0]]);
  await plain(["contacts"], () => q("UPDATE contacts SET user_id=$2 WHERE id=$1", [notJoined.contacts[0], user]));
  assert.deepEqual(await row(), none);
});

test("a report waits while the job runs and is refused later that day: only the late bill's tenant is in the row", async () => {
  const [late] = await homes(1, -1), [due] = await homes(1, 3);
  for (const home of [late, due]) await report(home, home.contacts[0]);
  assert.equal((await job()).length, 0);
  assert.deepEqual(await staffMails(), [late.invoice]);
  assert.deepEqual(await row(), none);
  await plain(["payments"], () => q("UPDATE payments SET status='rejected',rejected_reason='Synthetic' WHERE lease_id=ANY($1::uuid[]) AND source='tenant_portal'", [[late.lease, due.lease]]));
  assert.deepEqual(await missing(), [`${late.invoice} ${late.contacts[0]}`]);
});
test("a run past midnight: its line is for the day it began with; if planning passes midnight there is none", async () => {
  await homes(2, 3);
  let next = false;
  const clock = () => next ? at("00:01", 1) : at("23:59");
  assert.equal((await job({ clock, answer: () => { next = true; return { result: "accepted" }; } })).length, 2);
  assert.deepEqual((await lines()).map(line => line.day), [today()]);
  assert.deepEqual(await row(at("23:59")), none);
  await q("DELETE FROM app.rent_reminder_mail_runs");
  let asked = 0;
  await job({ clock: () => asked++ ? at("00:01", 1) : at("23:59") });
  assert.deepEqual(await lines(), []);
});

test("a company without reminders: 今天 names nothing of them, so the page's other lists don't depend on them", async () => {
  await setting("rent_reminder_mail", { enabled: false, allowed_org_ids: [] });
  const as = { ...await session(USERS.admin, "admin"), consent: buildStoredConsent("reconsent") } as Session;
  await q("ALTER FUNCTION app.rent_reminder_mail_missing(uuid,timestamptz) RENAME TO missing_gone");
  try {
    const { leaseSteps, turns } = await readTodayPage(as);
    assert.equal(leaseSteps.state, "ready"); assert.equal("reminders" in turns, false);
  } finally { await q("ALTER FUNCTION app.missing_gone(uuid,timestamptz) RENAME TO rent_reminder_mail_missing"); }
});

test("two companies: each one's staff see the number, the day and the list of their own, never the other's", async () => {
  await remindersOn([ORG_ID, ORG2_ID]);
  for (const key of ["today_home", "today_dash"]) await setting(key, { enabled: true, allowed_org_ids: [ORG_ID, ORG2_ID] });
  await q("UPDATE organizations SET feature_flags=feature_flags||'{\"today_home\":true,\"today_dash\":true}' WHERE id=$1", [ORG2_ID]);
  await onSince("20 days");
  // Their reminders were due yesterday, and both runs left bills over. The page reads its own clock.
  const ours = await homes(2, 2), theirs = await homes(3, 2, ORG2_ID);
  await q("INSERT INTO app.rent_reminder_mail_runs(org_id,run_on,sent,failed,left_over) SELECT o,$2::date-1,0,0,9 FROM unnest($1::uuid[]) o", [[ORG_ID, ORG2_ID], today()]);
  const sides = [
    { as: await session(USERS.admin, "admin"), own: ours, count: 2 },
    { as: await session(USERS.coastAdmin, "admin", { orgId: ORG2_ID, liveOrgId: ORG2_ID }), own: theirs, count: 4 },
  ];
  const leases = (made: Home[]) => made.map(home => home.lease).sort();
  for (const { as, own, count } of sides) {
    assert.deepEqual((await readTodayPage(as)).turns.reminders, people(count), as.orgId);
    assert.deepEqual(await remindersNotSentTurn(as), people(count), as.orgId);
    assert.deepEqual([...new Set((await listRemindersNotSent(as)).map(one => one.leaseId))].sort(), leases(own), as.orgId);
  }
  // One company's run broke off: only its own staff read the day.
  for (const [index, side] of sides.entries()) {
    await q("DELETE FROM app.rent_reminder_mail_runs WHERE org_id=$1", [side.as.orgId]);
    assert.deepEqual((await readTodayPage(side.as)).turns.reminders, broken(day(-1)), side.as.orgId);
    if (!index) assert.deepEqual((await readTodayPage(sides[1].as)).turns.reminders, people(sides[1].count), "the other company");
  }
  // And one company alone has nothing to say when only the other has reminders.
  await setting("rent_reminder_mail", { enabled: true, allowed_org_ids: [ORG2_ID] });
  assert.equal("reminders" in (await readTodayPage(sides[0].as)).turns, false);
  assert.deepEqual(await listRemindersNotSent(sides[0].as), []);
  assert.deepEqual([...new Set((await listRemindersNotSent(sides[1].as)).map(one => one.leaseId))].sort(), leases(theirs));
});

test("MGT-229-AC5: stmt.view and props.view decide; nobody else's page asks for it", async () => {
  await homes(2, 3);
  // The page reads its own clock, so the reminder was due yesterday: past every start and hour.
  await plain(["invoices"], () => q("UPDATE invoices SET due_date=due_date-1 WHERE due_date=$1", [day(3)]));
  const on = { state: "ready", people: 0, brokenOn: day(-1) };
  for (const role of ["admin", "manager", "accountant"]) {
    const as = await session(await member(role), role);
    assert.deepEqual((await readTodayPage(as)).turns.reminders, on, role);
    assert.deepEqual(await remindersNotSentTurn(as), on, role);
  }
  const refused = async (as: Session, who: string) => {
    const asked = await calls(async () => {
      const page = await readTodayPage(as).catch(() => null);
      assert.equal(page && "reminders" in page.turns, page ? false : null, who);
      await assert.rejects(remindersNotSentTurn(as), who);
      await assert.rejects(listRemindersNotSent(as), who);
    });
    assert.equal(asked("rent_reminder_mail_missing"), 0, who);
  };
  await refused(await session(await member("maintenance"), "maintenance"), "maintenance");
  for (const [kind, user] of [["owner", USERS.owner], ["tenant", USERS.tenant2], ["vendor", USERS.tenant2]] as const) await refused(await session(user, null, { kind } as Partial<Session>), kind);
  // Roles of the company's own: both rights, or one of them.
  process.env.CUSTOM_ROLES_ORG_ALLOWLIST = JSON.stringify([ORG_ID]);
  await setting("custom_roles", { enabled: true, allowed_org_ids: [ORG_ID] });
  await q("UPDATE organizations SET feature_flags=feature_flags||'{\"custom_roles\":true}'::jsonb WHERE id=$1", [ORG_ID]);
  const lead = await session(await member("admin"), "admin"), user = await member("manager");
  const memberId = (await q("SELECT id::text FROM org_members WHERE org_id=$1 AND user_id=$2", [ORG_ID, user])).rows[0].id;
  for (const [grants, sees] of [[["stmt.view", "props.view"], true], [["stmt.view"], false], [["props.view", "tenants.contact"], false]] as const) {
    const roleId = (await governCustomRole(lead, { operation: "create", grants: ["dash.view", ...grants], requestId: randomUUID() })).roleId!;
    await governCustomRole(lead, { operation: "assign", roleId, memberId, requestId: randomUUID() });
    const as = await session(user, "manager");
    if (sees) assert.deepEqual((await readTodayPage(as)).turns.reminders, on, grants.join());
    else await refused(as, grants.join());
  }
});
