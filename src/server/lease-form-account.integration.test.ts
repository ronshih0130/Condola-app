// With the payment account settings the lease form names the bank of the account that the lease's bills show, or none.
// Without them it reads what it read before. On a disposable clone, made-up accounts only.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { query } from "./db";
import { ORG_ID, USERS } from "./ids";
import { leasePdfForSession } from "./pdf-download";
import { leasePdfSource } from "./queries";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const originalUrl = process.env.DATABASE_URL!;
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
const insert = async (sql: string, values: unknown[]) => (await query<{ id: string }>(`${sql} RETURNING id::text`, values)).rows[0].id;
const person = (userId: string, kind: "staff" | "tenant", role: "admin" | "manager" | "accountant" | null): Session => ({ userId, sessionId: randomUUID(), email: "someone@example.invalid", name: "Synthetic",
  kind, role, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null });
const staff = [person(USERS.admin, "staff", "admin"), person(USERS.manager, "staff", "manager"), person(USERS.accountant, "staff", "accountant")];
const tenant = person(USERS.tenant, "tenant", null);

test.before(async () => {
  clone = await cloneTestDatabase(); process.env.DATABASE_URL = clone.url;
  for (const { sessionId, userId } of [...staff, tenant]) await query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [sessionId, userId, randomUUID()]);
  await query("UPDATE bank_accounts SET is_default_payee=false WHERE org_id=$1 AND is_default_payee", [ORG_ID]);
});
test.after(async () => { try { await clone?.cleanup(); } finally { process.env.DATABASE_URL = originalUrl; } });

/** The payment account settings, and an owner's own account as the payee. */
async function switches(settings: boolean, ownerAccounts = settings) {
  for (const [key, on] of [["payee_details", settings], ["mgt176_payee_s1", ownerAccounts]] as const) {
    await query(`INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',$3::boolean,'allowed_org_ids',jsonb_build_array($2::text),'expires_at','2027-02-01T07:59:59Z'))
      ON CONFLICT (key) DO UPDATE SET value=excluded.value`, [key, ORG_ID, on]);
    await query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::boolean) WHERE id=$1", [ORG_ID, key, on]);
  }
}
const property = () => insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Synthetic home','TW','TWD','Asia/Taipei')", [ORG_ID]);
async function lease() {
  const home = await property(), unit = await insert("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'1F')", [ORG_ID, home]);
  const id = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$3,'active','imported',current_date-30,current_date+300,'TWD',1000000)`, [ORG_ID, home, unit]);
  const contact = (await query<{ id: string }>("SELECT id::text FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant AND archived_at IS NULL LIMIT 1", [ORG_ID, USERS.tenant])).rows[0].id;
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, id, contact]);
  return { id, home };
}
/** An account saved in the payment settings: with a holder and a number. */
async function account(bank: string, more: { home?: string; owner?: string; standard?: boolean } = {}) {
  const id = await insert(`INSERT INTO bank_accounts(org_id,nickname,holder_name,bank_name,bank_code,branch_code,country_code,currency,is_default_payee,owner_contact_id,property_id,show_to_tenants)
    VALUES($1,$2,'Synthetic holder',$2,'013','1234','TW','TWD',$3,$4,$5,true)`, [ORG_ID, bank, more.standard === true, more.owner ?? null, more.home ?? null]);
  await query("INSERT INTO payee_account_numbers(org_id,bank_account_id,account_number) VALUES($1,$2,'0000012345')", [ORG_ID, id]);
  return id;
}
const choose = (leaseId: string, accountId: string | null) => query("UPDATE leases SET payee_bank_account_id=$3 WHERE org_id=$1 AND id=$2", [ORG_ID, leaseId, accountId]);
/** The bank on the tenant's own payment page. */
async function onTheBill(leaseId: string) {
  const { result } = (await query<{ result: { ok: boolean; reason: string; data: { account: { bank_name: string | null } | null } } }>("SELECT app.payee_gateway($1,$2,$3,'live',$4,'tenant',$5,'{}') AS result",
    [tenant.sessionId, tenant.userId, ORG_ID, randomUUID(), leaseId])).rows[0];
  assert.ok(result.ok, result.reason);
  return result.data.account?.bank_name ?? null;
}
/** The bank on the form as staff download it (every role alike), and as the tenant does. */
async function onTheForm(leaseId: string) {
  const [first, ...rest] = await Promise.all([...staff, tenant].map(async session => { const row = await leasePdfSource(session, leaseId); assert.ok(row); return row.bankName; }));
  const forTenant = rest.pop() ?? null;
  for (const other of rest) assert.equal(other, first, "every staff role reads the same form");
  return { staff: first, tenant: forTenant };
}

test("the lease form names the bank of the account on the lease's bills, or none", async () => {
  await switches(true);
  const { id, home } = await lease(), other = await property();
  // Older and visible to tenants, for this property and for the company: nobody chose them.
  await query(`INSERT INTO bank_accounts(org_id,nickname,bank_name,currency,property_id,show_to_tenants,created_at) VALUES
    ($1,'Older of the company','甲舊銀行','TWD',NULL,true,'2001-01-01'),($1,'Older of the home','乙舊銀行','TWD',$2,true,'2001-01-02')`, [ORG_ID, home]);
  const same = async (expected: string | null, why: string) => {
    assert.equal(await onTheBill(id), expected, `the bill: ${why}`);
    const form = await onTheForm(id);
    assert.equal(form.staff, expected, `LEASE_FORM_NAMES_ANOTHER_ACCOUNT: ${why}`);
    assert.equal(form.tenant, expected, `the tenant's copy: ${why}`);
  };
  await same(null, "no account is chosen");
  const company = await account("公司銀行", { standard: true });
  await same("公司銀行", "the company's own account");
  const owner = (await query<{ id: string }>("SELECT id::text FROM contacts WHERE org_id=$1 AND is_owner AND archived_at IS NULL LIMIT 1", [ORG_ID])).rows[0].id;
  const chosen = await account("屋主銀行", { owner });
  await choose(id, chosen);
  await same("屋主銀行", "the account chosen for the lease");
  const text = JSON.stringify(await leasePdfForSession(staff[1], id));
  assert.match(text, /屋主銀行/); assert.doesNotMatch(text, /公司銀行|甲舊銀行|乙舊銀行/);
  assert.doesNotMatch(text, /12345/, "the number isn't printed");
  await choose(id, await account("別處銀行", { home: other }));
  await same(null, "an account for another property never becomes the company's own");
  await choose(id, chosen);
  await query("UPDATE bank_accounts SET archived_at=now() WHERE id=$1", [chosen]);
  await same(null, "a chosen account that was removed never becomes the company's own");
  await choose(id, null);
  await same("公司銀行", "back to the company's own account");
  await query("UPDATE bank_accounts SET archived_at=now() WHERE id=$1", [company]);
  await same(null, "no account left");
});

test("a company without the payment account settings keeps its form as it was", async () => {
  // Only the accounts of this test are visible to tenants.
  await query("UPDATE bank_accounts SET archived_at=now() WHERE org_id=$1 AND archived_at IS NULL", [ORG_ID]);
  await switches(true, false);
  const { id, home } = await lease();
  const visible = (bank: string, forHome: string | null) => query("INSERT INTO bank_accounts(org_id,nickname,bank_name,currency,property_id,show_to_tenants) VALUES($1,$2,$2,'TWD',$3,true)", [ORG_ID, bank, forHome]);
  const reads = async (expected: string | null, why: string) => assert.deepEqual(await onTheForm(id), { staff: expected, tenant: expected }, why);
  await visible("丙舊銀行", home);
  await reads(null, "with the settings nobody chose this account");
  await query("UPDATE organizations SET feature_flags=feature_flags-'payee_details' WHERE id=$1", [ORG_ID]);
  await reads("丙舊銀行", "as before: the company's own switch is missing");
  await switches(true, false);
  await query("UPDATE platform_settings SET value=jsonb_set(value,'{allowed_org_ids}','[]') WHERE key='payee_details'");
  await reads("丙舊銀行", "as before: the company isn't on the list");
  await switches(false);
  await reads("丙舊銀行", "as before: everything is off");
  await visible("丁舊銀行", null);
  await reads("丁舊銀行", "as before: a visible account of the whole company comes first");
  assert.match(JSON.stringify(await leasePdfForSession(staff[0], id)), /丁舊銀行/);
});
