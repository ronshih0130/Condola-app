// MGT-197 against a disposable clone: choosing an owner's fee, from which report it counts, and the refusal without one.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { query } from "./db";
import { generateStatement } from "./domain";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { readOwnerFee, saveOwnerFee } from "./owner-fee";
import { addMonth } from "./owner-fee-rules";
import { statementRoster } from "./queries";
import { statementPreview } from "./statement-preview";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const originalUrl = process.env.DATABASE_URL!;
const admin: Session = { userId: USERS.admin, sessionId: randomUUID(), email: "admin@example.invalid", name: "Synthetic", kind: "staff", role: "admin", orgId: ORG_ID,
  liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let owner: string, property: string, thisMonth: string;
const insert = async (sql: string, values: unknown[]) => (await query<{ id: string }>(`${sql} RETURNING id::text`, values)).rows[0].id;
const ready = async (session = admin, id = owner) => { const read = await readOwnerFee(session, id); assert.equal(read.state, "ready"); return read.state === "ready" ? read.view : assert.fail(); };
const ruleOf = async (month: string) => { const preview = await statementPreview(admin, owner, month); assert.ok(preview); return preview; };
const issue = async (month: string) => generateStatement(admin, { ownerContactId: owner, month, previewFingerprint: (await ruleOf(month)).fingerprint });
const rows = async () => (await query("SELECT count(*)::int AS n FROM management_agreements WHERE owner_contact_id=$1", [owner])).rows[0].n;

test.before(async () => {
  clone = await cloneTestDatabase(); process.env.DATABASE_URL = clone.url;
  await query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [admin.sessionId, admin.userId, randomUUID()]);
  await query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true,"billing_previews":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  await query(`INSERT INTO platform_settings(key,value) VALUES('billing_previews',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT (key) DO UPDATE SET value=excluded.value`, [ORG_ID]);
  owner = await insert("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Synthetic owner',true)", [ORG_ID]);
  property = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Synthetic home','TW','TWD','Asia/Taipei')", [ORG_ID]);
  await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, property, owner]);
  thisMonth = (await query<{ m: string }>("SELECT to_char(now() AT TIME ZONE timezone,'YYYY-MM') AS m FROM organizations WHERE id=$1", [ORG_ID])).rows[0].m;
});
test.after(async () => { try { await clone?.cleanup(); } finally { process.env.DATABASE_URL = originalUrl; } });

test("AC1/AC5/AC7: without a choice the report is refused and nothing is stored; the list has no rule", async () => {
  const month = addMonth(thisMonth, -2);
  assert.deepEqual((({ setting, months, canEdit }) => ({ setting, months, canEdit }))(await ready()), { setting: null, months: null, canEdit: true });
  await assert.rejects(issue(month), { key: "errors.ownerFeeMissing" });
  assert.equal((await query("SELECT 1 FROM owner_statements WHERE owner_contact_id=$1", [owner])).rowCount, 0);
  const row = (await statementRoster(admin, month)).find((item) => item.owner_id === owner);
  assert.ok(row && !row.unavailable); assert.equal(row.fee_rule, null);
});

test("AC3: only an administrator of the company saves; managers and accountants read", async () => {
  for (const [role, userId] of [["manager", USERS.manager], ["accountant", USERS.accountant]] as const) {
    const staff: Session = { ...admin, role, userId };
    assert.equal((await ready(staff)).canEdit, false);
    await assert.rejects(saveOwnerFee(staff, { ownerId: owner, kind: "none" }), { key: "errors.forbidden" });
  }
  const foreign = await insert("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Foreign owner',true)", [ORG2_ID]);
  assert.deepEqual(await readOwnerFee(admin, foreign), { state: "missing" });
  await assert.rejects(saveOwnerFee(admin, { ownerId: foreign, kind: "none" }), { key: "errors.notFound" });
  assert.equal(await rows(), 0);
});

test("AC2/AC4: before the first report a choice or its correction counts for every month", async () => {
  assert.deepEqual(await saveOwnerFee(admin, { ownerId: owner, kind: "" }), { ok: false, reason: "choose" });
  assert.deepEqual(await saveOwnerFee(admin, { ownerId: owner, kind: "percent", percent: "0" }), { ok: false, reason: "percent" });
  assert.deepEqual(await saveOwnerFee(admin, { ownerId: owner, kind: "percent", percent: "1" }), { ok: true });
  assert.deepEqual(await saveOwnerFee(admin, { ownerId: owner, kind: "percent", percent: "10" }), { ok: true });
  assert.equal(await rows(), 1);
  for (const month of [addMonth(thisMonth, -8), addMonth(thisMonth, -2), thisMonth]) assert.equal((await ruleOf(month)).rule?.percent_bp, 1000, month);
  assert.equal((await ready()).setting?.percent, "10");
  // A second property changes nothing: the setting belongs to the owner.
  const second = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Synthetic second','TW','TWD','Asia/Taipei')", [ORG_ID]);
  await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, second, owner]);
  assert.equal((await ruleOf(thisMonth)).rule?.percent_bp, 1000);
});

test("AC4: after a report was issued with it, a change starts with a month after that report", async () => {
  const issuedMonth = addMonth(thisMonth, -1), next = addMonth(thisMonth);
  const { statementId } = await issue(issuedMonth);
  const stored = async () => (await query("SELECT fee_rule_snapshot, management_fee_minor::text, closing_balance_minor::text FROM owner_statements WHERE id=$1", [statementId])).rows[0];
  const before = await stored();
  assert.deepEqual((await ready()).months, [thisMonth, next]);
  for (const month of [issuedMonth, addMonth(next), "", undefined]) {
    assert.deepEqual(await saveOwnerFee(admin, { ownerId: owner, kind: "fixed", amount: "1,000", month }), { ok: false, reason: "month" }, String(month));
  }
  assert.deepEqual(await saveOwnerFee(admin, { ownerId: owner, kind: "fixed", amount: "1,000", month: next }), { ok: true });
  assert.equal((await ruleOf(thisMonth)).rule?.percent_bp, 1000, "this month keeps the old setting");
  assert.equal((await ruleOf(next)).rule?.kind, "fixed");
  assert.deepEqual((({ setting, startsLater }) => ({ amount: setting?.amount, startsLater }))(await ready()), { amount: "1,000", startsLater: next });
  // The correction for the month that isn't issued yet replaces what was planned after it.
  assert.deepEqual(await saveOwnerFee(admin, { ownerId: owner, kind: "none", month: thisMonth }), { ok: true });
  assert.equal((await ruleOf(thisMonth)).rule?.fixed_amount_minor, "0"); assert.equal((await ruleOf(next)).rule?.fixed_amount_minor, "0");
  assert.equal((await ruleOf(issuedMonth)).rule?.percent_bp, 1000);
  assert.equal((await ready()).setting?.kind, "none"); assert.equal((await ready()).startsLater, null);
  assert.deepEqual(await stored(), before, "the issued report didn't change");
  assert.ok((await issue(thisMonth)).statementId, "「不收管理費」 is a choice, so the report can be made");
});
