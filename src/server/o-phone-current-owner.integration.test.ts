import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { query, tx, withClient } from "./db";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { requireOrgScope } from "./org-guard";
import { ownerHome } from "./queries";
import { insertTestAuthSession } from "./test-auth-session";
import { cloneTestDatabase } from "./test-database-clone";

// MGT-138 / OWN-33. Keep the organization at least one calendar day ahead
// of both the property and the view reader, independent of the time of day.
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
test.before(async () => {
  clone = await cloneTestDatabase();
  await query("UPDATE organizations SET timezone='Pacific/Kiritimati' WHERE id=$1", [ORG_ID]);
});
test.after(async () => { await clone?.cleanup(); });

const phone = "+12025550123";
const visible = [{ tenant_phone: phone, phone_visible: true }];
const hidden = [{ tenant_phone: null, phone_visible: false }];

async function login() {
  const userId = randomUUID();
  await query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')",
    [userId, `${userId}@example.test`]);
  return userId;
}

async function lease(orgId = ORG_ID) {
  const propertyId = randomUUID(), unitId = randomUUID(), leaseId = randomUUID(), tenantId = randomUUID();
  await query(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone)
    VALUES($1,$2,'Synthetic property','TW','TWD','Etc/GMT+12')`, [propertyId, orgId]);
  await query("INSERT INTO units(id,org_id,property_id,label,rental_mode) VALUES($1,$2,$3,'1F','whole_unit')",
    [unitId, orgId, propertyId]);
  await query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,$4,'active','imported','2001-01-01','2099-12-31','TWD',1500000)`,
    [leaseId, orgId, propertyId, unitId]);
  await query(`INSERT INTO contacts(id,org_id,is_tenant,display_name,phone_e164)
    VALUES($1,$2,true,'Synthetic tenant',$3)`, [tenantId, orgId, phone]);
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')",
    [orgId, leaseId, tenantId]);
  return { orgId, propertyId, leaseId };
}

type Fixture = Awaited<ReturnType<typeof lease>>;
type Period = { allow?: boolean; primary?: boolean; from?: number; to?: number | null };

async function addPeriod(
  { orgId, propertyId }: Fixture,
  contactId: string,
  { allow = false, primary = true, from = -10, to = null }: Period,
) {
  await query(`WITH org AS (SELECT (clock_timestamp() AT TIME ZONE timezone)::date AS today FROM organizations WHERE id=$1)
    INSERT INTO property_owners(org_id,property_id,owner_contact_id,can_view_tenant_phone,is_primary,effective_from,effective_to)
    SELECT $1,$2,$3,$4,$5,today + $6::int,today + $7::int FROM org`, [orgId, propertyId, contactId, allow, primary, from, to]);
}

async function ownership(
  f: Fixture,
  userId: string,
  { archived = false, owner = true, ...period }: Period & { archived?: boolean; owner?: boolean } = {},
) {
  const contactId = randomUUID();
  await query(`INSERT INTO contacts(id,org_id,user_id,is_owner,display_name,archived_at)
    VALUES($1,$2,$3,$4,'Synthetic contact',CASE WHEN $5 THEN now() END)`, [contactId, f.orgId, userId, owner, archived]);
  await addPeriod(f, contactId, period);
  return contactId;
}

// tx sets request.jwt.claim.sub for auth.uid() and switches to the authenticated role.
// Read the invoker view directly so ownerHome's extra property filter cannot mask a scope regression.
function read(userId: string, leaseId: string, orgId = ORG_ID) {
  return tx(userId, async client => {
    await client.query("SET LOCAL TIME ZONE 'Etc/GMT+12'");
    return (await client.query("SELECT tenant_phone, phone_visible FROM public.owner_lease_tenants WHERE lease_id=$1",
      [leaseId])).rows;
  }, requireOrgScope({ orgId, environment: "live" }), { readOnly: true });
}

test("O_PHONE_CURRENT_OWNER archived grant cannot override this login's current denial on /o", async () => {
  const f = await lease(), userId = await login();
  await ownership(f, userId, { archived: true, allow: true });
  await ownership(f, userId);
  assert.deepEqual(await read(userId, f.leaseId), hidden);

  const sessionId = await withClient(client => insertTestAuthSession(client, userId));
  const rows = await ownerHome({
    userId, sessionId, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", kind: "owner", role: null,
    name: "Synthetic owner", email: "", locale: "en", calendar: "gregorian", leaseId: null,
  });
  assert.deepEqual(rows.map(({ lease_id, tenant_phone, phone_visible }) => ({ lease_id, tenant_phone, phone_visible })),
    [{ lease_id: f.leaseId, tenant_phone: null, phone_visible: false }]);
});

test("O_PHONE_CURRENT_OWNER a grant starting today applies only to its owner", async () => {
  const f = await lease(), allowed = await login(), denied = await login();
  await ownership(f, allowed, { allow: true, from: 0 });
  await ownership(f, denied);
  assert.deepEqual(await read(allowed, f.leaseId), visible);
  assert.deepEqual(await read(denied, f.leaseId), hidden);
});

test("O_PHONE_CURRENT_OWNER only current periods contribute to the same contact's phone access", async () => {
  const f = await lease(), userId = await login();
  const contactId = await ownership(f, userId);
  await addPeriod(f, contactId, { from: -30, to: -15, allow: true });
  await addPeriod(f, contactId, { from: 7, allow: true });
  assert.deepEqual(await read(userId, f.leaseId), hidden);
  await addPeriod(f, contactId, { from: -2, to: 5, allow: true });
  assert.deepEqual(await read(userId, f.leaseId), visible);
});

for (const [reason, options] of [
  ["archived contact", { archived: true }],
  ["non-owner contact", { owner: false }],
  ["future ownership", { from: 7 }],
  ["ownership ending today", { to: 0 }],
  ["expired ownership", { to: -5 }],
] as const) {
  test(`O_PHONE_CURRENT_OWNER ${reason} alone cannot list a lease`, async () => {
    const f = await lease(), userId = await login();
    await ownership(f, userId, { ...options, allow: true });
    assert.deepEqual(await read(userId, f.leaseId), []);
  });
}

test("O_PHONE_CURRENT_OWNER staff see phones and retain the legacy ownership join on the company date", async () => {
  const f = await lease();
  assert.deepEqual(await read(USERS.admin, f.leaseId), []);
  await ownership(f, await login(), { to: -5 });
  assert.deepEqual(await read(USERS.admin, f.leaseId), []);
  // The final link ends on the company date. Staff see no row until another link qualifies.
  await ownership(f, await login(), { archived: true, to: 0 });
  assert.deepEqual(await read(USERS.admin, f.leaseId), []);
  const future = await lease();
  await ownership(future, await login(), { from: 7 });
  assert.deepEqual(await read(USERS.admin, future.leaseId), visible);
  await ownership(f, await login());
  assert.deepEqual(await read(USERS.admin, f.leaseId), visible);
});

test("O_PHONE_CURRENT_OWNER staff who also own a property see each lease tenant's phone once", async () => {
  const owned = await lease(), other = await lease();
  await ownership(owned, USERS.admin, { allow: false });
  await ownership(owned, await login(), { primary: false });
  await ownership(other, await login());
  assert.deepEqual(await read(USERS.admin, owned.leaseId), visible);
  assert.deepEqual(await read(USERS.admin, other.leaseId), visible);
});

test("O_PHONE_CURRENT_OWNER staff in A retain only current owner access in B and no access in C", async () => {
  const userId = USERS.manager, orgC = randomUUID();
  await query("INSERT INTO organizations(id,name,country_code,default_currency) VALUES($1,'Synthetic third org','TW','TWD')",
    [orgC]);
  const staff = await lease(), allowed = await lease(ORG2_ID), denied = await lease(ORG2_ID);
  const expired = await lease(ORG2_ID), unrelated = await lease(orgC);
  await ownership(staff, await login());
  const contactId = await ownership(allowed, userId, { allow: true });
  await addPeriod(denied, contactId, { allow: false });
  await addPeriod(expired, contactId, { allow: true, to: -5 });
  await ownership(unrelated, await login(), { allow: true });

  // read pins app.active_org_id. app.is_member(A) only passes with A active,
  // but the owner branch follows auth.uid() across orgs even when B is inactive.
  assert.deepEqual(await read(userId, staff.leaseId, ORG_ID), visible);
  assert.deepEqual(await read(userId, staff.leaseId, ORG2_ID), []);
  for (const activeOrg of [ORG_ID, ORG2_ID]) {
    assert.deepEqual(await read(userId, allowed.leaseId, activeOrg), visible);
    assert.deepEqual(await read(userId, denied.leaseId, activeOrg), hidden);
    assert.deepEqual(await read(userId, expired.leaseId, activeOrg), []);
    assert.deepEqual(await read(userId, unrelated.leaseId, activeOrg), []);
  }
});

test("O_PHONE_CURRENT_OWNER a current secondary grant counts alongside a primary denial unless archived", async () => {
  const f = await lease(), userId = await login();
  const contactId = await ownership(f, userId, { primary: true, allow: false });
  await ownership(f, userId, { archived: true, primary: false, allow: true });
  assert.deepEqual(await read(userId, f.leaseId), hidden);
  // B-092 combines current rows with bool_or, regardless of is_primary.
  await addPeriod(f, contactId, { primary: false, allow: true, from: -2 });
  assert.deepEqual(await read(userId, f.leaseId), visible);
});

test("O_PHONE_CURRENT_OWNER an owner in another organization sees only their own lease", async () => {
  const local = await lease(), other = await lease(ORG2_ID), userId = await login();
  await ownership(local, await login(), { allow: true });
  await ownership(other, userId, { allow: true });
  assert.deepEqual(await read(userId, other.leaseId, ORG2_ID), visible);
  assert.deepEqual(await read(userId, local.leaseId, ORG2_ID), []);
});

test("O_PHONE_CURRENT_OWNER anonymous callers cannot read the view or execute its helper", async () => {
  const result = await query(`SELECT has_table_privilege('anon','public.owner_lease_tenants','SELECT') AS can_read,
    has_function_privilege('anon','app.owner_lease_tenants()','EXECUTE') AS can_execute`);
  assert.deepEqual(result.rows, [{ can_read: false, can_execute: false }]);
});
