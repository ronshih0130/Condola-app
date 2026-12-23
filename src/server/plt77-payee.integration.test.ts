// PLT-77: what a cancelled join as an owner does to the account tenants pay into. A private disposable clone
// with the real owner, staff and tenant gateways.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { fixture, setup, staff, web } from "./b005-s2b-test-fixture";
import { buildStoredConsent } from "./consent";
import { query, svc, tx, withClient } from "./db";
import { ORG_ID } from "./ids";
import { cancelJoin, joinVersionOn } from "./join-cancel";
import { joinCard } from "./join-card";
import { m176Call, type M176StaffView } from "./mgt176-payee";
import { payeeReplaced } from "./mgt176-copy";
import { requireOrgScope } from "./org-guard";
import { insertTestAuthSession } from "./test-auth-session";
import { cloneTestDatabase } from "./test-database-clone";
import type { Session } from "./types";

let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, cleanup: Awaited<ReturnType<typeof setup>>;
const one = async (sql: string, values: unknown[] = []) => (await query(sql, values)).rows[0];
async function flag(key: "mgt176_payee_s1" | "payee_details", org: boolean, platform = org) {
  await query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::boolean) WHERE id=$1", [ORG_ID, key, org]);
  await query("INSERT INTO platform_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",
    [key, JSON.stringify({ enabled: platform, allowed_org_ids: [ORG_ID], expires_at: "2027-02-01T07:59:59Z" })]);
}
test.before(async () => {
  clone = await cloneTestDatabase();
  cleanup = await setup();
  staff.consent = buildStoredConsent("reconsent");
});
test.beforeEach(async () => { await flag("mgt176_payee_s1", true); await flag("payee_details", true); });
test.after(async () => { try { await cleanup?.(); } finally { await clone?.cleanup(); } });

type Person = { contact: string; user: string; session: Session };
async function joined(kind: "owner" | "tenant"): Promise<Person> {
  const f = await fixture(kind);
  assert.equal((await web(f)).ok, true);
  const user = (await one("SELECT user_id::text u FROM contacts WHERE id=$1", [f.contact])).u as string;
  const sessionId = await withClient(c => insertTestAuthSession(c, user));
  return { contact: f.contact, user, session: { ...staff, userId: user, kind, role: null, sessionId } as Session };
}
/** A property this owner owns, with a running lease this tenant opens. */
async function home(owner: string, tenant: string) {
  const property = randomUUID(), unit = randomUUID();
  await query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,$3,'TW','TWD','Asia/Taipei')", [property, ORG_ID, `Fixture ${property}`]);
  await query("INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,'A')", [unit, ORG_ID, property]);
  await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,current_date-30)", [ORG_ID, property, owner]);
  return { property, unit, lease: await lease(property, unit, tenant) };
}
async function lease(property: string, unit: string, tenant: string, status = "active") {
  const id = randomUUID();
  await query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,start_date,end_date,currency,rent_amount_minor,due_day)
    VALUES($1,$2,$3,$4,$4,$5::lease_status,current_date-10,current_date+300,'TWD',1000,1)`, [id, ORG_ID, property, unit, status]);
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, id, tenant]);
  return id;
}
const bank = (accountNumber: string) => ({ holderName: "Fixture holder", bankCode: "013", branchCode: "1234", accountNumber });
async function add(who: Session, owner: string, number: string) {
  const r = await m176Call(who, "add", "owner", owner, bank(number));
  assert.equal(r.status, "ok");
  return r.accountId as string;
}
const read = async (kind: "owner" | "property", id: string) => await m176Call(staff, "read", kind, id) as unknown as M176StaffView;
async function choose(kind: "owner" | "property", id: string, accountId: string, who: Session = staff) {
  // The same request as each page sends.
  if (who === staff) {
    const view = await read(kind, id);
    assert.deepEqual(await m176Call(who, "save", kind, id,
      { mode: "owner", accountId, version: view.version, previousAccountId: payeeReplaced(view), confirmed: true }), { status: "ok" });
  } else {
    const row = ((await m176Call(who, "portal", "", null)).rows as { id: string; version: number }[]).find(r => r.id === id)!;
    assert.deepEqual(await m176Call(who, "save", kind, id, { mode: "owner", accountId, version: row.version }), { status: "ok" });
  }
}
/** The tenant's own read: the account's id, or null for 「管理方尚未提供匯款帳戶」. */
async function shown(t: Person, leaseId: string) {
  const r = (await svc(t.user, c => c.query("SELECT app.payee_gateway($1,$2,$3,'live',$4,'tenant',$5,'{}') r",
    [t.session.sessionId, t.user, ORG_ID, randomUUID(), leaseId]))).rows[0].r;
  assert.ok(r.data, JSON.stringify(r));
  assert.ok("account" in r.data);
  return { id: r.data.account?.id ?? null, last5: r.data.last5 ?? null };
}
const none = { id: null, last5: null };
async function cancel(contactId: string) {
  const version = await svc(staff.userId, c => joinVersionOn(c, staff, contactId), { readOnly: true });
  await cancelJoin(staff, { contactId, reason: "Wrong person", idempotencyKey: randomUUID(), version: version! });
}

test("an owner can neither add nor switch the account tenants pay into while mgt176_payee_s1 is off", async () => {
  const owner = await joined("owner"), tenant = await joined("tenant"), place = await home(owner.contact, tenant.contact);
  const a = await add(staff, owner.contact, "0000011111"), b = await add(owner.session, owner.contact, "0000022222");
  await choose("property", place.property, a);
  const version = (await read("property", place.property)).version;
  const state = async () => (await one(`SELECT
    (SELECT jsonb_agg(to_jsonb(x) ORDER BY x.id) FROM bank_accounts x WHERE x.org_id=$1) accounts,
    (SELECT jsonb_agg(to_jsonb(x) ORDER BY x.bank_account_id) FROM payee_account_numbers x WHERE x.org_id=$1) numbers,
    (SELECT count(*) FROM app.m176_selections x WHERE x.org_id=$1) choices,
    (SELECT jsonb_agg(jsonb_build_array(x.id,x.payee_bank_account_id) ORDER BY x.id) FROM leases x WHERE x.org_id=$1) leases`, [ORG_ID]));
  const before = await state();
  const gateway = async (op: string, target: string | null, input: object) => (await svc(owner.user, c => c.query(
    "SELECT app.payee_gateway($1,$2,$3,'live',$4,$5,$6,$7::jsonb) r", [owner.session.sessionId, owner.user, ORG_ID, randomUUID(), op, target, JSON.stringify(input)]))).rows[0].r;
  const old = { ...bank("0000033333"), bankName: "", isDefault: false, details: {}, ownerContactId: owner.contact };
  for (const [org, platform] of [[false, false], [false, true], [true, false]]) {
    await flag("mgt176_payee_s1", org, platform);
    const at = `org ${org}, platform ${platform}`;
    assert.equal((await m176Call(owner.session, "add", "owner", owner.contact, bank("0000033333"))).status, "disabled", at);
    assert.equal((await m176Call(owner.session, "save", "property", place.property, { mode: "owner", accountId: b, version })).status, "disabled", at);
    assert.equal((await m176Call(owner.session, "portal", "", null)).status, "disabled", at);
    // The older settings path asks for a company administrator.
    for (const r of [await gateway("save", null, old), await gateway("save", a, old), await gateway("assign", place.lease, { accountId: b })])
      assert.ok(!r.data, `${at}: ${JSON.stringify(r)}`);
    // And straight at the tables, as this login.
    const direct = async (sql: string, values: unknown[]) => {
      let own = 0;
      const written = await tx(owner.user, async c => {
        own = (await c.query("SELECT 1 FROM contacts WHERE id=$1", [owner.contact])).rowCount ?? 0;
        return (await c.query(sql, values)).rowCount;
      }, requireOrgScope(owner.session)).catch((e: { code?: string; key?: string }) => {
        assert.ok(e.code === "42501" || e.key === "errors.forbidden", String(e));
        return 0;
      });
      assert.equal(own, 1, "this login does reach the database");
      assert.equal(written, 0, sql);
    };
    await direct("INSERT INTO bank_accounts(org_id,owner_contact_id,nickname,currency,show_to_tenants) VALUES($1,$2,'Fixture','TWD',true)", [ORG_ID, owner.contact]);
    await direct("UPDATE bank_accounts SET nickname='Changed' WHERE org_id=$1", [ORG_ID]);
    await direct("INSERT INTO payee_account_numbers(org_id,bank_account_id,account_number) VALUES($1,$2,'0000044444')", [ORG_ID, b]);
    await direct("UPDATE leases SET payee_bank_account_id=$2 WHERE id=$1", [place.lease, b]);
  }
  assert.deepEqual(await state(), before);
  // With the switch on, the same owner can: the refusals above are the switch, not a broken fixture.
  await flag("mgt176_payee_s1", true);
  await choose("property", place.property, b, owner.session);
  assert.equal((await shown(tenant, place.lease)).id, b);
});

test("PLT-77-AC3: an account the wrong owner added is shown to no tenant at once, on every lease, and nothing replaces it by itself", async () => {
  const owner = await joined("owner"), tenant = await joined("tenant");
  // The owner switched the first home; staff picked the same account for the second. The third keeps the staff's own.
  const [first, second, third] = [await home(owner.contact, tenant.contact), await home(owner.contact, tenant.contact), await home(owner.contact, tenant.contact)];
  const a = await add(staff, owner.contact, "0000011111"), b = await add(owner.session, owner.contact, "0000022222");
  for (const h of [first, third]) await choose("property", h.property, a);
  await choose("property", second.property, b);
  await choose("property", first.property, b, owner.session);
  assert.deepEqual([await shown(tenant, first.lease), await shown(tenant, second.lease), await shown(tenant, third.lease)].map(x => x.id), [b, b, a]);
  assert.deepEqual((await joinCard(staff, owner.contact))!.payees, []);

  await cancel(owner.contact);
  const unset = [first, second].map(h => ({ propertyId: h.property, name: `Fixture ${h.property}` })).sort((x, y) => x.name < y.name ? -1 : 1);
  for (const h of [first, second]) {
    assert.deepEqual(await shown(tenant, h.lease), none);
    const view = await read("property", h.property);
    assert.deepEqual([view.resolvedMode, view.accountId, view.previous], ["owner", b, null], "staff must choose again");
    assert.deepEqual(view.accounts.map(x => x.id), [a]);
    // A lease made before staff choose again follows the same unusable choice, not another account.
    const next = await lease(h.property, h.unit, tenant.contact, "draft");
    assert.equal((await one("SELECT payee_bank_account_id::text p FROM leases WHERE id=$1", [next])).p, b);
  }
  assert.equal((await shown(tenant, third.lease)).id, a, "an account staff added stays");
  assert.deepEqual((await joinCard(staff, owner.contact))!.payees, unset);
  // Neither switch, turned off later, brings another account or this one back.
  await flag("payee_details", false);
  for (const h of [first, second]) assert.deepEqual(await shown(tenant, h.lease), none);
  await flag("payee_details", true);
  await flag("mgt176_payee_s1", false);
  for (const h of [first, second]) assert.deepEqual(await shown(tenant, h.lease), none);
  await flag("mgt176_payee_s1", true);

  // The row and its number stay, and the change is in the audit under the administrator.
  assert.deepEqual(await one(`SELECT show_to_tenants shown,archived_at,(SELECT count(*)::int FROM payee_account_numbers n WHERE n.bank_account_id=b.id) numbers
    FROM bank_accounts b WHERE id=$1`, [b]), { shown: false, archived_at: null, numbers: 1 });
  const audit = (await query(`SELECT actor_user_id::text actor,reason,old_row->>'show_to_tenants' was,new_row->>'show_to_tenants' now FROM audit_log
    WHERE table_name='bank_accounts' AND row_id=$1 AND action='update'
      AND old_row->>'show_to_tenants' IS DISTINCT FROM new_row->>'show_to_tenants'`, [b])).rows;
  assert.deepEqual(audit, [{ actor: staff.userId, reason: "join_cancelled", was: "true", now: "false" }]);

  // It can't be chosen again; choosing another one works, for the choice that was there before the owner's too.
  assert.equal((await m176Call(staff, "save", "property", first.property,
    { mode: "owner", accountId: b, version: (await read("property", first.property)).version, previousAccountId: b, confirmed: true })).status, "forbidden");
  for (const h of [first, second]) await choose("property", h.property, a);
  assert.deepEqual([await shown(tenant, first.lease), await shown(tenant, second.lease)].map(x => x.id), [a, a]);
  assert.deepEqual((await joinCard(staff, owner.contact))!.payees, []);
});

test("PLT-77-AC3: the owner's own setting that follows such an account asks again as well, and what staff added before the join stays", async () => {
  const owner = await joined("owner"), tenant = await joined("tenant"), place = await home(owner.contact, tenant.contact);
  const b = await add(owner.session, owner.contact, "0000022222");
  await choose("owner", owner.contact, b);
  assert.equal((await shown(tenant, place.lease)).id, b);
  await cancel(owner.contact);
  assert.deepEqual(await shown(tenant, place.lease), none);
  const view = await read("owner", owner.contact);
  assert.deepEqual([view.resolvedMode, view.accountId, view.previous, view.accounts], ["owner", b, null, []]);

  // An administrator who opened the link: the account they had added as staff before that is the company's own work.
  const f = await fixture("owner");
  const kept = await add(staff, f.contact, "0000055555");
  await query("UPDATE contacts SET user_id=$2 WHERE id=$1", [f.contact, staff.userId]);
  await query(`INSERT INTO app.plt77_contact_joins(org_id,contact_id,user_id,method,source,joined_at)
    VALUES($1,$2,$3,'email','invitation',clock_timestamp())`, [ORG_ID, f.contact, staff.userId]);
  const later = await add(staff, f.contact, "0000066666");
  await cancel(f.contact);
  assert.deepEqual((await query("SELECT id::text,show_to_tenants shown FROM bank_accounts WHERE id=ANY($1::uuid[]) ORDER BY created_at", [[kept, later]])).rows,
    [{ id: kept, shown: true }, { id: later, shown: false }]);
});

test("PLT-77-AC3, TEN-52: a cancelled join as a tenant shows no account, before the first day and after the lease has ended too", async () => {
  const owner = await joined("owner"), tenant = await joined("tenant"), place = await home(owner.contact, tenant.contact), id = place.lease;
  await choose("property", place.property, await add(staff, owner.contact, "0000011111"));
  const states = [
    async () => { await query("UPDATE leases SET status='active',start_date=current_date+20,end_date=current_date+300 WHERE id=$1", [id]); },
    async () => { await query("UPDATE leases SET status='active',start_date=current_date-400,end_date=current_date-10 WHERE id=$1", [id]); },
    async () => { await query("UPDATE leases SET status='ended' WHERE id=$1", [id]); },
  ];
  const bill = randomUUID();
  await query(`INSERT INTO invoices(id,org_id,property_id,lease_id,invoice_number,currency,issue_date,due_date,period_start,status)
    VALUES($1,$2,$3,$4,$5,'TWD',current_date,current_date+7,current_date,'open')`, [bill, ORG_ID, place.property, id, bill]);
  await query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor)
    VALUES($1,$2,1,'rent','Fixture',1000,1000)`, [ORG_ID, bill]);
  const refused = async () => (await svc(tenant.user, c => c.query("SELECT app.payee_gateway($1,$2,$3,'live',$4,'tenant',$5,'{}') r",
    [tenant.session.sessionId, tenant.user, ORG_ID, randomUUID(), id]))).rows[0].r;
  const every = async (check: () => Promise<void>) => {
    for (const on of [true, false]) { await flag("mgt176_payee_s1", on); for (const set of states) { await set(); await check(); } }
    await flag("mgt176_payee_s1", true);
  };
  await every(async () => assert.ok((await shown(tenant, id)).id));
  await query("UPDATE leases SET status='active' WHERE id=$1", [id]);
  await cancel(tenant.contact);
  await every(async () => assert.deepEqual(await refused(), { ok: false, reason: "forbidden", data: null }));
});

test("PLT-77-AC4: the page says when the Email on the record belongs to the cancelled account, and to nobody else", async () => {
  const wrong = await joined("tenant"), other = await joined("tenant");
  const email = (await one("SELECT email FROM contacts WHERE id=$1", [other.contact])).email;
  assert.equal((await joinCard(staff, wrong.contact))!.emailTaken, false, "nobody was removed yet");
  await cancel(wrong.contact);
  assert.equal((await joinCard(staff, wrong.contact))!.emailTaken, true);
  await query("UPDATE contacts SET email=upper(email) WHERE id=$1", [wrong.contact]);
  assert.equal((await joinCard(staff, wrong.contact))!.emailTaken, true);
  await query("UPDATE contacts SET email=$2 WHERE id=$1", [wrong.contact, `${randomUUID()}@example.com`]);
  assert.equal((await joinCard(staff, wrong.contact))!.emailTaken, false);
  // Never an answer about somebody else's login.
  await query("UPDATE contacts SET email=$2 WHERE id=$1", [other.contact, `${randomUUID()}@example.com`]);
  await query("UPDATE contacts SET email=$2 WHERE id=$1", [wrong.contact, email]);
  assert.equal((await joinCard(staff, wrong.contact))!.emailTaken, false);
});
