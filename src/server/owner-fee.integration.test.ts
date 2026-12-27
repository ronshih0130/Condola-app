// MGT-197 against a disposable clone: choosing an owner's fee, from which report it counts, and the refusal without one.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { governCustomRole } from "./b017-custom-role-governance";
import { query } from "./db";
import { createProperty, generateStatement } from "./domain";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { readOwnerFee, saveOwnerFee } from "./owner-fee";
import { addMonth } from "./owner-fee-rules";
import { recordStatementVersion } from "./owner-net-ledger";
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

const flags = (values: Record<string, boolean>) => query("UPDATE organizations SET feature_flags=feature_flags||$2::jsonb WHERE id=$1", [ORG_ID, JSON.stringify(values)]);
/** An owner of one property, by itself in every test below. */
async function ownerOf(currency = "TWD", from = "2020-01-01") {
  const id = await insert("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Synthetic other owner',true)", [ORG_ID]);
  return { id, property: await give(id, currency, from) };
}
async function give(ownerId: string, currency: string, from: string, to: string | null = null) {
  const id = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,$3,$4,$5)",
    [ORG_ID, `Synthetic ${randomUUID()}`, currency === "TWD" ? "TW" : "US", currency, currency === "TWD" ? "Asia/Taipei" : "America/Los_Angeles"]);
  await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from,effective_to) VALUES($1,$2,$3,$4,$5)", [ORG_ID, id, ownerId, from, to]);
  return id;
}
/** Confirmed rent the company received on the 10th. */
async function rent(propertyId: string, month: string, minor: number, currency = "TWD") {
  const unit = await insert("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,$3)", [ORG_ID, propertyId, randomUUID()]);
  const lease = await insert("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,start_date,currency,rent_amount_minor,due_day) VALUES($1,$2,$3,$3,'active','2020-01-01',$4,$5,1)", [ORG_ID, propertyId, unit, currency, minor]);
  const invoice = await insert(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status) VALUES($1,$2,$3,$4,$5,$6,$7,'open')`,
    [ORG_ID, propertyId, lease, randomUUID(), currency, `${month}-05`, `${month}-01`]);
  await query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',1,$3::numeric,$3::bigint)", [ORG_ID, invoice, minor]);
  const payment = await insert(`INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,status,source,submitted_by,confirmed_by,confirmed_at)
    VALUES($1,$2,$3,$4,$5,$6,'bank_transfer','confirmed','manager_entry',$7,$7,now())`, [ORG_ID, propertyId, lease, currency, minor, `${month}-10`, USERS.admin]);
  await query("INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor,created_by) VALUES($1,$2,$3,$4,$5)", [ORG_ID, payment, invoice, minor, USERS.admin]);
}
const agree = async (ownerId: string, rule: { kind: "percent" | "fixed"; value: number; currency?: string }, from: string, propertyId: string | null = null) => {
  const id = await insert(`INSERT INTO fee_rules(org_id,name,purpose,kind,currency,percent_bp,fixed_amount_minor) VALUES($1,$2,'management_fee',$3::fee_rule_kind,$4,$5,$6)`,
    [ORG_ID, `Synthetic ${rule.kind} ${rule.value}`, rule.kind, rule.currency ?? "TWD", rule.kind === "percent" ? rule.value : null, rule.kind === "fixed" ? rule.value : null]);
  await query("INSERT INTO management_agreements(org_id,owner_contact_id,property_id,fee_rule_id,effective_from) VALUES($1,$2,$3,$4,$5)", [ORG_ID, ownerId, propertyId, id, from]);
};
const preview = async (ownerId: string, month: string) => { const read = await statementPreview(admin, ownerId, month); assert.ok(read); return read; };
const issueFor = async (ownerId: string, month: string) => (await generateStatement(admin, { ownerContactId: ownerId, month, previewFingerprint: (await preview(ownerId, month)).fingerprint })).statementId;
const listed = async (ownerId: string, month: string) => { const row = (await statementRoster(admin, month)).find((item) => item.owner_id === ownerId); assert.ok(row && !row.unavailable); return row.fee_rule; };

test("AC4: a correction keeps the fee of the report it corrects, none included, whatever was set later", async () => {
  await query(`INSERT INTO platform_settings(key,value) VALUES('owner_net_ledger',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT (key) DO UPDATE SET value=excluded.value`, [ORG_ID]);
  await flags({ owner_net_ledger: true });
  const month = addMonth(thisMonth, -2);
  const correct = async (statementId: string, previewFingerprint?: string) => {
    const result = await recordStatementVersion(admin, { statementId, requestId: randomUUID(), reason: "Synthetic", previewFingerprint });
    assert.equal(result.state, "recorded");
    const detail = (await query<{ fee: string; name: string | null }>(`SELECT v.snapshot->>'management_fee_minor' AS fee, d.detail#>>'{fee_rule,name}' AS name
      FROM app.b014_statement_versions v JOIN app.owner_statement_details d ON d.version_id=v.id WHERE v.id=$1`, [result.state === "recorded" ? result.versionId : null])).rows[0];
    return [detail.fee, detail.name];
  };
  // Issued under 2.0 with no rule at all.
  const none = await ownerOf(); await rent(none.property, month, 3000000);
  await flags({ brand_v3: false });
  const bare = await issueFor(none.id, month).finally(() => flags({ brand_v3: true }));
  assert.deepEqual(await saveOwnerFee(admin, { ownerId: none.id, kind: "percent", percent: "10" }), { ok: true });
  assert.equal((await preview(none.id, month)).fee, BigInt(300000), "the setting itself covers that month");
  assert.deepEqual(await correct(bare), ["0", null]);
  // Issued with 10%, and the rule in force for that month is another one by now.
  const ten = await ownerOf(); await rent(ten.property, month, 3000000);
  await agree(ten.id, { kind: "percent", value: 1000 }, "2020-01-01");
  const issued = await issueFor(ten.id, month);
  assert.deepEqual(await correct(issued, (await preview(ten.id, month)).fingerprint), ["300000", "Synthetic percent 1000"], "an unchanged rule still matches its preview");
  await query("DELETE FROM management_agreements WHERE owner_contact_id=$1", [ten.id]);
  assert.deepEqual(await correct(issued), ["300000", "Synthetic percent 1000"], "no rule in force");
  await agree(ten.id, { kind: "fixed", value: 500 }, "2020-01-01");
  assert.deepEqual(await correct(issued), ["300000", "Synthetic percent 1000"], "another rule in force");
  // 「不收管理費」 stays free.
  const free = await ownerOf(); await rent(free.property, month, 3000000);
  assert.deepEqual(await saveOwnerFee(admin, { ownerId: free.id, kind: "none" }), { ok: true });
  const zero = await issueFor(free.id, month);
  await query("DELETE FROM management_agreements WHERE owner_contact_id=$1", [free.id]);
  await agree(free.id, { kind: "percent", value: 1000 }, "2020-01-01");
  assert.deepEqual(await correct(zero), ["0", "不收管理費"]);
});

test("AC1: a new property links the company's first rule under 2.0 as before, and nothing under 3.0", async () => {
  const create = async (name: string) => {
    const { propertyId } = await createProperty(admin, { name, city: "台北市", district: "大安區", street: "測試路1號", currency: "TWD", ownerMode: owner, ownerName: "", ownerEmail: "", ownerPhone: "",
      canViewTenantPhone: false, unitLabel: "1F", floor: "1", rentalMode: "by_room", rooms: [{ label: "A", roomType: "suite", baseRentMajor: 10000 }] });
    return (await query<{ rule: string; owner: string }>("SELECT fee_rule_id::text AS rule, owner_contact_id::text AS owner FROM management_agreements WHERE property_id=$1", [propertyId])).rows;
  };
  await query("DELETE FROM management_agreements WHERE owner_contact_id=$1", [owner]);
  const first = (await query<{ id: string }>("SELECT id::text FROM fee_rules WHERE org_id=$1 AND purpose='management_fee' AND currency='TWD' AND archived_at IS NULL ORDER BY created_at LIMIT 1", [ORG_ID])).rows[0].id;
  await flags({ brand_v3: false });
  try { assert.deepEqual(await create("Synthetic 2.0 home"), [{ rule: first, owner }]); } finally { await flags({ brand_v3: true }); }
  await query("DELETE FROM management_agreements WHERE owner_contact_id=$1", [owner]);
  assert.deepEqual(await create("Synthetic 3.0 home"), []);
  // A fee chosen for one owner is never the company's first rule, also when 3.0 is switched off again.
  const others = (await query<{ id: string }>("UPDATE fee_rules SET archived_at=now() WHERE org_id=$1 AND archived_at IS NULL RETURNING id::text", [ORG_ID])).rows.map((row) => row.id);
  const { id } = await ownerOf();
  assert.deepEqual(await saveOwnerFee(admin, { ownerId: id, kind: "percent", percent: "9" }), { ok: true });
  assert.equal((await preview(id, thisMonth)).rule?.percent_bp, 900);
  await flags({ brand_v3: false });
  try { assert.deepEqual(await create("Synthetic home after 3.0"), []); }
  finally { await flags({ brand_v3: true }); await query("UPDATE fee_rules SET archived_at=NULL WHERE id=ANY($1::uuid[])", [others]); }
});

test("AC3: with custom roles on, an administrator without an assigned one still sets the fee; one with a role doesn't", async () => {
  const second: Session = { ...admin, userId: randomUUID(), sessionId: randomUUID() };
  await query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [second.userId, `${second.userId}@example.test`]);
  await query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [second.sessionId, second.userId, randomUUID()]);
  const memberId = await insert("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active')", [ORG_ID, second.userId]);
  const { id } = await ownerOf(), allow = process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
  process.env.CUSTOM_ROLES_ORG_ALLOWLIST = JSON.stringify([ORG_ID]);
  try {
    await query(`INSERT INTO platform_settings(key,value) VALUES('custom_roles',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
      ON CONFLICT (key) DO UPDATE SET value=excluded.value`, [ORG_ID]);
    await flags({ custom_roles: true });
    for (const native of [admin, second]) assert.equal((await ready(native, id)).canEdit, true);
    assert.deepEqual(await saveOwnerFee(admin, { ownerId: id, kind: "none" }), { ok: true });
    const { roleId } = await governCustomRole(admin, { operation: "create", grants: ["stmt.view", "settings.edit"], requestId: randomUUID() });
    await governCustomRole(admin, { operation: "assign", roleId: roleId!, memberId, requestId: randomUUID() });
    await query("UPDATE auth_sessions SET revoked_at=NULL WHERE id=$1", [second.sessionId]);
    assert.equal((await ready(second, id)).canEdit, false);
    await assert.rejects(saveOwnerFee(second, { ownerId: id, kind: "percent", percent: "10" }), { key: "errors.forbidden" });
    assert.equal((await ready(admin, id)).setting?.kind, "none");
  } finally {
    await flags({ custom_roles: false });
    await query("UPDATE platform_settings SET value='{\"enabled\":false,\"allowed_org_ids\":[]}'::jsonb WHERE key='custom_roles'");
    if (allow === undefined) delete process.env.CUSTOM_ROLES_ORG_ALLOWLIST; else process.env.CUSTOM_ROLES_ORG_ALLOWLIST = allow;
  }
});

test("AC7: a rule for a property the owner no longer has counts nowhere: list, settings page and report agree", async () => {
  const { id } = await ownerOf(), sold = await give(id, "TWD", "2020-01-01", `${addMonth(thisMonth, -3)}-15`);
  await agree(id, { kind: "percent", value: 800 }, "2020-01-01", sold);
  for (const [month, name] of [[addMonth(thisMonth, -3), "Synthetic percent 800"], [thisMonth, null]] as const) {
    assert.equal((await preview(id, month)).rule?.name ?? null, name, month); assert.equal(await listed(id, month), name, month);
  }
  assert.equal((await ready(admin, id)).setting, null);
});

test("AC4/AC5: an earlier month without a rule can be chosen; it fills only the gap", async () => {
  const start = addMonth(thisMonth, -5), legacy = addMonth(thisMonth, -2), issuedMonth = addMonth(thisMonth, -1);
  const { id } = await ownerOf("TWD", `${start}-20`);
  await agree(id, { kind: "percent", value: 800 }, `${legacy}-15`);
  await issueFor(id, issuedMonth);
  await assert.rejects(issueFor(id, start), { key: "errors.ownerFeeMissing" });
  const gap = [start, addMonth(start), addMonth(start, 2)];
  assert.deepEqual((await ready(admin, id)).months, [...gap, thisMonth, addMonth(thisMonth)], "not before the owner had a property, and not the month that has a rule");
  for (const month of [addMonth(start, -1), legacy, issuedMonth]) assert.deepEqual(await saveOwnerFee(admin, { ownerId: id, kind: "none", month }), { ok: false, reason: "month" }, month);
  assert.deepEqual(await saveOwnerFee(admin, { ownerId: id, kind: "percent", percent: "5", month: gap[1] }), { ok: true });
  const bp = async (month: string) => (await preview(id, month)).rule?.percent_bp;
  assert.deepEqual([await bp(gap[0]), await bp(gap[1]), await bp(gap[2]), await bp(legacy), await bp(issuedMonth), await bp(addMonth(thisMonth))], [undefined, 500, 500, 800, 800, 800]);
  assert.equal((await ready(admin, id)).setting?.percent, "8");
  assert.ok(await issueFor(id, gap[1]));
  assert.deepEqual((await ready(admin, id)).months, [gap[0], thisMonth, addMonth(thisMonth)], "a report uses it now");
});

test("AC4: a mistyped fee for an earlier month can be corrected until a report uses it", async () => {
  const [first, second, third, issuedMonth] = [-4, -3, -2, -1].map((by) => addMonth(thisMonth, by)), later = [thisMonth, addMonth(thisMonth)];
  const { id } = await ownerOf("TWD", `${first}-01`);
  await agree(id, { kind: "percent", value: 1000 }, `${issuedMonth}-01`);
  const statementId = await issueFor(id, issuedMonth);
  const bp = async () => { const out = []; for (const month of [first, second, third, issuedMonth, thisMonth]) out.push((await preview(id, month)).rule?.percent_bp); return out; };
  const stored = async () => (await query("SELECT count(*)::int AS n FROM management_agreements WHERE owner_contact_id=$1", [id])).rows[0].n;
  const set = (percent: string, month: string) => saveOwnerFee(admin, { ownerId: id, kind: "percent", percent, month });
  assert.deepEqual(await set("1", first), { ok: true });
  assert.deepEqual(await bp(), [100, 100, 100, 1000, 1000]);
  assert.deepEqual((({ months, lastMonth }) => ({ months, lastMonth }))(await ready(admin, id)),
    { months: [first, second, third, ...later], lastMonth: { [first]: third, [second]: third, [third]: third } }, "still offered, and each stops before the next rule");
  assert.deepEqual(await set("10", first), { ok: true });
  assert.deepEqual(await bp(), [1000, 1000, 1000, 1000, 1000]); assert.equal(await stored(), 2, "the mistyped row is gone");
  // From a month in the middle: what comes before keeps its fee.
  assert.deepEqual(await set("5", second), { ok: true });
  assert.deepEqual(await bp(), [1000, 500, 500, 1000, 1000]);
  assert.deepEqual((await ready(admin, id)).lastMonth, { [first]: first, [second]: third, [third]: third });
  await issueFor(id, second);
  assert.deepEqual((await ready(admin, id)).months, [first, ...later]);
  for (const month of [second, third, issuedMonth]) assert.deepEqual(await set("7", month), { ok: false, reason: "month" }, month);
  assert.deepEqual(await set("8", first), { ok: true });
  assert.deepEqual(await bp(), [800, 500, 500, 1000, 1000]);
  assert.equal((await query("SELECT fee_rule_snapshot->>'percent_bp' AS bp FROM owner_statements WHERE id=$1", [statementId])).rows[0].bp, "1000");
});

test("AC2/AC5: a fixed amount counts only in its own currency; a report in another one is refused, not converted", async () => {
  const id = await insert("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Synthetic later owner',true)", [ORG_ID]);
  assert.deepEqual(await saveOwnerFee(admin, { ownerId: id, kind: "fixed", amount: "1,000" }), { ok: true });
  const home = await give(id, "USD", "2020-01-01"); await rent(home, thisMonth, 500000, "USD");
  await assert.rejects(issueFor(id, thisMonth), { key: "errors.ownerFeeMissing" });
  assert.equal((await query("SELECT 1 FROM owner_statements WHERE owner_contact_id=$1", [id])).rowCount, 0);
  assert.equal((await preview(id, thisMonth)).fee, BigInt(0)); assert.equal(await listed(id, thisMonth), null);
  const view = await ready(admin, id);
  assert.deepEqual([view.currency.trim(), view.setting], ["USD", null], "TWD 1,000 is never shown as USD 1,000");
  assert.deepEqual(await saveOwnerFee(admin, { ownerId: id, kind: "none" }), { ok: true });
  assert.equal(await listed(id, thisMonth), "不收管理費");
  assert.deepEqual(await saveOwnerFee(admin, { ownerId: id, kind: "fixed", amount: "30" }), { ok: true });
  assert.equal((await preview(id, thisMonth)).fee, BigInt(3000));
});

test("MGT-197-AC2/AC4: both parts apply once across homes and each can change independently", async () => {
  const { id, property } = await ownerOf(), second = await give(id, "TWD", "2020-01-01");
  const set = (percent: string, amount: string, month?: string) => saveOwnerFee(admin, { ownerId: id, kind: "both", percent, amount, month });
  assert.deepEqual(await set("101", "1.01"), { ok: false, reason: "percent", fields: ["percent", "amount"] });
  assert.equal((await ready(admin, id)).setting, null);
  await rent(property, thisMonth, 600000);
  await rent(second, thisMonth, 650000);
  assert.deepEqual(await set("7.5", "1500"), { ok: true });
  const label = "租金百分比 7.5%，加固定金額 TWD 1,500";
  assert.deepEqual((await ready(admin, id)).setting, { kind: "both", percent: "7.5", amount: "1,500", label });
  assert.equal(await listed(id, thisMonth), label);
  const terms = async (month: string) => {
    const { rule } = await preview(id, month);
    return [rule?.kind, rule?.hybrid_mode, rule?.percent_bp, rule?.fixed_amount_minor];
  };
  const initial = ["hybrid", "fixed_plus_percent", 750, "150000"];
  assert.deepEqual(await terms(thisMonth), initial);
  assert.equal((await preview(id, thisMonth)).fee, BigInt(243800));
  await issueFor(id, thisMonth);
  const next = addMonth(thisMonth);
  assert.deepEqual(await set("7.50", "1,500", next), { ok: true });
  assert.deepEqual(await terms(next), initial, "the same fee again");
  assert.deepEqual(await set("8", "1500", next), { ok: true });
  assert.deepEqual(await terms(next), ["hybrid", "fixed_plus_percent", 800, "150000"]);
  assert.equal((await ready(admin, id)).startsLater, next);
  assert.deepEqual(await set("8", "1600", next), { ok: true });
  assert.deepEqual(await terms(next), ["hybrid", "fixed_plus_percent", 800, "160000"]);
  assert.deepEqual(await set("7.5", "1600", next), { ok: true });
  assert.equal((await ready(admin, id)).startsLater, next);
  assert.deepEqual(await terms(thisMonth), initial);
  assert.equal(await listed(id, thisMonth), label);
});

test("MGT-197-AC3: a combined rule stays within the company, role and currency", async () => {
  const ownerId = await insert("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Synthetic owner',true)", [ORG_ID]);
  const foreign = await insert("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Synthetic other',true)", [ORG2_ID]);
  const input = { ownerId, kind: "both", percent: "7.5", amount: "1500" };
  await assert.rejects(saveOwnerFee({ ...admin, role: "manager", userId: USERS.manager }, input), { key: "errors.forbidden" });
  await assert.rejects(saveOwnerFee(admin, { ...input, ownerId: foreign }), { key: "errors.notFound" });
  assert.deepEqual(await saveOwnerFee(admin, input), { ok: true });
  const tenant: Session = { ...admin, kind: "tenant", role: null, userId: randomUUID(), sessionId: randomUUID() };
  await assert.rejects(readOwnerFee(tenant, ownerId), { key: "errors.forbidden" });
  await assert.rejects(saveOwnerFee(tenant, input), { key: "errors.forbidden" });
  await give(ownerId, "USD", "2020-01-01");
  assert.equal((await ready(admin, ownerId)).setting, null);
  assert.equal(await listed(ownerId, thisMonth), null);
  assert.equal((await preview(ownerId, thisMonth)).rule, null);
  await assert.rejects(issueFor(ownerId, thisMonth), { key: "errors.ownerFeeMissing" });
});

test("MGT-197-AC1: other hybrid modes are named and never selected as both", async () => {
  for (const mode of ["greater_of", "percent_with_minimum"]) {
    const { id } = await ownerOf(), label = "Synthetic " + mode;
    const rule = await insert(`INSERT INTO fee_rules(org_id,name,purpose,kind,hybrid_mode,currency,percent_bp,fixed_amount_minor,minimum_minor)
      VALUES($1,$2,'management_fee','hybrid',$3,'TWD',750,150000,100000)`, [ORG_ID, label, mode]);
    await query("INSERT INTO management_agreements(org_id,owner_contact_id,fee_rule_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, id, rule]);
    assert.deepEqual((await ready(admin, id)).setting, { kind: null, percent: "", amount: "", label });
    assert.equal(await listed(id, thisMonth), label);
  }
});

test("MGT-197-AC4 / MGT-213-AC5: an empty month's open amount does not carry into the next fee", async () => {
  const { id, property } = await ownerOf();
  assert.deepEqual(await saveOwnerFee(admin, { ownerId: id, kind: "both", percent: "7.5", amount: "1500" }), { ok: true });
  const last = addMonth(thisMonth, -1);
  assert.deepEqual((await preview(id, last)).feeOffset, { assessed: BigInt(150000), applied: BigInt(0), open: BigInt(150000) });
  await issueFor(id, last);
  await rent(property, thisMonth, 1250000);
  assert.equal((await preview(id, thisMonth)).fee, BigInt(243800));
});

test("MGT-243: 5% and 500 for two homes with 11,250 of rent: 562.5 + 500 is 1,063, the fixed part once", async () => {
  const { id, property } = await ownerOf(), second = await give(id, "TWD", "2020-01-01");
  assert.deepEqual(await saveOwnerFee(admin, { ownerId: id, kind: "both", percent: "5", amount: "500" }), { ok: true });
  await rent(property, thisMonth, 600000);
  await rent(second, thisMonth, 525000);
  const { fee, feeOffset } = await preview(id, thisMonth);
  assert.equal(fee, BigInt(106300));
  assert.deepEqual(feeOffset, { assessed: BigInt(106300), applied: BigInt(106300), open: BigInt(0) });
});
