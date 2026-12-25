import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { ORG2_ID, ORG_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

// The owner's list looks the company's time zone up once, not for every entry. Which entries an owner reads stays the same:
// compared with the function as it was, in companies with real, unknown and empty zones, on both sides of midnight. Synthetic data only.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const LIST = "app.b028_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)", ONCE = "o.timezone=v_zone", EACH = "EXISTS(SELECT 1 FROM pg_timezone_names z WHERE z.name=o.timezone)";
type Company = { org: string; user: string; session: string; persona?: "tenant" | "staff" };
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client, now: string;
const q = async <T extends object>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];
const add = async (sql: string, values: unknown[]) => (await q<{ id: string }>(`${sql} RETURNING id::text`, values))[0].id;
const TABLES = ["organizations", "properties", "property_owners", "leases", "maintenance_tickets", "repair_vendor_jobs", "app.b001s3_esign_notices", "app.b028_center_events", "app.b028_center_recipients"];

test.before(async () => {
  clone = await cloneTestDatabase(); db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
  const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
  try { process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex"); await resetAndSeed(); } finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo; if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key;
  }
  for (const flag of ["notification_center_v2", "brand_v2", "brand_v3"])
    await q("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text,$3::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [flag, ORG_ID, ORG2_ID]);
  await q(`UPDATE organizations SET feature_flags=feature_flags||'{"notification_center_v2":true,"brand_v2":true,"brand_v3":true,"esign_bell":true}'::jsonb,plan_tier='beta' WHERE id=ANY($1::uuid[])`, [[ORG_ID, ORG2_ID]]);
  now = (await q<{ d: string }>("SELECT pg_get_functiondef($1::regprocedure) AS d", [LIST]))[0].d;
});
test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });

/** An owner with seven homes whose ownership begins or ends around today, and three entries for each: two repairs and a signing. */
let number = 890_000;
async function company(org: string): Promise<Company> {
  const user = randomUUID(); await q("INSERT INTO auth.users(id,email) VALUES($1,$2)", [user, `${user}@example.test`]);
  const session = await add("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours')", [randomUUID(), user, randomUUID()]);
  const owner = await add("INSERT INTO contacts(org_id,user_id,is_owner,display_name) VALUES($1,$2,true,'Synthetic owner')", [org, user]);
  for (const t of TABLES) await q(`ALTER TABLE ${t} DISABLE TRIGGER USER`);
  try {
    // Days counted from today in Kiritimati, the first place where a day begins. In Honolulu, 24 hours behind, it is always the day before.
    for (const [k, [from, to]] of ([[-400, null], [0, null], [1, null], [-1, null], [-400, 0], [-400, 1], [-400, -1]] as [number, number | null][]).entries()) {
      const property = await add("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Synthetic','TW','TWD',$2)", [org, ["Asia/Tokyo", "America/New_York"][k % 2]]); // The home's own zone decides nothing here.
      const unit = await add("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'A')", [org, property]);
      const lease = await add("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported','2026-01-01','TWD',0)", [org, property, unit]);
      await q("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from,effective_to) SELECT $1,$2,$3,d+$4::int,d+$5::int FROM (SELECT (now() AT TIME ZONE 'Pacific/Kiritimati')::date AS d) x", [org, property, owner, from, to]);
      const entry = async (columns: string, values: unknown[], at: string) => q("INSERT INTO app.b028_center_recipients(org_id,event_id,persona,principal_user_id,contact_id) VALUES($1,$2,'owner',$3,$4)",
        [org, await add(`INSERT INTO app.b028_center_events(org_id,occurred_at,${columns}) VALUES($1,$2,${values.map((_, i) => `$${i + 3}`).join(",")})`, [org, at, ...values]), user, owner]);
      for (const at of ["2026-12-22 23:59:59.999+08", "2026-12-23 00:00:00+08"]) { // The last moment of a day and the first of the next one.
        const ticket = await add("INSERT INTO maintenance_tickets(org_id,ticket_number,property_id,unit_id,lease_id,title,status) VALUES($1,$2,$3,$4,$5,'Synthetic','open')", [org, number++, property, unit, lease]);
        const job = await add("INSERT INTO repair_vendor_jobs(org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,created_at) VALUES($1,$2,'Synthetic','+886900111333','day',encode(sha256($3::bytea),'hex'),now()+interval '1 day',$4)", [org, ticket, Buffer.from(randomUUID()), at]);
        await entry("kind,ticket_id,job_id", ["vendor_job_assigned", ticket, job], at);
      }
      const notice = await add("INSERT INTO app.b001s3_esign_notices(org_id,lease_id,case_id,version_id,kind,subject_user_id,occurred_at) VALUES($1,$2,$3,$4,'esign_sign_requested',$5,'2026-12-23 00:00:00+08')", [org, lease, randomUUID(), randomUUID(), user]);
      await entry("kind,esign_notice_id", ["esign_sign_requested", notice], "2026-12-23 00:00:00+08");
    }
  } finally { for (const t of TABLES) await q(`ALTER TABLE ${t} ENABLE TRIGGER USER`); }
  return { org, user, session };
}
const zone = async (c: Company, name: string) => {
  await q("ALTER TABLE organizations DISABLE TRIGGER USER"); await q("UPDATE organizations SET timezone=$2 WHERE id=$1", [c.org, name]); await q("ALTER TABLE organizations ENABLE TRIGGER USER");
};
/** What the function gives these owners, one after the other in one transaction, or how it refuses. */
async function lists(name: string, of: Company[], open: string | null = null) {
  const got: unknown[] = [];
  await db.query("BEGIN");
  try {
    for (const c of of) {
      await db.query("SELECT set_config('request.jwt.claim.sub',$1,true)", [c.user]); await db.query("SAVEPOINT one");
      try { got.push(await q(`SELECT recipient_id::text,kind,occurred_at::text,read_at::text,continuation IS NOT NULL AS more FROM app.${name}($1,$1,'live',$2,$4,$5,$3,NULL)`, [c.org, c.session, open, c.persona ?? "owner", c.persona === "staff" ? "manager" : null])); }
      catch (error) { await db.query("ROLLBACK TO SAVEPOINT one"); got.push(`${(error as { code?: string }).code} ${(error as Error).message}`); }
    }
  } finally { await db.query("ROLLBACK"); }
  return got;
}

test("an owner's list looks the time zone up once, however many entries it has", () => {
  assert.equal(now.split("pg_timezone_names").length - 1, 1, "the list of all time zones is read in one place");
  assert.ok(now.indexOf("pg_timezone_names") < now.indexOf("FOR r IN SELECT"), "and before the first entry");
});

test("an owner reads the same entries as before: real, unknown and empty zones, both sides of midnight, two companies", async (t) => {
  assert.equal(now.split(ONCE).length - 1, 3);
  await q(now.replace("FUNCTION app.b028_center_session(", "FUNCTION app.b028_center_session_each(").split(ONCE).join(EACH)); // As it was: every entry asks for itself.
  const a = await company(ORG_ID), b = await company(ORG2_ID), seen: Record<string, unknown> = {};
  for (const name of ["Asia/Taipei", "Pacific/Kiritimati", "Pacific/Honolulu", "UTC", "America/New_York", "asia/taipei", "Mars/Phobos", "+08", ""]) {
    await zone(a, name); await zone(b, "Pacific/Kiritimati");
    const was = await lists("b028_center_session_each", [a, b, a]), is = await lists("b028_center_session", [a, b, a]);
    seen[name || "(empty)"] = is.map((l) => Array.isArray(l) ? l.length : l);
    // Zones the database doesn't know: the old one was free to ask for the day before it looked whether the zone exists. So it left company a's entries out,
    // or refused with 22023; both show no entry. The new one always leaves them out. Company b's zone is real and is compared as it is.
    const unknown = ["Mars/Phobos", "+08", ""].includes(name);
    if (unknown) assert.deepEqual([is[0], is[2]], [[], []], `zone "${name}": no entry`);
    assert.deepEqual(is, was.map((l, i) => unknown && i !== 1 && typeof l === "string" && l.startsWith("22023 ") ? [] : l), `zone "${name}"`);
  }
  t.diagnostic(JSON.stringify(seen));
  // Opening one entry asks the same question: each entry opens, or doesn't, as before.
  const entries = await q<{ id: string }>("SELECT id::text FROM app.b028_center_recipients WHERE principal_user_id=$1", [a.user]);
  assert.equal(entries.length, 21);
  for (const [name, most] of [["Pacific/Kiritimati", 12], ["Pacific/Honolulu", 12], ["Mars/Phobos", 0], ["", 0]] as const) {
    await zone(a, name); const open = async (f: string) => { const ids: string[] = []; for (const { id } of entries) if (((await lists(f, [a], id))[0] as unknown[]).length === 1) ids.push(id); return ids; };
    const is = await open("b028_center_session"); assert.deepEqual(is, await open("b028_center_session_each"), `opened in zone "${name}"`); assert.equal(is.length, most);
  }
  // Kiritimati: from yesterday, from today, for years, and until tomorrow. Honolulu is a day behind: not yet "from today", and still "until today".
  assert.deepEqual([seen["Pacific/Kiritimati"], seen["Pacific/Honolulu"]], [[12, 12, 12], [12, 12, 12]]);
  const names = async () => (await lists("b028_center_session", [a]))[0];
  await zone(a, "Pacific/Kiritimati"); const ahead = await names(); await zone(a, "Pacific/Honolulu");
  assert.notDeepEqual(await names(), ahead, "the company's own day decides which homes count");
});

test("a tenant's and a staff member's list never asks for the time zone, and stays the same in any zone", async () => {
  const [at] = await q<Record<"property" | "unit" | "lease" | "contact" | "user", string>>(`SELECT l.property_id::text AS property,l.unit_id::text AS unit,l.id::text AS lease,c.id::text AS contact,c.user_id::text AS user
    FROM leases l JOIN lease_parties lp ON lp.lease_id=l.id AND lp.role='primary' JOIN contacts c ON c.id=lp.contact_id WHERE l.org_id=$1 AND l.status='active' AND c.user_id IS NOT NULL ORDER BY l.id LIMIT 1`, [ORG_ID]);
  const [{ member }] = await q<{ member: string }>("SELECT id::text AS member FROM org_members WHERE org_id=$1 AND user_id=$2 AND status='active'", [ORG_ID, USERS.manager]);
  const reader = async (user: string, persona: "tenant" | "staff"): Promise<Company> => ({ org: ORG_ID, user, persona, session: await add("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours')", [randomUUID(), user, randomUUID()]) });
  const both = [await reader(at.user, "tenant"), await reader(USERS.manager, "staff")];
  for (const t of TABLES) await q(`ALTER TABLE ${t} DISABLE TRIGGER USER`);
  try {
    for (const time of ["2026-12-22 23:59:59.999+08", "2026-12-23 00:00:00+08"]) {
      const ticket = await add("INSERT INTO maintenance_tickets(org_id,ticket_number,property_id,unit_id,lease_id,title,status,reported_by_user,reported_by_contact_id) VALUES($1,$2,$3,$4,$5,'Synthetic','open',$6,$7)", [ORG_ID, number++, at.property, at.unit, at.lease, at.user, at.contact]);
      const job = await add("INSERT INTO repair_vendor_jobs(org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,created_at) VALUES($1,$2,'Synthetic','+886900111333','day',encode(sha256($3::bytea),'hex'),now()+interval '1 day',$4)", [ORG_ID, ticket, Buffer.from(randomUUID()), time]);
      const event = await add("INSERT INTO app.b028_center_events(org_id,kind,ticket_id,job_id,occurred_at) VALUES($1,'vendor_job_assigned',$2,$3,$4)", [ORG_ID, ticket, job, time]);
      await q("INSERT INTO app.b028_center_recipients(org_id,event_id,persona,principal_user_id,member_id,contact_id) VALUES($1,$2,'tenant',$3,NULL,$4),($1,$2,'staff',$5,$6,NULL)", [ORG_ID, event, at.user, at.contact, USERS.manager, member]);
    }
  } finally { for (const t of TABLES) await q(`ALTER TABLE ${t} ENABLE TRIGGER USER`); }
  // The same function, where reading the list of time zones fails.
  await q("CREATE FUNCTION app.no_zones() RETURNS TABLE(name text) LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'the zones were asked for'; END $$");
  await q(now.replace("FUNCTION app.b028_center_session(", "FUNCTION app.b028_center_session_unasked(").replace("pg_timezone_names zn", "app.no_zones() zn"));
  let first: unknown[] | undefined;
  for (const name of ["Asia/Taipei", "Mars/Phobos", ""]) {
    await zone(both[0], name); const is = await lists("b028_center_session", both); first ??= is;
    for (const list of is) assert.ok(Array.isArray(list) && list.length >= 2, `zone "${name}": both have entries`);
    assert.deepEqual(is, first, `zone "${name}" changes nothing for them`);
    assert.deepEqual(await lists("b028_center_session_each", both), is); assert.deepEqual(await lists("b028_center_session_unasked", both), is);
  }
  const owner = await reader((await q<{ user: string }>("SELECT user_id::text AS user FROM contacts WHERE org_id=$1 AND is_owner AND user_id IS NOT NULL AND archived_at IS NULL LIMIT 1", [ORG_ID]))[0].user, "tenant"); delete owner.persona;
  assert.match(String((await lists("b028_center_session_unasked", [owner]))[0]), /the zones were asked for/, "an owner's list does ask");
});
