// The one rule for an item whose month is already closed or reported (MGT-198-AC4, CoS 2026-12-22). Disposable database, synthetic data.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { closeMonth, generateStatement } from "./domain";
import { asApiRole } from "./esign/line-source-guard.test";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { firstOpenMonth, lockOwnerMonths, previewOpenMonth } from "./owner-open-month";
import { calculateStatement } from "./statement-calculation";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const originalUrl = process.env.DATABASE_URL!;
const admin: Session = { userId: USERS.admin, sessionId: randomUUID(), email: "admin@example.invalid", name: "Synthetic", kind: "staff", role: "admin", orgId: ORG_ID,
  liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client, owner: string, other: string, property: string;

const connect = async () => { const c = new Client({ connectionString: process.env.DATABASE_URL }); await c.connect(); return c; };
/** One transaction as a signed-in person, as tx() runs it. */
async function as<T>(user: string, work: (c: Client) => Promise<T>, begin = "BEGIN") {
  const c = await connect();
  try {
    await c.query(begin);
    await c.query("SELECT set_config('request.jwt.claim.sub',$1,true), set_config('request.jwt.claim.role','authenticated',true)", [user]);
    await asApiRole(c, "authenticated");
    const result = await work(c); await c.query("COMMIT"); return result;
  } finally { await c.end(); }
}
const month = (day: string, contact = owner, currency = "TWD") => as(USERS.admin, (c) => firstOpenMonth(c, { orgId: ORG_ID, ownerContactId: contact, currency, day }));
const report = async (period: string, contact = owner, status = "issued", currency = "TWD") => (await db.query<{ id: string }>(
  `INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,issued_at) VALUES($1,$2,$3,($4||'-01')::date,(($4||'-01')::date+interval '1 month - 1 day')::date,$5,now()) RETURNING id::text`,
  [ORG_ID, contact, currency, period, status])).rows[0].id;
const waiting = async () => {
  for (let i = 0; i < 200; i++) {
    if ((await db.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND (query LIKE '%owner_months%' OR query LIKE '%first_open_month%')")).rowCount) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail("nobody waited for the company's guard row");
};

test.before(async () => {
  clone = await cloneTestDatabase(); process.env.DATABASE_URL = clone.url; db = await connect();
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [admin.sessionId, admin.userId, randomUUID()]);
  const contact = async (name: string) => (await db.query<{ id: string }>("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,$2,true) RETURNING id::text", [ORG_ID, name])).rows[0].id;
  owner = await contact("Synthetic owner"); other = await contact("Synthetic other");
  property = (await db.query<{ id: string }>("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Synthetic home','TW','TWD','Asia/Taipei') RETURNING id::text", [ORG_ID])).rows[0].id;
  await db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2090-01-01')", [ORG_ID, property, owner]);
  await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"billing_previews\":false}'::jsonb WHERE id=$1", [ORG_ID]);
});
test.after(async () => { try { await db?.end(); } finally { try { await clone?.cleanup(); } finally { process.env.DATABASE_URL = originalUrl; } } });

test("the item's own month while it is open; the next one once that owner's report is issued", async () => {
  assert.equal(await month("2098-11-20"), "2098-11");
  const november = await report("2098-11");
  assert.equal(await month("2098-11-20"), "2098-12");
  assert.equal(await month("2098-11-20", other), "2098-11", "another owner's report doesn't move it");
  assert.equal(await month("2098-11-20", owner, "USD"), "2098-11", "nor does a report in another currency");
  await report("2098-12");
  assert.equal(await month("2098-11-20"), "2099-01", "two issued reports in a row");
  assert.equal(await month("2098-10-05"), "2098-10", "an earlier month without a report is still open");
  // Voided and issued again.
  await db.query("UPDATE owner_statements SET status='void' WHERE id=$1", [november]);
  assert.equal(await month("2098-11-20"), "2098-11", "a voided report opens its month");
  await report("2098-11");
  assert.equal(await month("2098-11-20"), "2099-01", "and the new one shuts it again");
});

test("a closed month, and every month before it, is never used", async () => {
  await db.query("INSERT INTO month_closes(org_id,period_month) VALUES($1,'2097-05-01')", [ORG_ID]);
  assert.equal(await month("2097-05-31", other), "2097-06"); assert.equal(await month("2096-12-31", other), "2097-06");
  assert.equal(await month("2097-06-01", other), "2097-06");
  await report("2097-06", other);
  assert.equal(await month("2097-05-31", other), "2097-07", "closed, then reported");
});

test("an item placed while a report is being issued is in that report, or in the next month, never in neither", async () => {
  // The item comes first: the report waits, and then holds it.
  const writer = await connect();
  try {
    await writer.query("BEGIN");
    await writer.query("SELECT set_config('request.jwt.claim.role','service_role',true)");
    assert.equal(await firstOpenMonth(writer, { orgId: ORG_ID, ownerContactId: owner, currency: "TWD", day: "2099-03-10" }), "2099-03");
    const issuing = generateStatement(admin, { ownerContactId: owner, month: "2099-03" });
    await waiting();
    await writer.query("INSERT INTO expenses(org_id,property_id,category,description,amount_minor,currency,incurred_on,paid_by,bill_to,status) VALUES($1,$2,'other','Synthetic item',700,'TWD','2099-03-10','manager_firm','owner','approved')", [ORG_ID, property]);
    await writer.query("COMMIT");
    const { statementId } = await issuing;
    assert.equal((await db.query("SELECT 1 FROM owner_statement_lines l JOIN expenses e ON e.id=l.expense_id WHERE l.statement_id=$1 AND e.description='Synthetic item'", [statementId])).rowCount, 1);
  } finally { await writer.end(); }
  // The report comes first: the item waits, and gets the next month.
  const issuer = await connect();
  try {
    await issuer.query("BEGIN");
    await issuer.query("SELECT set_config('request.jwt.claim.role','service_role',true)");
    await lockOwnerMonths(issuer, ORG_ID);
    const placing = month("2099-04-10");
    await waiting();
    await issuer.query("INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,issued_at) VALUES($1,$2,'TWD','2099-04-01','2099-04-30','issued',now())", [ORG_ID, owner]);
    await issuer.query("COMMIT");
    assert.equal(await placing, "2099-05");
  } finally { await issuer.end(); }
});

test("a report calculated on an older snapshot is refused instead of missing the item", async () => {
  await assert.rejects(as(USERS.admin, async (c) => {
    await c.query("SELECT count(*) FROM public.expenses");
    assert.equal(await month("2099-07-10"), "2099-07");
    await lockOwnerMonths(c, ORG_ID);
  }, "BEGIN ISOLATION LEVEL SERIALIZABLE"), { code: "40001" });
});

test("two reports with a preview at the same time are both issued; a real change since the preview still stops one", async () => {
  const second = (await db.query<{ id: string }>("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Synthetic second','TW','TWD','Asia/Taipei') RETURNING id::text", [ORG_ID])).rows[0].id;
  await db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2090-01-01')", [ORG_ID, second, other]);
  const preview = (ownerContactId: string, period: string) => as(USERS.admin, async (c) => (await calculateStatement(c, ORG_ID, ownerContactId, period)).fingerprint);
  const holder = await connect();
  try {
    const [first, last] = [await preview(owner, "2099-09"), await preview(other, "2099-09")];
    await holder.query("BEGIN");
    await holder.query("SELECT set_config('request.jwt.claim.role','service_role',true)");
    await lockOwnerMonths(holder, ORG_ID);
    // Both take their snapshot and wait, so at least one of them has to calculate again.
    const both = Promise.all([generateStatement(admin, { ownerContactId: owner, month: "2099-09", previewFingerprint: first }),
      generateStatement(admin, { ownerContactId: other, month: "2099-09", previewFingerprint: last })]);
    await waiting();
    await holder.query("COMMIT");
    assert.equal(new Set((await both).map((row) => row.statementId)).size, 2);
    const stale = await preview(other, "2099-10");
    await holder.query("BEGIN");
    await holder.query("SELECT set_config('request.jwt.claim.role','service_role',true)");
    await lockOwnerMonths(holder, ORG_ID);
    const refused = assert.rejects(generateStatement(admin, { ownerContactId: other, month: "2099-10", previewFingerprint: stale }), { key: "errors.statementPreviewChanged" });
    await waiting();
    await holder.query("INSERT INTO expenses(org_id,property_id,category,description,amount_minor,currency,incurred_on,paid_by,bill_to,status) VALUES($1,$2,'other','Late',500,'TWD','2099-10-10','manager_firm','owner','approved')", [ORG_ID, second]);
    await holder.query("COMMIT");
    await refused;
  } finally { await holder.end(); }
});

test("closing a month takes the same lock, and a holder that never lets go ends the wait", async () => {
  const holder = await connect();
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT set_config('request.jwt.claim.role','service_role',true)");
    await lockOwnerMonths(holder, ORG_ID);
    const closing = closeMonth(admin, "2097-07", "Synthetic").then(() => "", (error: { cause?: { code?: string } }) => error.cause?.code ?? "other");
    await waiting();
    assert.equal(await closing, "55P03", "still held: the closing gives up after five seconds");
    await assert.rejects(generateStatement(admin, { ownerContactId: owner, month: "2099-11" }), { key: "errors.monthCloseRetry" });
    await holder.query("ROLLBACK");
  } finally { await holder.end(); }
  assert.equal((await db.query("SELECT 1 FROM month_closes WHERE org_id=$1 AND period_month='2097-07-01'", [ORG_ID])).rowCount, 0);
});

test("a page can ask without a lock and in a read-only transaction", async () => {
  const day = "2098-11-20", item = { orgId: ORG_ID, ownerContactId: owner, currency: "TWD", day };
  const guards = "SELECT seq::text FROM app.owner_month_guards WHERE org_id=$1", before = (await db.query(guards, [ORG_ID])).rows;
  assert.equal(await as(USERS.admin, (c) => previewOpenMonth(c, item), "BEGIN READ ONLY"), "2099-01");
  assert.deepEqual((await db.query(guards, [ORG_ID])).rows, before, "nothing stored");
  assert.equal(await month(day), "2099-01", "and saving gives the same month");
  await assert.rejects(as(USERS.tenant, (c) => previewOpenMonth(c, item)), { code: "42501" });
});

test("only the company's own staff, and only through the two functions", async () => {
  const input = { orgId: ORG_ID, ownerContactId: owner, currency: "TWD", day: "2099-08-01" };
  await assert.rejects(as(USERS.tenant, (c) => firstOpenMonth(c, input)), { code: "42501" });
  await assert.rejects(as(USERS.admin, (c) => firstOpenMonth(c, { ...input, orgId: ORG2_ID })), { code: "42501" });
  await assert.rejects(as(USERS.admin, (c) => firstOpenMonth(c, { ...input, ownerContactId: randomUUID() })), { code: "22023" });
  for (const currency of ["twd", "TWD ", "XXX"]) await assert.rejects(as(USERS.admin, (c) => firstOpenMonth(c, { ...input, currency })), { code: "22023" });
  await assert.rejects(as(USERS.admin, (c) => c.query("SELECT 1 FROM app.owner_month_guards")), { code: "42501" });
  const rights = (await db.query(`SELECT p.proname, p.prosecdef, p.proconfig, pg_get_userbyid(p.proowner)=pg_get_userbyid(c.relowner) AS same_owner,
      has_function_privilege('anon',p.oid,'EXECUTE') AS anon, has_function_privilege('authenticated',p.oid,'EXECUTE') AS staff
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace CROSS JOIN pg_class c
   WHERE n.nspname='app' AND p.proname IN ('lock_owner_months','first_open_month','preview_open_month') AND c.oid='public.leases'::regclass ORDER BY 1`)).rows;
  assert.deepEqual(rights, ["first_open_month", "lock_owner_months", "preview_open_month"].map((proname) => ({ proname, prosecdef: true, proconfig: ["search_path=pg_catalog, pg_temp", ...(proname === "lock_owner_months" ? ["lock_timeout=5s"] : [])], same_owner: true, anon: false, staff: true })));
});
