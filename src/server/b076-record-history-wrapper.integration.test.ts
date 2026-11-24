import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { leaseRecordHistory, paymentRecordHistory, recordHistoryEnabledForOrg, recordHistoryFlagOn } from "./b076-record-history";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// B-076 S3 TS wrapper end to end (MGT-136-AC1, AC3, AC4; design note r2 §2, §5a, §5c): the flag predicate, the B-017
// wrap, strict parsing and the staff reason mask, over the real gateway on a cloned disposable database.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
const sid: Record<string, string> = {};
const v3 = async () => true;
const PERSONAL = "Tenant legal name: Synthetic Private Name; bank tail 86420; phone 0912345678; email private.person@example.test; ID A123456789";
let lease: string, payment: string;
const session = (who: keyof typeof USERS, role: Session["role"], org = ORG_ID): Session => ({ kind: "staff", role, orgId: org, liveOrgId: org,
  userId: USERS[who], sessionId: sid[who], name: "Synthetic", email: "", environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null });
const enabled = (orgId: string) => recordHistoryEnabledForOrg(orgId, { v3 });

async function flag(on: boolean) {
  await db.query(`INSERT INTO public.platform_settings(key,value) VALUES('record_history',jsonb_build_object('enabled',$1::boolean,'allowed_org_ids',jsonb_build_array($2::text,$3::text)))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [on, ORG_ID, ORG2_ID]);
  await db.query(`UPDATE public.organizations SET feature_flags=feature_flags||jsonb_build_object('record_history',$2::boolean,'brand_v2',true,'brand_v3',true) WHERE id = ANY($1::uuid[])`, [[ORG_ID, ORG2_ID], on]);
}
async function audited(actor: string, reason: string | null, sql: string, args: unknown[] = []) {
  await db.query("BEGIN");
  try {
    await db.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.change_reason',$2,true)", [actor, reason ?? ""]);
    await db.query(sql, args);
    await db.query("COMMIT");
  } catch (e) { await db.query("ROLLBACK").catch(() => {}); throw e; }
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
  for (const who of Object.keys(USERS)) {
    sid[who] = randomUUID();
    await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours')", [sid[who], USERS[who as keyof typeof USERS], randomUUID()]);
  }
  const l = (await db.query("SELECT id::text id,property_id::text property FROM public.leases WHERE org_id=$1 ORDER BY created_at LIMIT 1", [ORG_ID])).rows[0];
  lease = l.id;
  payment = randomUUID();
  await audited(USERS.manager, null, `INSERT INTO public.payments(id,org_id,property_id,lease_id,currency,amount_minor,paid_on,method,source)
    VALUES($1,$2,$3,$4,'TWD',1500000,'2026-11-05','bank_transfer','manager_entry')`, [payment, ORG_ID, l.property, lease]);
  await audited(USERS.manager, PERSONAL, "UPDATE public.payments SET amount_minor=1600000,reference='REF-SECRET-7781' WHERE id=$1", [payment]);
  await audited(USERS.manager, PERSONAL, "UPDATE public.leases SET due_day=CASE WHEN due_day=5 THEN 6 ELSE 5 END WHERE id=$1", [lease]);
  await flag(true);
});

test.after(async () => {
  try { if (db) await db.end(); } finally { await clone?.cleanup(); }
});

test("flag predicate: brand_v3 org flag, item org flag and the platform allowlist; a failed lookup is OFF", async () => {
  await flag(true);
  assert.equal(await recordHistoryFlagOn(ORG_ID), true);
  assert.equal(await recordHistoryEnabledForOrg(ORG_ID, { v3 }), true);
  assert.equal(await recordHistoryEnabledForOrg(ORG_ID, { v3: async () => false }), false);
  assert.equal(await recordHistoryEnabledForOrg(ORG_ID, { v3, item: async () => { throw new Error("lookup"); } }), false);
  assert.equal(await recordHistoryEnabledForOrg("not-a-uuid", { v3 }), false);
  await flag(false);
  assert.equal(await recordHistoryFlagOn(ORG_ID), false);
  assert.deepEqual(await paymentRecordHistory(session("manager", "manager"), payment, {}, { enabled }), { state: "off" });
  assert.deepEqual(await leaseRecordHistory(session("manager", "manager"), lease, {}, { enabled }), { state: "off" });
  await flag(true);
});

test("staff: the reason is masked as the company log masks it; free-text columns never appear", async () => {
  await flag(true);
  const data = await paymentRecordHistory(session("manager", "manager"), payment, {}, { enabled });
  if (data.state !== "ready") assert.fail(data.state);
  assert.equal(data.projection, "staff");
  const top = data.rows[0];
  // MGT-136-AC4 as amended (hub #67 efaba6c): the reference is a named field.
  assert.deepEqual(top.changes, [{ field: "payments.amount_minor", from: "1500000", to: "1600000" }, { field: "payments.reference", from: null, to: "REF-SECRET-7781" }]);
  assert.equal(top.other, false);
  assert.ok(top.reason && top.reason.includes("•"), "phone, email and ID number are masked");
  for (const s of ["0912345678", "private.person@example.test", "A123456789"]) assert.ok(!top.reason!.includes(s), s);
  const lease1 = await leaseRecordHistory(session("admin", "admin"), lease, {}, { enabled });
  assert.equal(lease1.state, "ready");
});

test("accountant: payment history with no reason key and no personal details; lease history forbidden", async () => {
  await flag(true);
  const data = await paymentRecordHistory(session("accountant", "accountant"), payment, {}, { enabled });
  if (data.state !== "ready") assert.fail(data.state);
  assert.equal(data.projection, "accountant");
  for (const row of data.rows) assert.equal("reason" in row, false);
  const text = JSON.stringify(data.rows.map(row => Object.fromEntries(Object.entries(row).filter(([k]) => !["id", "occurredAt", "at"].includes(k)))));
  for (const s of ["Synthetic Private Name", "86420", "0912345678", "private.person@example.test", "A123456789", "•"]) assert.ok(!text.includes(s), s);
  assert.ok(text.includes("REF-SECRET-7781"), "MGT-136-AC4 as amended: the accountant sees the reference");
  assert.deepEqual(await leaseRecordHistory(session("accountant", "accountant"), lease, {}, { enabled }), { state: "forbidden" });
});

test("denials: maintenance, owner, tenant and portal sessions, another company, bad ids, sandbox-needed sessions", async () => {
  await flag(true);
  for (const read of [paymentRecordHistory, leaseRecordHistory]) {
    const record = read === paymentRecordHistory ? payment : lease;
    assert.deepEqual(await read(session("maintenance", "maintenance"), record, {}, { enabled }), { state: "forbidden" });
    assert.deepEqual(await read({ ...session("tenant", null), kind: "tenant" }, record, {}, { enabled }), { state: "forbidden" });
    assert.deepEqual(await read({ ...session("owner", null), kind: "owner" }, record, {}, { enabled }), { state: "forbidden" });
    assert.deepEqual(await read(session("coastAdmin", "admin", ORG2_ID), record, {}, { enabled }), { state: "forbidden" });
    assert.deepEqual(await read(session("admin", "admin"), "not-a-uuid", {}, { enabled }), { state: "forbidden" });
    assert.deepEqual(await read(session("admin", "admin"), randomUUID(), {}, { enabled }), { state: "forbidden" });
    assert.deepEqual(await read({ ...session("admin", "admin"), needsSandbox: true }, record, {}, { enabled }), { state: "forbidden" });
    assert.deepEqual(await read({ ...session("admin", "admin"), environment: "sandbox" }, record, {}, { enabled }), { state: "forbidden" });
  }
});

test("custom roles ON: the wrapper and the gateway both refuse a manager without the kind's key", async () => {
  await flag(true);
  const allow = process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
  const role = randomUUID();
  try {
    process.env.CUSTOM_ROLES_ORG_ALLOWLIST = JSON.stringify([ORG_ID]);
    await db.query(`UPDATE public.organizations SET feature_flags=feature_flags||'{"custom_roles":true}'::jsonb WHERE id=$1`, [ORG_ID]);
    await db.query(`INSERT INTO public.platform_settings(key,value) VALUES('custom_roles',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [ORG_ID]);
    const grants = ["dash.view", "props.view", "props.edit", "leases.edit", "tenants.contact", "pay.record", "exp.add", "tickets.update", "messages.send", "reports.export"];
    await db.query("BEGIN");
    try {
      await db.query("INSERT INTO app.b017_roles(org_id,id,current_revision) VALUES($1,$2,1)", [ORG_ID, role]);
      await db.query("INSERT INTO app.b017_role_revisions(org_id,role_id,revision,grants,created_by) VALUES($1,$2,1,$3::text[],$4)", [ORG_ID, role, grants, USERS.admin]);
      await db.query(`INSERT INTO app.b017_assignments(org_id,user_id,role_id,revision) VALUES($1,$2,$3,1)
        ON CONFLICT(org_id,user_id) DO UPDATE SET role_id=excluded.role_id,revision=excluded.revision`, [ORG_ID, USERS.manager, role]);
      await db.query("COMMIT");
    } catch (e) { await db.query("ROLLBACK"); throw e; }
    assert.deepEqual(await paymentRecordHistory(session("manager", "manager"), payment, {}, { enabled }), { state: "forbidden" });
    assert.equal((await leaseRecordHistory(session("manager", "manager"), lease, {}, { enabled })).state, "ready");
  } finally {
    if (allow === undefined) delete process.env.CUSTOM_ROLES_ORG_ALLOWLIST; else process.env.CUSTOM_ROLES_ORG_ALLOWLIST = allow;
    await db.query("UPDATE app.b017_assignments SET role_id=NULL,revision=NULL WHERE org_id=$1 AND role_id=$2", [ORG_ID, role]);
    await db.query("UPDATE app.b017_roles SET retired=true WHERE org_id=$1 AND id=$2", [ORG_ID, role]);
    await db.query("UPDATE public.organizations SET feature_flags=feature_flags-'custom_roles' WHERE id=$1", [ORG_ID]);
    await db.query("UPDATE public.platform_settings SET value=jsonb_build_object('enabled',false,'allowed_org_ids','[]'::jsonb) WHERE key='custom_roles'");
  }
  assert.equal((await paymentRecordHistory(session("manager", "manager"), payment, {}, { enabled })).state, "ready");
});

test("paging through the wrapper: ?after= continues from the cursor; a bad cursor reads the first page", async () => {
  await flag(true);
  const all = await paymentRecordHistory(session("admin", "admin"), payment, {}, { enabled });
  if (all.state !== "ready") assert.fail(all.state);
  const rest = await paymentRecordHistory(session("admin", "admin"), payment, { after: all.rows[0].id }, { enabled });
  if (rest.state !== "ready") assert.fail(rest.state);
  assert.deepEqual(rest.rows.map(r => r.id), all.rows.slice(1).map(r => r.id));
  const bad = await paymentRecordHistory(session("admin", "admin"), payment, { after: "0" }, { enabled });
  if (bad.state !== "ready") assert.fail(bad.state);
  assert.deepEqual(bad.rows.map(r => r.id), all.rows.map(r => r.id));
});
