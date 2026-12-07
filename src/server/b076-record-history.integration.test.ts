import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { svc } from "./db";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

// B-076 S3 (MGT-136-AC1, AC3, AC4, AC5; design note r2 §2 and §5a/§5c; Ron 2026-11-22 decision 2) on a cloned
// disposable database: real audited writes, read back through app.b076_record_history as service_role with the
// caller's own auth.uid(). Never a pg mock or a grant. This file imports only modules that exist on main, so the
// red-on-base proof loads there and fails on named assertions (`B076-RED-…`), not on a missing module.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
const SIG = "app.b076_record_history(uuid,uuid,text,uuid,text,uuid,bigint,integer)";
const FN = SIG.split("(")[0];
type Who = keyof typeof USERS | "revoked";
const sid: Record<string, string> = {};
const uidOf = (who: Who) => (who === "revoked" ? USERS.manager : USERS[who]);
type Change = { field: string; from: string | null; to: string | null };
type Row = { id: string; occurredAt: string; at: string; table: string; action: string; event: string | null; actorKind: string;
  actorRole: string | null; actorName: string | null; changes: Change[]; other: boolean; reason?: string | null };
type Page = { kind: string; projection: string; currency: string; rows: Row[]; next: string | null } | null;
const code = (c: string) => (e: unknown) => ((e as { code?: string }).code ?? (e as { cause?: { code?: string } }).cause?.code) === c;
/** The gateway's result, or the SQLSTATE it raised (so a missing function on base is an assertion, not a crash). */
type Outcome = { page: Page; error: string | null };
// Synthetic personal details written into the audit reason and into free-text columns (design note r2 §5c).
const PERSONAL = "Tenant legal name: Synthetic Private Name; bank tail 86420; LINE synthetic_private_handle; phone 0912345678; email private.person@example.test; ID A123456789";
// The last five and the reference are shown to the accountant (MGT-136-AC4 as amended, hub #67 efaba6c), so the
// fixture writes values that differ from the reason's personal details; the screenshot (proof_file_id) never shows.
const SECRETS = ["Synthetic Private Name", "86420", "synthetic_private_handle", "0912345678", "private.person@example.test", "A123456789",
  "REJECT-SECRET", "DESC-SECRET", "DEPOSIT-REASON-SECRET", "•", "00000000-0000-4000-8000-0000000000f1"];
let lease: string, property: string, payment: string, otherPayment: string, charge: string, invoice: string | null = null;

async function flag(on: boolean, orgOn = on, v3 = true) {
  await db.query(`INSERT INTO public.platform_settings(key,value) VALUES('record_history',jsonb_build_object('enabled',$1::boolean,'allowed_org_ids',jsonb_build_array($2::text,$3::text)))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [on, ORG_ID, ORG2_ID]);
  await db.query(`UPDATE public.organizations SET feature_flags=feature_flags||jsonb_build_object('record_history',$2::boolean,'brand_v2',true,'brand_v3',$3::boolean) WHERE id = ANY($1::uuid[])`,
    [[ORG_ID, ORG2_ID], orgOn, v3]);
}
async function call(who: Who, kind: string, record: string, opts: { org?: string; live?: string; env?: string; pinEnv?: string; pin?: string | null;
  uid?: string | null; after?: string | null; limit?: number; session?: string } = {}): Promise<Page> {
  const org = opts.org ?? ORG_ID, env = opts.env ?? "live";
  return svc(opts.uid === undefined ? uidOf(who) : opts.uid, async client => {
    if (opts.pin !== null) await client.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true)", [opts.pin ?? org, opts.pinEnv ?? env]);
    return (await client.query(`SELECT ${FN}($1,$2,$3,$4,$5,$6,$7::bigint,$8) r`,
      [org, opts.live ?? org, env, opts.session ?? sid[who], kind, record, opts.after ?? null, opts.limit ?? 25])).rows[0].r;
  }, { isolation: "repeatable read" });
}
async function outcome(...args: Parameters<typeof call>): Promise<Outcome> {
  try { return { page: await call(...args), error: null }; } catch (e) {
    const err = e as { code?: string; cause?: { code?: string }; message?: string };
    return { page: null, error: err.code ?? err.cause?.code ?? `error: ${err.message}` };
  }
}
/** An audited write as `actor` with an app.change_reason, the way server code sets it. */
async function audited(actor: string | null, reason: string | null, sql: string, args: unknown[] = []) {
  await db.query("BEGIN");
  try {
    await db.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.change_reason',$2,true)", [actor ?? "", reason ?? ""]);
    const r = await db.query(sql, args);
    await db.query("COMMIT");
    return r;
  } catch (e) { await db.query("ROLLBACK").catch(() => {}); throw e; }
}
/** Everything a viewer could read as text, minus ids and times (digits there are not personal data). */
const values = (page: Page) => JSON.stringify(page?.rows.map(row => Object.fromEntries(Object.entries(row).filter(([k]) => !["id", "occurredAt", "at"].includes(k)))) ?? []);
const snapshot = async () => (await db.query(`SELECT
  (SELECT md5(coalesce(string_agg(row_to_json(a)::text,'|' ORDER BY a.id),'')) FROM public.audit_log a) audit,
  (SELECT md5(coalesce(string_agg(row_to_json(p)::text,'|' ORDER BY p.id),'')) FROM public.payments p) payments`)).rows[0];
async function pause(on: boolean) {
  // B-056: an ended trial with no paid plan pauses every member but the kept one (the admin here).
  if (on) {
    const kept = (await db.query("SELECT id FROM public.org_members WHERE org_id=$1 AND user_id=$2", [ORG_ID, USERS.admin])).rows[0].id;
    await db.query(`UPDATE public.platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='pricing_trial'`, [ORG_ID]);
    await db.query(`UPDATE public.organizations SET feature_flags=feature_flags||'{"pricing_trial":true}'::jsonb WHERE id=$1`, [ORG_ID]);
    await db.query(`INSERT INTO app.b056_org_trials(org_id,trial_plan,trial_source,trial_started_at,trial_ends_at,kept_member_id)
      VALUES($1,'standard','settings',now()-interval '20 days',clock_timestamp()-interval '1 hour',$2)
      ON CONFLICT(org_id) DO UPDATE SET trial_plan=excluded.trial_plan,trial_source=excluded.trial_source,trial_started_at=excluded.trial_started_at,
        trial_ends_at=excluded.trial_ends_at,kept_member_id=excluded.kept_member_id,paid_plan=NULL,paid_activated_at=NULL,paid_apply_request_id=NULL`, [ORG_ID, kept]);
  } else {
    await db.query(`UPDATE public.platform_settings SET value=jsonb_build_object('enabled',false,'allowed_org_ids','[]'::jsonb) WHERE key='pricing_trial'`);
    await db.query(`UPDATE public.organizations SET feature_flags=feature_flags-'pricing_trial' WHERE id=$1`, [ORG_ID]);
    await db.query("DELETE FROM app.b056_org_trials WHERE org_id=$1", [ORG_ID]);
  }
}
async function customRoles(on: boolean) {
  await db.query(`UPDATE public.organizations SET feature_flags=${on ? `feature_flags||'{"custom_roles":true}'::jsonb` : "feature_flags-'custom_roles'"} WHERE id=$1`, [ORG_ID]);
  await db.query(`INSERT INTO public.platform_settings(key,value) VALUES('custom_roles',jsonb_build_object('enabled',$1::boolean,'allowed_org_ids',CASE WHEN $1 THEN jsonb_build_array($2::text) ELSE '[]'::jsonb END))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [on, ORG_ID]);
}
/** Assign a custom role with exactly `grants` (rows go in one transaction: the FKs are checked at commit). */
async function assign(who: keyof typeof USERS, grants: string[]) {
  const role = randomUUID();
  await db.query("BEGIN");
  try {
    await db.query("INSERT INTO app.b017_roles(org_id,id,current_revision) VALUES($1,$2,1)", [ORG_ID, role]);
    await db.query("INSERT INTO app.b017_role_revisions(org_id,role_id,revision,grants,created_by) VALUES($1,$2,1,$3::text[],$4)", [ORG_ID, role, grants, USERS.admin]);
    await db.query(`INSERT INTO app.b017_assignments(org_id,user_id,role_id,revision) VALUES($1,$2,$3,1)
      ON CONFLICT(org_id,user_id) DO UPDATE SET role_id=excluded.role_id,revision=excluded.revision`, [ORG_ID, USERS[who], role]);
    await db.query("COMMIT");
  } catch (e) { await db.query("ROLLBACK"); throw e; }
  return role;
}
async function unassign(roles: string[]) {
  await db.query("UPDATE app.b017_assignments SET role_id=NULL,revision=NULL WHERE org_id=$1 AND role_id = ANY($2::uuid[])", [ORG_ID, roles]);
  await db.query("UPDATE app.b017_roles SET retired=true WHERE org_id=$1 AND id = ANY($2::uuid[])", [ORG_ID, roles]);
}
const MANAGER_KEYS = ["dash.view", "props.view", "props.edit", "leases.edit", "tenants.contact", "pay.record", "stmt.view", "exp.add", "tickets.update", "messages.send", "reports.export"];
const ACCOUNTANT_KEYS = ["dash.view", "props.view", "pay.record", "pay.reverse", "bank.reconcile", "stmt.view", "stmt.generate", "exp.add", "month.close", "reports.export"];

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
  sid.revoked = randomUUID();
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at,revoked_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours',clock_timestamp())", [sid.revoked, USERS.manager, randomUUID()]);
  // The tenant's own lease (its contact is linked to USERS.tenant), so tenant-made changes read as the tenant.
  const l = (await db.query(`SELECT l.id::text id,l.property_id::text property FROM public.leases l JOIN public.lease_parties lp ON lp.lease_id=l.id
    JOIN public.contacts c ON c.id=lp.contact_id WHERE l.org_id=$1 AND c.user_id=$2 ORDER BY l.created_at LIMIT 1`, [ORG_ID, USERS.tenant])).rows[0];
  lease = l.id; property = l.property;
  invoice = (await db.query("SELECT id::text FROM public.invoices WHERE org_id=$1 AND currency='TWD' ORDER BY created_at LIMIT 1", [ORG_ID])).rows[0]?.id ?? null;
  // Payment history, oldest first: the tenant reports; a manager fixes free-text fields with a personal reason; a
  // manager corrects the amount; a manager rejects it with a free-text reason.
  payment = randomUUID();
  await audited(USERS.tenant, null, `INSERT INTO public.payments(id,org_id,property_id,lease_id,currency,amount_minor,paid_on,method,source,submitted_by)
    VALUES($1,$2,$3,$4,'TWD',1500000,'2026-11-05','bank_transfer','tenant_portal',$5)`, [payment, ORG_ID, property, lease, USERS.tenant]);
  await audited(USERS.manager, PERSONAL, "UPDATE public.payments SET reference='REF-7781',payer_account_last5='13579' WHERE id=$1", [payment]);
  // The tenant attaches a transfer screenshot: never a named field (MGT-136-AC4 as amended hides it).
  await db.query(`INSERT INTO public.files(id,org_id,storage_bucket,storage_path,file_name) VALUES('00000000-0000-4000-8000-0000000000f1',$1,'synthetic',$2,'shot.png')`, [ORG_ID, `b076/${payment}`]);
  await audited(USERS.tenant, null, "UPDATE public.payments SET proof_file_id='00000000-0000-4000-8000-0000000000f1' WHERE id=$1", [payment]);
  await audited(USERS.manager, "金額打錯", "UPDATE public.payments SET amount_minor=1600000 WHERE id=$1", [payment]);
  await audited(USERS.manager, PERSONAL, "UPDATE public.payments SET status='rejected',rejected_reason='REJECT-SECRET 王小明 0912345678' WHERE id=$1", [payment]);
  // Lease history: a due-day change with a personal reason, a free-text deposit reason, and a charge description.
  await audited(USERS.manager, PERSONAL, "UPDATE public.leases SET due_day=CASE WHEN due_day=5 THEN 6 ELSE 5 END WHERE id=$1", [lease]);
  await audited(USERS.manager, null, "UPDATE public.leases SET notes='DEPOSIT-REASON-SECRET' WHERE id=$1", [lease]);
  charge = randomUUID();
  const fee = (await db.query("SELECT id::text FROM public.fee_rules WHERE org_id=$1 ORDER BY id LIMIT 1", [ORG_ID])).rows[0].id;
  await audited(USERS.admin, null, `INSERT INTO public.lease_charges(id,org_id,lease_id,charge_type,description,start_date,fee_rule_id) VALUES($1,$2,$3,'add_on','DESC-SECRET','2026-12-01',$4)`, [charge, ORG_ID, lease, fee]);
  await audited(USERS.admin, PERSONAL, "UPDATE public.lease_charges SET start_date='2027-01-01',description='DESC-SECRET 2' WHERE id=$1", [charge]);
  // Another company's payment (cross-org target).
  const o2 = (await db.query("SELECT id::text id,property_id::text property FROM public.leases WHERE org_id=$1 LIMIT 1", [ORG2_ID])).rows[0];
  otherPayment = randomUUID();
  await audited(USERS.coastAdmin, null, `INSERT INTO public.payments(id,org_id,property_id,lease_id,currency,amount_minor,paid_on,method,source)
    VALUES($1,$2,$3,$4,'TWD',100,'2026-11-05','bank_transfer','manager_entry')`, [otherPayment, ORG2_ID, o2.property, o2.id]);
  await flag(true);
});

test.after(async () => {
  try { if (db) await db.end(); } finally { await clone?.cleanup(); }
});

test("effective privileges: only service_role may EXECUTE; anon, authenticated and PUBLIC are denied", async () => {
  const fn = (await db.query("SELECT to_regprocedure($1) IS NOT NULL ok", [SIG])).rows[0].ok;
  assert.equal(fn, true, "B076-RED-ACL gateway exists");
  for (const role of ["anon", "authenticated", "service_role"])
    assert.equal((await db.query("SELECT has_function_privilege($1,$2,'EXECUTE') ok", [role, SIG])).rows[0].ok, role === "service_role", role);
  assert.equal((await db.query(`SELECT count(*)::int n FROM pg_proc p, aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
    WHERE p.oid=$1::regprocedure AND a.grantee=0 AND a.privilege_type='EXECUTE'`, [SIG])).rows[0].n, 0, "PUBLIC");
  assert.deepEqual((await db.query("SELECT prosecdef,provolatile,proconfig FROM pg_proc WHERE oid=$1::regprocedure", [SIG])).rows[0],
    { prosecdef: true, provolatile: "v", proconfig: ["search_path=pg_catalog, pg_temp"] });
  for (const role of ["anon", "authenticated"]) {
    await db.query("BEGIN");
    try {
      await db.query(`SET LOCAL ROLE ${role}`);
      await assert.rejects(db.query(`SELECT ${FN}(NULL::uuid,NULL::uuid,NULL::text,NULL::uuid,NULL::text,NULL::uuid,NULL::bigint,NULL::integer)`), { code: "42501" });
    } finally { await db.query("ROLLBACK"); }
  }
});

test("payment history, staff: newest first, named fields only, other flagged, reason present for the server mask", async () => {
  await flag(true);
  const got = await outcome("manager", "payment", payment);
  assert.equal(got.error, null, "B076-RED-STAFF-PAYMENT manager reads payment history");
  const page = got.page!;
  assert.deepEqual([page.kind, page.projection, page.currency], ["payment", "staff", "TWD"]);
  assert.deepEqual(page.rows.map(r => [r.table, r.action, r.actorKind, r.actorRole, r.other]), [
    ["payments", "update", "staff", "manager", true],    // status + rejected_reason
    ["payments", "update", "staff", "manager", false],   // amount only
    ["payments", "update", "tenant", null, true],        // the screenshot: never a named field
    ["payments", "update", "staff", "manager", false],   // reference + last five: named fields (amended AC4)
    ["payments", "insert", "tenant", null, false],       // the tenant's report
  ]);
  assert.deepEqual(page.rows[0].changes, [{ field: "payments.status", from: "submitted", to: "rejected" }]);
  assert.deepEqual(page.rows[1].changes, [{ field: "payments.amount_minor", from: "1500000", to: "1600000" }]);
  assert.deepEqual(page.rows[2].changes, []);
  assert.deepEqual(page.rows[3].changes, [{ field: "payments.payer_account_last5", from: null, to: "13579" }, { field: "payments.reference", from: null, to: "REF-7781" }]);
  assert.equal(page.rows[4].actorName, "張雅文");
  assert.equal(page.rows[1].reason, "金額打錯");
  for (const row of page.rows) assert.deepEqual(Object.keys(row).sort(),
    ["action", "actorKind", "actorName", "actorRole", "at", "changes", "event", "id", "occurredAt", "other", "reason", "table"]);
  assert.ok(Number(page.rows[0].id) > Number(page.rows[1].id) && Number(page.rows[1].id) > Number(page.rows[2].id));
  // Free-text columns never leave the database, for staff either (only the reason does, for the server mask).
  const fields = JSON.stringify(page.rows.map(r => r.changes));
  for (const s of ["86420", "REJECT-SECRET"]) assert.ok(!fields.includes(s), s);
  assert.deepEqual((await call("admin", "payment", payment))!.rows.map(r => r.id), page.rows.map(r => r.id));
});

test("payment history, accountant: read-only projection with no reason, no free text and no personal details", async () => {
  await flag(true);
  const got = await outcome("accountant", "payment", payment);
  assert.equal(got.error, null, "B076-RED-ACC-PAYMENT accountant reads payment history");
  const page = got.page!;
  assert.equal(page.projection, "accountant");
  assert.equal(page.rows.length, 5);
  for (const row of page.rows) assert.deepEqual(Object.keys(row).sort(),
    ["action", "actorKind", "actorName", "actorRole", "at", "changes", "event", "id", "occurredAt", "other", "table"], "B076-RED-ACC-KEYS");
  const text = values(page);
  for (const s of SECRETS) assert.ok(!text.includes(s), `B076-RED-ACC-REDACT ${s}`);
  // MGT-136-AC4 as amended: the accountant sees the last five and the reference.
  assert.deepEqual(page.rows[3].changes.map(c => c.to), ["13579", "REF-7781"], "B076-RED-ACC-AMENDED last five and reference shown");
  for (const t of page.rows.map(r => r.table)) assert.ok(["payments", "payment_allocations"].includes(t), t);
  assert.doesNotMatch(text, /\/m\/leases\/|\/signed\/|\/api\/pdf\/|lease_/);
  // Never an email for an actor with no display name.
  const email = (await db.query("SELECT email::text e FROM auth.users WHERE id=$1", [USERS.manager])).rows[0]?.e as string | undefined;
  const name = (await db.query("SELECT display_name FROM public.profiles WHERE id=$1", [USERS.manager])).rows[0].display_name;
  await db.query("UPDATE public.profiles SET display_name='' WHERE id=$1", [USERS.manager]);
  try {
    for (const who of ["accountant", "admin"] as const) {
      const p = await call(who, "payment", payment);
      assert.equal(p!.rows[0].actorName, null, who);
      if (email) assert.ok(!JSON.stringify(p).includes(email), `${who} never sees the actor email`);
    }
  } finally {
    await db.query("UPDATE public.profiles SET display_name=$2 WHERE id=$1", [USERS.manager, name]);
  }
});

test("payment history includes the payment's own allocations and no other payment's", async () => {
  await flag(true);
  assert.ok(invoice, "the seed has a TWD invoice in this org");
  const mk = async () => {
    const id = randomUUID();
    await audited(USERS.manager, null, `INSERT INTO public.payments(id,org_id,property_id,lease_id,currency,amount_minor,paid_on,method,source)
      VALUES($1,$2,$3,$4,'TWD',500,'2026-11-06','bank_transfer','manager_entry')`, [id, ORG_ID, property, lease]);
    return id;
  };
  const mine = await mk(), theirs = await mk();
  await audited(USERS.manager, null, "INSERT INTO public.payment_allocations(org_id,payment_id,invoice_id,amount_minor) VALUES($1,$2,$3,200)", [ORG_ID, mine, invoice]);
  await audited(USERS.manager, null, "INSERT INTO public.payment_allocations(org_id,payment_id,invoice_id,amount_minor) VALUES($1,$2,$3,300)", [ORG_ID, theirs, invoice]);
  const page = (await call("accountant", "payment", mine))!;
  assert.deepEqual(page.rows.map(r => [r.table, r.action]), [["payment_allocations", "insert"], ["payments", "insert"]]);
  assert.deepEqual((await call("accountant", "payment", theirs))!.rows.map(r => r.table), ["payment_allocations", "payments"]);
  assert.notDeepEqual(page.rows[0].id, (await call("accountant", "payment", theirs))!.rows[0].id);
});

test("lease history: admin and manager only; the accountant is 403 (decision 2)", async () => {
  await flag(true);
  const got = await outcome("manager", "lease", lease);
  assert.equal(got.error, null, "B076-RED-LEASE manager reads lease history");
  const page = got.page!;
  assert.equal(page.projection, "staff");
  const due = page.rows.find(r => r.table === "leases" && r.changes.some(c => c.field === "leases.due_day"));
  assert.ok(due, "due-day change listed");
  const charges = page.rows.filter(r => r.table === "lease_charges");
  assert.deepEqual(charges.map(r => [r.action, r.changes, r.other]), [
    ["update", [{ field: "lease_charges.start_date", from: "2026-12-01", to: "2027-01-01" }], true],
    ["insert", [], false],
  ]);
  const deposit = page.rows.find(r => r.table === "leases" && r.other && r.changes.length === 0);
  assert.ok(deposit, "free-text deposit reason change is an unnamed change");
  assert.ok(!JSON.stringify(page.rows.map(r => r.changes)).includes("SECRET"));
  assert.ok(await call("admin", "lease", lease));
  const acc = await outcome("accountant", "lease", lease);
  assert.equal(acc.error, "42501", "B076-RED-ACC-LEASE-DENY accountant gets 403 on lease history");
});

test("denials: maintenance, tenant, owner, other company, revoked or mismatched session, missing or foreign record, tuples", async () => {
  await flag(true);
  const before = await snapshot();
  for (const kind of ["payment", "lease"]) {
    const record = kind === "payment" ? payment : lease;
    for (const who of ["maintenance", "tenant", "owner", "revoked"] as const)
      assert.equal((await outcome(who, kind, record)).error, "42501", `B076-RED-DENY ${who} ${kind}`);
    assert.equal((await outcome("coastAdmin", kind, record)).error, "42501", `B076-RED-DENY another company's admin ${kind}`);
    assert.equal((await outcome("admin", kind, randomUUID())).error, "42501", `B076-RED-DENY missing ${kind}`);
    // The session-user binding: a manager's session presented by another user, or with no user at all.
    assert.equal((await outcome("manager", kind, record, { uid: USERS.admin })).error, "42501", `B076-RED-UID ${kind} under another uid`);
    assert.equal((await outcome("manager", kind, record, { uid: null })).error, "42501", `B076-RED-UID ${kind} with no uid`);
    assert.equal((await outcome("admin", kind, record, { pin: null })).error, "42501", `B076-RED-DENY no pin ${kind}`);
    assert.equal((await outcome("admin", kind, record, { pin: ORG2_ID })).error, "42501", `B076-RED-DENY wrong pin ${kind}`);
    assert.equal((await outcome("admin", kind, record, { env: "sandbox" })).error, "42501", `B076-RED-DENY env ${kind}`);
    assert.equal((await outcome("admin", kind, record, { live: ORG2_ID })).error, "42501", `B076-RED-DENY live ${kind}`);
  }
  assert.equal((await outcome("admin", "payment", otherPayment)).error, "42501", "B076-RED-DENY another company's payment");
  assert.equal((await outcome("coastAdmin", "payment", payment, { org: ORG2_ID })).error, "42501", "B076-RED-DENY this org's payment through another org");
  assert.equal((await outcome("admin", "lease", payment)).error, "42501", "B076-RED-DENY a payment id read as a lease");
  // Spec-Change: MGT-136-AC1 bill 看紀錄 (hub #336): "invoice" is now a supported kind
  assert.equal((await outcome("admin", "unit", payment)).error, "22023", "B076-RED-DENY unknown kind");
  await assert.rejects(call("admin", "payment", payment, { after: "0" }), code("22023"));
  // No writes: every read above (allowed or denied) left the audit log and payments as they were.
  await call("admin", "payment", payment); await call("accountant", "payment", payment, { limit: 1 });
  assert.deepEqual(await snapshot(), before);
});

test("trial pause (B-056), custom roles OFF: a paused manager is refused; the kept admin still reads", async () => {
  await flag(true);
  await customRoles(false);
  await pause(true);
  try {
    assert.equal((await db.query("SELECT app.b056_member_paused($1,$2) p", [ORG_ID, USERS.manager])).rows[0].p, true, "fixture pauses the manager");
    // The session was issued before the pause and is still live: the gateway itself must refuse it.
    for (const kind of ["payment", "lease"]) {
      const record = kind === "payment" ? payment : lease;
      assert.equal((await outcome("manager", kind, record)).error, "42501", `B076-RED-PAUSE paused manager ${kind}`);
      assert.equal((await outcome("admin", kind, record)).error, null, `kept admin ${kind}`);
    }
    assert.equal((await outcome("accountant", "payment", payment)).error, "42501", "B076-RED-PAUSE paused accountant");
  } finally {
    await pause(false);
  }
  assert.equal((await outcome("manager", "payment", payment)).error, null, "unpaused again");
});

test("trial pause with custom roles ON is refused too", async () => {
  await flag(true);
  await customRoles(true);
  await pause(true);
  try {
    assert.equal((await outcome("manager", "payment", payment)).error, "42501", "B076-RED-PAUSE paused manager, custom roles on");
  } finally {
    await pause(false);
    await customRoles(false);
  }
});

test("custom roles ON: keys are enforced in SQL (b017_resolve); they only narrow the native role", async () => {
  await flag(true);
  await customRoles(true);
  const roles: string[] = [];
  try {
    // Manager without stmt.view: payment history 403, lease history allowed.
    roles.push(await assign("manager", MANAGER_KEYS.filter(k => k !== "stmt.view")));
    assert.equal((await outcome("manager", "payment", payment)).error, "42501", "B076-RED-CUSTOM manager without stmt.view");
    assert.equal((await outcome("manager", "lease", lease)).error, null, "manager without stmt.view still reads leases");
    // Manager without props.view: lease history 403, payment history allowed.
    roles.push(await assign("manager", MANAGER_KEYS.filter(k => k !== "props.view")));
    assert.equal((await outcome("manager", "lease", lease)).error, "42501", "B076-RED-CUSTOM manager without props.view");
    assert.equal((await outcome("manager", "payment", payment)).error, null, "manager without props.view still reads payments");
    // Accountant with every grantable key: payment history (accountant projection); lease history still 403.
    roles.push(await assign("accountant", ACCOUNTANT_KEYS));
    const acc = await outcome("accountant", "payment", payment);
    assert.equal(acc.page?.projection, "accountant", "custom accountant keeps the accountant projection");
    assert.equal((await outcome("accountant", "lease", lease)).error, "42501", "B076-RED-CUSTOM custom accountant lease");
    // Maintenance cannot be widened, even by rows written directly into the B-017 tables.
    roles.push(await assign("maintenance", ["tenants.contact", "tickets.update", "props.view", "stmt.view"]));
    for (const kind of ["payment", "lease"])
      assert.equal((await outcome("maintenance", kind, kind === "payment" ? payment : lease)).error, "42501", `B076-RED-CUSTOM maintenance ${kind}`);
  } finally {
    await unassign(roles);
    await customRoles(false);
  }
  assert.equal((await outcome("manager", "payment", payment)).error, null, "native manager after the fixture");
});

test("flags: platform off, org off or brand_v3 off returns NULL; denied roles still 403 first", async () => {
  for (const [platform, org, v3] of [[false, false, true], [false, true, true], [true, false, true], [true, true, false]] as const) {
    await flag(platform, org, v3);
    const got = await outcome("manager", "payment", payment);
    assert.deepEqual(got, { page: null, error: null }, `B076-RED-FLAG platform ${platform} org ${org} v3 ${v3}`);
    assert.equal((await outcome("maintenance", "payment", payment)).error, "42501", "role before flag");
  }
  await flag(true);
});

test("keyset paging: newest first, no overlap, no gap", async () => {
  await flag(true);
  const all = (await call("admin", "payment", payment))!.rows.map(r => r.id);
  const first = (await call("admin", "payment", payment, { limit: 2 }))!;
  assert.deepEqual(first.rows.map(r => r.id), all.slice(0, 2));
  assert.equal(first.next, all[1]);
  const second = (await call("admin", "payment", payment, { limit: 2, after: first.next }))!;
  assert.deepEqual(second.rows.map(r => r.id), all.slice(2, 4));
  const rest = (await call("admin", "payment", payment, { limit: 50, after: second.rows.at(-1)!.id }))!;
  assert.deepEqual([...first.rows, ...second.rows, ...rest.rows].map(r => r.id), all);
});
