import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { USERS } from "./ids";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

// TEN-52, MGT-176: a tenant of the lease sees the payment account while the lease is active, whatever its first and last
// day, and after it has ended while a bill of that lease is open. Each read, shown or refused, is one entry in the log.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>;
let db: Client;
test.before(async () => { clone = await cloneTestDatabase(); db = new Client({ connectionString: clone.url }); await db.connect(); });
test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });

const ACCOUNT = "1234509876";

async function fixture(m176: boolean, details: boolean, run: (f: {
  read: (user?: string, target?: string) => Promise<{ ok: boolean; reason: string; data: { enabled: boolean; last5: string | null; account: { account_number: string } | null } | null }>;
  lease: string; other: string; account: string; invoice: (status: string, balance: number, lease?: string) => Promise<string>;
  set: (sql: string, args?: unknown[]) => Promise<void>; join: (role: string) => Promise<string>;
}) => Promise<void>) {
  const q = (sql: string, args: unknown[] = []) => db.query(sql, args);
  await q("BEGIN");
  try {
    const org = randomUUID(), property = randomUUID(), account = randomUUID();
    await q("INSERT INTO organizations(id,name,country_code,default_currency,environment,timezone,feature_flags) VALUES($1,'Synthetic payee dates','TW','TWD','live','Asia/Taipei',$2::jsonb)",
      [org, JSON.stringify({ payee_details: details, mgt176_payee_s1: m176 })]);
    for (const [key, on] of [["payee_details", details], ["mgt176_payee_s1", m176]] as const) {
      await q("INSERT INTO platform_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",
        [key, JSON.stringify({ enabled: on, allowed_org_ids: on ? [org] : [], ...(key === "mgt176_payee_s1" ? { expires_at: "2099-01-01T00:00:00Z" } : {}) })]);
    }
    assert.equal((await q("SELECT app.m176_enabled($1) AS on", [org])).rows[0].on, m176);
    await q("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'Synthetic','TW','TWD','Asia/Taipei')", [property, org]);
    await q("INSERT INTO bank_accounts(id,org_id,nickname,holder_name,bank_name,bank_code,branch_code,country_code,currency,show_to_tenants,is_default_payee) VALUES($1,$2,'Synthetic','Synthetic holder','Example','123','456','TW','TWD',true,true)", [account, org]);
    await q("INSERT INTO payee_account_numbers(bank_account_id,org_id,account_number) VALUES($1,$2,$3)", [account, org, ACCOUNT]);
    const sessions = new Map<string, string>(), leases: string[] = [];
    for (const user of [USERS.tenant, USERS.tenant2]) {
      const unit = randomUUID(), lease = randomUUID(), contact = randomUUID(), session = randomUUID();
      await q("INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,$4)", [unit, org, property, unit.slice(0, 8)]);
      await q("INSERT INTO contacts(id,org_id,user_id,is_tenant,display_name) VALUES($1,$2,$3,true,'Synthetic tenant')", [contact, org, user]);
      await q("INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$4,$4,'active',current_date-30,current_date+335,'TWD',100000)", [lease, org, property, unit]);
      await q("INSERT INTO lease_parties(org_id,lease_id,contact_id) VALUES($1,$2,$3)", [org, lease, contact]);
      await q("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [session, user, randomUUID()]);
      sessions.set(user, session); leases.push(lease);
    }
    const [lease, other] = leases;
    await run({
      lease, other, account,
      join: async role => {
        const user = randomUUID(), contact = randomUUID(), session = randomUUID();
        await q("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [user, `${user}@example.test`]);
        await q("INSERT INTO contacts(id,org_id,user_id,is_tenant,display_name) VALUES($1,$2,$3,true,'Synthetic person')", [contact, org, user]);
        await q("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4)", [org, lease, contact, role]);
        await q("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [session, user, randomUUID()]);
        sessions.set(user, session);
        return user;
      },
      set: async (sql, args = []) => { assert.equal((await q(sql, args)).rowCount, 1, sql); },
      invoice: async (status, balance, target = lease) => {
        const id = randomUUID();
        await q("INSERT INTO invoices(id,org_id,property_id,lease_id,invoice_number,currency,issue_date,due_date,period_start,status,void_reason) VALUES($1,$2,$3,$4,$5,'TWD',current_date,current_date+7,current_date,$6::invoice_status,CASE WHEN $6='void' THEN 'Synthetic' END)", [id, org, property, target, id, ["void", "draft"].includes(status) ? status : "open"]);
        await q("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',100000,100000)", [org, id]);
        if (["void", "draft"].includes(status)) assert.equal((await q("SELECT balance_minor::int AS n FROM invoices WHERE id=$1", [id])).rows[0].n, balance);
        else assert.equal((await q("UPDATE invoices SET status=$2::invoice_status,paid_minor=total_minor-$3 WHERE id=$1 RETURNING balance_minor::int AS n", [id, status, balance])).rows[0].n, balance);
        return id;
      },
      read: async (user = USERS.tenant, target = lease) => {
        const attempt = randomUUID();
        const value = (await q("SELECT app.payee_gateway($1,$2,$3,'live',$4,'tenant',$5,'{}') AS value", [sessions.get(user), user, org, attempt, target])).rows[0].value;
        const log = (await q("SELECT operation,actor_id::text AS actor,org_id::text AS org,actor_role,target_id::text AS target,bank_account_id::text AS account,account_last5 AS last5,outcome,reason FROM app.payee_access_log WHERE attempt_id=$1", [attempt])).rows;
        assert.equal(log.length, 1, "one entry for one read");
        const shown = value.ok && (value.data.account || value.data.last5);
        assert.equal(log[0].operation, "tenant"); assert.equal(log[0].actor, user); assert.equal(log[0].org, org); assert.equal(log[0].target, target);
        assert.deepEqual([log[0].outcome, log[0].reason], value.ok ? ["allowed", "ok"] : ["denied", value.reason]);
        assert.equal(log[0].last5, shown ? ACCOUNT.slice(-5) : null);
        if (details) assert.equal(log[0].account, shown ? account : null);
        assert.doesNotMatch(JSON.stringify(log), new RegExp(ACCOUNT));
        return value;
      },
    });
  } finally { await db.query("ROLLBACK"); }
}

for (const m176 of [false, true]) for (const details of [true, false]) {
  test(`TEN-52 / MGT-176 the account follows the lease, not its dates (mgt176_payee_s1 ${m176 ? "on" : "off"}, payee_details ${details ? "on" : "off"})`, async () => fixture(m176, details, async f => {
    const shown = async (label: string, user?: string, target?: string) => {
      const value = await f.read(user, target);
      assert.equal(value.ok, true, label);
      if (details) assert.equal(value.data?.account?.account_number, ACCOUNT, label);
      else assert.deepEqual(value.data, { enabled: false, last5: ACCOUNT.slice(-5), account: null }, label);
    };
    const nothing = async (label: string, user?: string, target?: string) => {
      const value = await f.read(user, target);
      assert.deepEqual([value.ok, value.reason, value.data], [false, "forbidden", null], label);
    };
    const status = (value: string) => f.set("UPDATE leases SET status=$2::lease_status WHERE id=$1", [f.lease, value]);

    await shown("during the lease");
    await f.set("UPDATE leases SET start_date=current_date+20 WHERE id=$1", [f.lease]);
    await shown("before the first day");
    await f.set("UPDATE leases SET start_date=current_date-400,end_date=current_date-10 WHERE id=$1", [f.lease]);
    await shown("active after the last day");

    // Bills of another lease, and bills that ask for nothing, don't count.
    await status("ended");
    await f.invoice("open", 100000, f.other);
    await f.invoice("paid", 0);
    await f.invoice("void", 100000);
    await f.invoice("draft", 100000);
    await nothing("ended without an open bill");
    const bill = await f.invoice("open", 100000);
    await shown("ended with an open bill");
    await status("terminated");
    await shown("terminated with an open bill");
    await status("ended");
    await f.set("UPDATE invoices SET status='partially_paid',paid_minor=40000 WHERE id=$1", [bill]);
    await shown("ended with a partly paid bill");
    await f.set("UPDATE invoices SET status='paid',paid_minor=total_minor WHERE id=$1", [bill]);
    await nothing("ended and the last open bill is paid");

    // An open bill never opens a lease that isn't formed or was cancelled.
    await f.invoice("open", 100000);
    for (const value of ["draft", "pending_signature", "cancelled"]) { await status(value); await nothing(value); }
    await status("active");
    await shown("active again");

    // Only the people on the lease.
    await nothing("somebody else's lease", USERS.tenant2);
    await nothing("the other way round", USERS.tenant, f.other);
    await f.set("UPDATE contacts SET user_id=NULL WHERE id=(SELECT contact_id FROM lease_parties WHERE lease_id=$1)", [f.lease]);
    await nothing("a contact without a joined account");
  }));
}

// CoS, 2026-12-22: the main tenant and the co-tenants follow the lease; an occupant or a guarantor sees the account only while the
// lease is active and today, in the property's calendar, is between its first and its last day.
for (const m176 of [false, true]) for (const details of [true, false]) {
  test(`TEN-52 / MGT-176 who on the lease sees the account on which day (mgt176_payee_s1 ${m176 ? "on" : "off"}, payee_details ${details ? "on" : "off"})`, async () => fixture(m176, details, async f => {
    const people = { primary: USERS.tenant, co_tenant: await f.join("co_tenant"), occupant: await f.join("occupant"), guarantor: await f.join("guarantor") };
    const check = async (day: string, signs: boolean, others: boolean) => {
      for (const [role, user] of Object.entries(people)) {
        const value = await f.read(user), sees = role === "primary" || role === "co_tenant" ? signs : others;
        if (!sees) { assert.deepEqual([value.ok, value.reason, value.data], [false, "forbidden", null], `${role} ${day}`); continue; }
        assert.equal(value.ok, true, `${role} ${day}`);
        if (details) assert.equal(value.data?.account?.account_number, ACCOUNT, `${role} ${day}`);
        else assert.deepEqual(value.data, { enabled: false, last5: ACCOUNT.slice(-5), account: null }, `${role} ${day}`);
      }
    };
    /** The lease's first and last day, counted from today in the property's calendar. */
    const days = (first: number, last: number | null) => f.set(`UPDATE leases l SET start_date=(now() AT TIME ZONE p.timezone)::date+$2::int,
      end_date=(now() AT TIME ZONE p.timezone)::date+$3::int FROM properties p WHERE p.id=l.property_id AND l.id=$1`, [f.lease, first, last]);
    const status = (value: string) => f.set("UPDATE leases SET status=$2::lease_status WHERE id=$1", [f.lease, value]);

    await f.invoice("open", 100000);
    await days(1, 365); await check("one day before the start", true, false);
    await days(0, 365); await check("on the first day", true, true);
    await days(0, null); await check("without a last day", true, true);
    await days(-365, 0); await check("on the last day", true, true);
    await days(-365, -1); await check("one day after the last day, still active", true, false);
    await status("ended"); await check("after the end, with an open bill", true, false);
    await days(-365, 5); await check("ended early, with an open bill", true, false);
    await status("pending_signature"); await check("waiting for signatures", false, false);
    await status("cancelled"); await check("cancelled", false, false);

    // The property's calendar decides the day, not the database's: these two are always at least a day apart.
    await status("active");
    const zone = (name: string) => f.set("UPDATE properties SET timezone=$2 WHERE id=(SELECT property_id FROM leases WHERE id=$1)", [f.lease, name]);
    await zone("Pacific/Kiritimati"); await days(0, 0); await check("the one day, at the property", true, true);
    await zone("Etc/GMT+12"); await check("not that day yet at the property", true, false);
  }));
}

test("TEN-52 / MGT-176 the rules themselves have no grants", async () => {
  for (const role of ["anon", "authenticated", "service_role"]) {
    assert.equal((await db.query("SELECT has_function_privilege($1,'app.payee_account_readable(uuid,uuid,public.lease_status,uuid)','EXECUTE') AS ok", [role])).rows[0].ok, false, role);
    assert.equal((await db.query("SELECT has_function_privilege($1,'app.payee_lease_readable(uuid,uuid,public.lease_status)','EXECUTE') AS ok", [role])).rows[0].ok, false, role);
  }
});
