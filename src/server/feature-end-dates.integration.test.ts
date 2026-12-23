/** MGT-172, MGT-176, OWN-38, OPR: four features end when their switch or their setting says so, not on a fixed date. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { query, tx } from "./db";
import { ORG_ID, USERS } from "./ids";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const OLD_END = "2027-02-01T08:00:00Z", AFTER = "2027-03-15T00:00:00Z", LATER = "2027-06-30T00:00:00Z";
const RESEND = "app.b005_resend_claim(uuid,uuid,uuid,integer)";
const ROOM = "room_invite_v1";
// The three switches whose setting has its own expires_at.
const dated = [
  { key: "mgt176_payee_s1", name: "m176_enabled" },
  { key: "owner_proxy_confirm", name: "b062_enabled" },
  { key: "owner_payment_reminders", name: "owner_payment_reminders_enabled" },
].map(row => ({ ...row, signature: `app.${row.name}(uuid)` }));
const signatures = [RESEND, ...dated.map(row => row.signature)];

let clone: Awaited<ReturnType<typeof cloneTestDatabase>>;
let db: Client;
test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
});
test.after(async () => { await db?.end(); await clone?.cleanup(); });

async function setting(key: string, value: unknown) {
  if (value === undefined) await db.query("DELETE FROM public.platform_settings WHERE key=$1", [key]);
  else await db.query("INSERT INTO public.platform_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, JSON.stringify(value)]);
}
async function companyFlag(key: string, value: unknown) {
  if (value === undefined) await db.query("UPDATE public.organizations SET feature_flags=feature_flags-$2::text WHERE id=$1", [ORG_ID, key]);
  else await db.query("UPDATE public.organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::jsonb) WHERE id=$1", [ORG_ID, key, JSON.stringify(value)]);
}
const on = (extra: object = {}) => ({ enabled: true, allowed_org_ids: [ORG_ID], ...extra });
const enabled = async (name: string) => (await db.query(`SELECT app.${name}($1) AS ok`, [ORG_ID])).rows[0].ok;

/** Run the installed function's own text at a chosen moment, in this file's private copy of the database. */
async function at<T>(signature: string, moment: string, run: () => Promise<T>): Promise<T> {
  const live = (await db.query("SELECT pg_get_functiondef($1::regprocedure) AS def", [signature])).rows[0].def as string;
  assert.ok(live.includes("clock_timestamp()"), signature);
  await db.query(live.replaceAll("clock_timestamp()", `'${moment}'::timestamptz`));
  try { return await run(); } finally { await db.query(live); }
}

/** Resend a room invitation that is itself valid until 2028, so only the switch and the date can refuse it. */
async function resend() {
  const property = randomUUID(), unit = randomUUID(), room = randomUUID(), contact = randomUUID(), source = randomUUID();
  await query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'Synthetic end date','TW','TWD','Asia/Taipei')", [property, ORG_ID]);
  await query("INSERT INTO units(id,org_id,property_id,label,rental_mode) VALUES($1,$2,$3,'U','by_room')", [unit, ORG_ID, property]);
  await query("INSERT INTO rooms(id,org_id,unit_id,label,room_type) VALUES($1,$2,$3,'R','suite')", [room, ORG_ID, unit]);
  await query("INSERT INTO contacts(id,org_id,display_name,is_tenant) VALUES($1,$2,'Synthetic tenant',true)", [contact, ORG_ID]);
  await query(`INSERT INTO invitations(id,org_id,kind,contact_id,target_room_id,email,code_hash,expires_at)
    VALUES($1,$2,'tenant',$3,$4,'synthetic@example.invalid',$5,'2028-01-01T00:00:00Z')`, [source, ORG_ID, contact, room, randomUUID()]);
  const { rows } = await tx(USERS.admin, c => c.query("SELECT status,claimed FROM app.b005_resend_claim($1,$2,$3,30000)", [ORG_ID, source, randomUUID()]),
    { orgId: ORG_ID, environment: "live" });
  const kept = (await query("SELECT count(*)::int AS n FROM app.b005_resend_requests WHERE source_id=$1", [source])).rows[0].n;
  assert.equal(kept, rows[0].claimed ? 1 : 0, "a refusal keeps nothing");
  return rows[0];
}
const SENT = { status: "processing", claimed: true }, REFUSED = { status: "unavailable", claimed: false };

test("the payee, owner payment and reminder features follow their own expires_at after 2027-02-01", async () => {
  for (const { key, name, signature } of dated) {
    await companyFlag(key, true);
    await setting(key, on({ expires_at: LATER }));
    assert.equal(await enabled(name), true, `${key}: today`);
    assert.equal(await at(signature, OLD_END, () => enabled(name)), true, `${key}: on at 2027-02-01`);
    assert.equal(await at(signature, AFTER, () => enabled(name)), true, `${key}: on after 2027-02-01`);
    assert.equal(await at(signature, LATER, () => enabled(name)), false, `${key}: off at its own end`);
    await setting(key, on({ expires_at: "2027-02-01T07:59:59Z" }));
    assert.equal(await at(signature, AFTER, () => enabled(name)), false, `${key}: an unmoved setting still ends it`);
  }
});

test("a missing, malformed or past expires_at, or a switch that is off, keeps each of the three off", async () => {
  for (const { key, name, signature } of dated) {
    const good = on({ expires_at: LATER });
    const settings: [string, unknown][] = [
      ["no expires_at", on()], ["null", on({ expires_at: null })], ["a number", on({ expires_at: 1830000000 })], ["empty", on({ expires_at: "" })],
      ["not a date", on({ expires_at: "later" })], ["no time zone", on({ expires_at: "2027-06-30T00:00:00" })], ["no such day", on({ expires_at: "2027-02-30T00:00:00Z" })],
      ["past", on({ expires_at: "2020-01-01T00:00:00Z" })],
      ["switch off", { ...good, enabled: false }], ["switch missing", { allowed_org_ids: [ORG_ID], expires_at: LATER }], ["company not listed", { ...good, allowed_org_ids: [] }],
      ["no setting", undefined],
    ];
    await companyFlag(key, true);
    for (const [label, value] of settings) {
      await setting(key, value);
      assert.equal(await enabled(name), false, `${key}: ${label}, today`);
      assert.equal(await at(signature, AFTER, () => enabled(name)), false, `${key}: ${label}, after 2027-02-01`);
    }
    await setting(key, good);
    for (const value of [false, undefined]) {
      await companyFlag(key, value);
      assert.equal(await enabled(name), false, `${key}: company switch ${value}`);
      assert.equal(await at(signature, AFTER, () => enabled(name)), false, `${key}: company switch ${value}, after 2027-02-01`);
    }
    await companyFlag(key, true);
    assert.equal(await enabled(name), true, `${key}: on again, so each refusal came from the change`);
  }
});

test("resending a room invitation follows its switch after 2027-02-01, and a missing switch is off", async () => {
  await setting("INVITE_RESEND_RESULTS", on());
  await companyFlag("INVITE_RESEND_RESULTS", true);
  await companyFlag(ROOM, true);
  await setting(ROOM, on());
  assert.deepEqual(await resend(), SENT, "today");
  assert.deepEqual(await at(RESEND, OLD_END, resend), SENT, "on at 2027-02-01");
  assert.deepEqual(await at(RESEND, AFTER, resend), SENT, "on after 2027-02-01");
  for (const [label, value] of [["no setting", undefined], ["switch missing", { allowed_org_ids: [ORG_ID] }],
    ["switch off", { ...on(), enabled: false }], ["company not listed", { ...on(), allowed_org_ids: [] }]] as const) {
    await setting(ROOM, value);
    assert.deepEqual(await resend(), REFUSED, `${label}, today`);
    assert.deepEqual(await at(RESEND, AFTER, resend), REFUSED, `${label}, after 2027-02-01`);
  }
  await setting(ROOM, on());
  for (const value of [false, undefined]) {
    await companyFlag(ROOM, value);
    assert.deepEqual(await resend(), REFUSED, `company switch ${value}`);
    assert.deepEqual(await at(RESEND, AFTER, resend), REFUSED, `company switch ${value}, after 2027-02-01`);
  }
  await companyFlag(ROOM, true);
  assert.deepEqual(await resend(), SENT, "on again, so each refusal came from the change");
});

test("the migration removes only the date: owner, grants, SECURITY DEFINER and settings stay, and it refuses another body", async () => {
  const read = (file: string) => readFileSync(new URL(`../../supabase/migrations/${file}`, import.meta.url), "utf8");
  const migration = read("20261231235460_feature_end_dates.sql").replace(/^(BEGIN|COMMIT);$/gm, "");
  const sources: [string, string][] = [
    ["20261220090000_mgt172_room_resend.sql", RESEND], ["20261227090000_mgt176_payee_s1.sql", dated[0].signature],
    ["20261230090000_b062_owner_payments.sql", dated[1].signature], ["20261231184000_owner_payment_reminders.sql", dated[2].signature],
  ];
  // Every column of pg_proc except the row's id and the body: owner, proacl, prosecdef, proconfig, arguments and the rest.
  // Defaults are compared as text: the stored form also holds their position in the source.
  const facts = async () => {
    const out: Record<string, { body: string; rest: Record<string, unknown> }> = {};
    for (const signature of signatures) {
      const row = (await db.query(`SELECT prosrc, to_jsonb(p)-'oid'-'prosrc'
        || jsonb_build_object('proargdefaults',pg_get_expr(p.proargdefaults,0)) AS rest FROM pg_catalog.pg_proc p WHERE oid=$1::regprocedure`, [signature])).rows[0];
      out[signature] = { body: row.prosrc, rest: row.rest };
    }
    return out;
  };
  const installed = await facts();
  await db.query("BEGIN");
  try {
    // Before: the four functions as their own migrations made them, with those migrations' grants.
    for (const [file, signature] of sources) {
      const text = read(file), name = signature.slice(0, signature.indexOf("("));
      const start = text.search(new RegExp(`CREATE (OR REPLACE )?FUNCTION ${name.replace(".", "\\.")}\\(`));
      const created = text.slice(start, text.indexOf("\nEND $$;", start) + "\nEND $$;".length);
      const grants = text.split("\n").filter(line => /^(REVOKE|GRANT) /.test(line) && line.includes(`FUNCTION ${name}(`));
      assert.ok(start >= 0 && grants.length > 0, signature);
      await db.query(`DROP FUNCTION ${signature}`);
      await db.query([created, ...grants].join("\n"));
    }
    const before = await facts();
    await db.query(migration);
    const after = await facts();
    for (const signature of signatures) {
      assert.ok(before[signature].rest.proacl, `${signature}: grants are explicit`);
      assert.equal(before[signature].rest.prosecdef, true, signature);
      assert.ok(before[signature].rest.proconfig, signature);
      assert.deepEqual(after[signature].rest, before[signature].rest, `${signature}: everything but the body`);
      const date = /\s+AND clock_timestamp\(\) ?< ?'2027-02-01T08:00:00Z'::timestamptz/g;
      assert.equal(before[signature].body.match(date)?.length, 1, signature);
      assert.equal(after[signature].body, before[signature].body.replace(date, ""), `${signature}: only the date is gone`);
      assert.deepEqual(installed[signature], after[signature], `${signature}: as installed`);
    }
    // A second run meets bodies it did not start from and stops.
    await assert.rejects(db.query(migration), /feature end dates preflight: app\.b005_resend_claim\(uuid,uuid,uuid,integer\) changed/);
  } finally { await db.query("ROLLBACK"); }
  assert.deepEqual(await facts(), installed);
  const left = await db.query("SELECT oid::regprocedure::text AS fn FROM pg_catalog.pg_proc WHERE strpos(prosrc,'2027-02-01')>0");
  assert.deepEqual(left.rows, [], "no installed function holds the date");
});
