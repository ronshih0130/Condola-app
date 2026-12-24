import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { asApiRole } from "./esign/line-source-guard.test";
import { ORG_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

// MGT-168-AC12: staff read who keeps each recorded deposit; nobody else does (TEN-49-AC2, OWN-25-AC1).
// Run: CONDOLA_RLS_DISPOSABLE=YES DATABASE_URL=… (never staging). Synthetic data only.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const FILE = "20261231235825_deposit_receipt_keeper.sql", FN = "app.b011_receipt_access(uuid,uuid,text,uuid,uuid,text,jsonb)";
const people = ["admin", "manager", "accountant", "maintenance", "tenant", "owner"] as const;
type Person = typeof people[number] | "vendor";
type Answer = { status: string; receipts: Record<string, unknown>[]; settlementId?: string; [key: string]: unknown };
const user: Record<string, string> = { ...USERS };
const sessions: Record<string, string> = {};
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client, lease: string, property: string;

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
  try { process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex"); await resetAndSeed(); }
  finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo;
    if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key;
  }
  // A vendor of the company with a login of its own.
  user.vendor = randomUUID();
  await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,'keeper-vendor@example.test','authenticated','authenticated')", [user.vendor]);
  await db.query("INSERT INTO public.contacts(org_id,display_name,user_id,is_vendor) VALUES($1,'Vendor',$2,true)", [ORG_ID, user.vendor]);
  for (const who of [...people, "vendor"]) {
    sessions[who] = randomUUID();
    await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours')", [sessions[who], user[who], randomUUID()]);
  }
  await db.query("UPDATE public.organizations SET feature_flags=feature_flags||'{\"deposit_settlement\":true}'::jsonb WHERE id=$1", [ORG_ID]);
  await db.query("UPDATE public.platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='deposit_settlement'", [ORG_ID]);
});
test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });
test.beforeEach(async () => {
  lease = randomUUID();
  property = (await db.query(`INSERT INTO public.leases(id,org_id,property_id,unit_id,target_unit_id,target_room_id,status,start_date,end_date,currency,rent_amount_minor,deposit_amount_minor,created_by)
    SELECT $1,l.org_id,l.property_id,l.unit_id,l.target_unit_id,l.target_room_id,'ended','2020-01-01','2020-12-31',l.currency,100,100,$3 FROM public.leases l
    WHERE l.org_id=$2 AND l.status='active' AND EXISTS (SELECT 1 FROM public.property_owners po JOIN public.contacts c ON c.org_id=po.org_id AND c.id=po.owner_contact_id
      WHERE po.org_id=l.org_id AND po.property_id=l.property_id AND c.user_id=$4 AND po.effective_to IS NULL) ORDER BY l.id LIMIT 1 RETURNING property_id`,
    [lease, ORG_ID, USERS.admin, USERS.owner])).rows[0].property_id;
  await db.query("INSERT INTO public.lease_parties(org_id,lease_id,contact_id,role) SELECT $1,$2,id,'primary' FROM public.contacts WHERE org_id=$1 AND user_id=$3 AND is_tenant LIMIT 1", [ORG_ID, lease, USERS.tenant]);
});

async function gateway(sql: string, args: unknown[], who: Person = "admin"): Promise<Answer> {
  await db.query("BEGIN");
  try {
    await db.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)", [user[who], ORG_ID]);
    await asApiRole(db, "service_role");
    const { result } = (await db.query(sql, [ORG_ID, sessions[who], ...args])).rows[0];
    await db.query("COMMIT");
    return result;
  } catch (error) { await db.query("ROLLBACK"); throw error; }
}
const read = (who: Person = "admin") => gateway("SELECT app.b011_receipt_access($1::uuid,$1::uuid,'live',$2::uuid,$3::uuid,'read','{}'::jsonb) AS result", [lease], who);
async function write(amount: string, receipt: string | null = null, revision: number | null = null) {
  const source = (await db.query("SELECT source_revision FROM app.deposit_receipt_state WHERE org_id=$1 AND lease_id=$2", [ORG_ID, lease])).rows[0]?.source_revision ?? "0";
  const saved = await gateway(`SELECT app.b011_receipt_write($1::uuid,$1::uuid,'live',$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::int,'2026-11-26',$7::text,'cash',NULL::uuid,false,NULL::bigint,NULL::bigint,$8::bigint) AS result`,
    [randomUUID(), lease, receipt, revision, amount, String(source)]);
  assert.equal(saved.status, "saved");
  return saved as unknown as { receiptId: string };
}
const keeper = (who: "owner" | "company" | null) => db.query("INSERT INTO app.b135_property_custodian_versions(org_id,property_id,custodian,recorded_by,request_id,effective_at) VALUES($1,$2,$3,$4,$5,clock_timestamp())", [ORG_ID, property, who, USERS.admin, randomUUID()]);

const setting = (on: boolean) => db.query("UPDATE public.organizations SET feature_flags=feature_flags||jsonb_build_object('b135b_custodian_settings',$2::boolean) WHERE id=$1", [ORG_ID, on]);

test("MGT-168-AC12: 'owner' is only stored, not chosen, while the setting isn't in use: nobody is named", async () => {
  const first = await write("20");
  assert.equal((await db.query("SELECT deposit_custodian FROM app.deposit_receipts WHERE receipt_id=$1", [first.receiptId])).rows[0].deposit_custodian, "owner");
  assert.deepEqual((await read()).receipts.map(r => r.depositCustodian), [null]);
  // Chosen later: that says nothing about the earlier deposit, and a default doesn't answer against a choice.
  await keeper("owner"); assert.deepEqual((await read()).receipts.map(r => r.depositCustodian), [null]);
  await keeper("company"); await write("30");
  assert.deepEqual((await read()).receipts.map(r => r.depositCustodian), [null, null]);
});

test("MGT-168-AC12: each recorded deposit is read with its stored keeper, also after the setting changed", async () => {
  await setting(true);
  await keeper("company");
  const first = await write("20");
  await keeper("owner");
  await write("30");
  await write("25", first.receiptId, 1);
  const { receipts, amountMinor } = await read();
  assert.equal(amountMinor, "55");
  assert.deepEqual(receipts.map(r => [r.receiptId === first.receiptId, r.revision, r.depositCustodian]).sort(), [[true, 1, "company"], [true, 2, "company"], [false, 1, "owner"]].sort());
});

test("TEN-49-AC2 / OWN-25-AC1: only staff who handle money read it; the settlement the tenant and the owner read doesn't say it", async () => {
  await keeper("owner"); await write("20");
  for (const who of ["admin", "manager", "accountant"] as const) assert.equal((await read(who)).receipts[0].depositCustodian, "owner", who);
  for (const who of ["maintenance", "tenant", "owner", "vendor"] as const)
    await assert.rejects(read(who), (error: { code?: string }) => error.code === "42501", who);
  await gateway("SELECT app.b011_open($1::uuid,$1::uuid,'live',$2::uuid,$3::uuid,$4::uuid,NULL::bigint) AS result", [randomUUID(), lease]);
  const h = (await db.query("SELECT * FROM app.deposit_settlement_records WHERE org_id=$1 AND lease_id=$2 AND status<>'void'", [ORG_ID, lease])).rows[0];
  const sent = await gateway(`SELECT app.b011_send($1::uuid,$1::uuid,'live',$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::bigint,$7::bigint,0,0,$8::bigint) AS result`,
    [randomUUID(), lease, h.id, h.document_revision, h.draft_deposit_minor, h.receipt_source_revision]);
  assert.equal(sent.status, "saved");
  for (const who of ["tenant", "owner"] as const) {
    const view = await gateway("SELECT app.b011_view($1::uuid,$1::uuid,'live',$2::uuid,$3::text,$4::uuid) AS result", [who, lease], who);
    assert.equal(view.settlementId, h.id, who);
    assert.doesNotMatch(JSON.stringify(view), /custod/i, who);
  }
});

test("the database step changes one key of the answer; owner, rights and settings stay, and it can be taken back", async () => {
  await keeper("owner"); await write("20");
  const about = async () => (await db.query("SELECT proowner::regrole::text AS owner, proacl::text AS acl, prosecdef, proconfig, provolatile, md5(prosrc) AS body FROM pg_proc WHERE oid=$1::regprocedure", [FN])).rows[0];
  const now = await about(), answer = await read();
  await db.query(readFileSync(`scripts/rollback/${FILE}`, "utf8"));
  const before = await about(), old = await read();
  assert.notEqual(before.body, now.body);
  assert.deepEqual({ ...before, body: "" }, { ...now, body: "" });
  assert.deepEqual(answer, { ...old, receipts: old.receipts.map(r => ({ ...r, depositCustodian: "owner" })) });
  assert.equal("depositCustodian" in old.receipts[0], false);
  await db.query(readFileSync(`supabase/migrations/${FILE}`, "utf8"));
  assert.deepEqual(await about(), now);
  assert.match(now.acl, /service_role=X/);
  assert.doesNotMatch(now.acl, /anon|authenticated|[{,]=X/);
});
