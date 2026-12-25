// TEN-63-AC2: 更多 has 切換租約 for exactly the tenants whose 「選擇要查看的租約」 lists two or more leases. Disposable database, synthetic data.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { tenantShellView } from "./b090-tenant-shell";
import { buildStoredConsent } from "./consent";
import { query, withClient } from "./db";
import { ORG2_ID, ORG_ID } from "./ids";
import { resolveIdentity } from "./identity";
import { insertTestAuthSession } from "./test-auth-session";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { tenantHomeLeases } from "./tenant-account";
import type { Session } from "./types";
import { selectedLease } from "../lib/tenant-lease";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
test.before(async () => { clone = await cloneTestDatabase(); });
test.after(async () => { await clone?.cleanup(); });

async function person(orgId: string): Promise<Session> {
  const userId = randomUUID(), email = `${userId}@example.test`;
  await query(`INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,last_sign_in_at,role,aud)
    VALUES($1,$2,'{}',now(),now(),'authenticated','authenticated')`, [userId, email]);
  await query("INSERT INTO profiles(id,display_name) VALUES($1,'Synthetic tenant') ON CONFLICT(id) DO UPDATE SET display_name=excluded.display_name", [userId]);
  return { userId, sessionId: await withClient(c => insertTestAuthSession(c, userId)), kind: "tenant", role: null, orgId, liveOrgId: orgId, environment: "live",
    locale: "zh-TW", calendar: "gregorian", leaseId: null, email, name: "Synthetic tenant", consent: buildStoredConsent("reconsent") };
}
async function lease(userId: string, orgId: string, status: string) {
  const id = randomUUID(), property = randomUUID(), unit = randomUUID(), contact = randomUUID();
  await query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'Synthetic home','TW','TWD','Asia/Taipei')", [property, orgId]);
  await query("INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,$4)", [unit, orgId, property, id]);
  await query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor,due_day)
    VALUES($1,$2,$3,$4,$4,$5,'imported',current_date-30,current_date+300,'TWD',1200000,5)`, [id, orgId, property, unit, status]);
  const known = (await query<{ id: string }>("SELECT id::text FROM contacts WHERE org_id=$1 AND user_id=$2", [orgId, userId])).rows[0]?.id;
  if (!known) await query("INSERT INTO contacts(id,org_id,is_tenant,display_name,user_id) VALUES($1,$2,true,'Synthetic tenant',$3)", [contact, orgId, userId]);
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [orgId, id, known ?? contact]);
  return id;
}
/** What the browser's choice of a lease makes of the next request, as every page reads it. */
async function next(tenant: Session, leaseId: string | null, path: string): Promise<Session> {
  const found = await withClient(c => resolveIdentity(c, tenant.userId, { preferredOrg: null, envCookie: null, path, portalCookie: null, leaseId }));
  assert.equal(found?.kind, "tenant");
  return { ...tenant, leaseId, orgId: found!.orgId, liveOrgId: found!.liveOrgId };
}
/** [is 切換租約 there, the leases the list shows]; the list is read the way the page reads it. */
const seen = async (session: Session) => [(await tenantShellView(session, false)).more.some(entry => entry.id === "switch-lease"),
  (await tenantHomeLeases(session, true)).leases.map(row => row.lease_id).sort()];

test("one lease: no 切換租約; a second one with the same company or with another: 切換租約, whichever is chosen", async () => {
  for (const second of [ORG_ID, ORG2_ID]) {
    const tenant = await person(ORG_ID), first = await lease(tenant.userId, ORG_ID, "active");
    assert.deepEqual(await seen(tenant), [false, [first]]);
    const other = await lease(tenant.userId, second, "active");
    for (const leaseId of [null, first]) assert.deepEqual(await seen({ ...tenant, leaseId }), [true, [first, other].sort()]);
    assert.deepEqual(await seen({ ...tenant, orgId: second, liveOrgId: second, leaseId: other }), [true, [first, other].sort()]);
  }
});

test("an ended lease isn't in the list and doesn't count; somebody else's lease neither", async () => {
  const tenant = await person(ORG_ID), first = await lease(tenant.userId, ORG_ID, "active");
  await lease(tenant.userId, ORG_ID, "ended");
  await lease((await person(ORG_ID)).userId, ORG_ID, "active");
  assert.deepEqual(await seen(tenant), [false, [first]]);
});

test("the list is open and nothing is chosen in it: 首頁 and 繳款 stay on the lease the header names", async () => {
  for (const second of [ORG_ID, ORG2_ID]) {
    const tenant = await person(ORG_ID), first = await lease(tenant.userId, ORG_ID, "active"), other = await lease(tenant.userId, second, "active");
    for (const [chosen, company] of [[first, ORG_ID], [other, second]]) for (const path of ["/t", "/t/pay"]) {
      const session = await next(tenant, chosen, path);
      assert.equal(session.orgId, company);
      assert.equal((await tenantShellView(session, false)).place, `Synthetic home ${chosen}`);
      assert.equal((await selectedLease(session)).lease?.lease_id, chosen);
    }
    // No lease chosen before: the header names none and 繳款 leads to the list.
    const session = await next(tenant, null, "/t/pay");
    assert.equal((await tenantShellView(session, false)).place, null);
    await assert.rejects(selectedLease(session), (error: { digest?: string }) => /^NEXT_REDIRECT;[a-z]+;\/t;/.test(error.digest ?? ""));
    // The lease chosen before has ended: header and page still name the same one.
    await query("UPDATE leases SET status='ended' WHERE id=$1", [first]);
    await lease(tenant.userId, second, "active");
    const after = await next(tenant, first, "/t/pay"), shown = (await selectedLease(after)).lease!.lease_id;
    assert.notEqual(shown, first);
    assert.equal((await tenantShellView(after, false)).place, `Synthetic home ${shown}`);
  }
});
