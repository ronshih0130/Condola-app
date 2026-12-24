import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { buildStoredConsent } from "./consent";
import { recordingQuestion } from "./recording-question";
import { recordPayment } from "./domain";
import { ORG2_ID, ORG_ID, USERS } from "./ids";
import { recordMoneyChoices } from "./b074-record-money";
import { loadQuickActions, recordMoneyEnabledForOrg } from "./b074-quick-action-access";
import { governCustomRole, resolveCustomRoleSession } from "./b017-custom-role-governance";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// B-074 / MGT-143-AC2, AC4, AC4b on a cloned disposable database: the 「記錄收到的錢」 reader (who sees which leases,
// with the balance the writer enforces) and the exact body the phone form posts, through the unchanged staff
// recordPayment path. No pg mock; outbound fetch throws and is counted.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
const savedBrandV2 = process.env.BRAND_V2;
const savedFetch = globalThis.fetch;
let fetchCalls = 0;
const staff: Partial<Record<"admin" | "manager" | "accountant" | "maintenance", Session>> = {};

async function staffSession(role: "admin" | "manager" | "accountant" | "maintenance"): Promise<Session> {
  const sessionId = randomUUID();
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, USERS[role], randomUUID()]);
  return { userId: USERS[role], sessionId, email: "", name: "staff", kind: "staff", role, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
}

async function tenantContact(org: string, name: string) {
  const userId = randomUUID(), sessionId = randomUUID(), consent = buildStoredConsent("signup");
  await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [userId, `${randomUUID()}@example.invalid`]);
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, userId, randomUUID()]);
  await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)", [userId, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  const contact = (await db.query<{ id: string }>("INSERT INTO contacts(org_id,user_id,is_tenant,display_name) VALUES($1,$2,true,$3) RETURNING id::text", [org, userId, name])).rows[0].id;
  const session: Session = { userId, sessionId, email: "", name, kind: "tenant", role: null, orgId: org, liveOrgId: org, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent };
  return { contact, session };
}

/** A lease with one invoice of `amount` minor (TWD), in `org`, with `status`; the invoice is open unless `paid`. */
async function lease(opts: { org?: string; status?: "active" | "ended"; amount?: number; room?: boolean; tenant?: string } = {}) {
  const org = opts.org ?? ORG_ID, id = randomUUID(), tag = randomUUID().slice(0, 8);
  const t = await tenantContact(org, opts.tenant ?? `B074 tenant ${tag}`);
  const p = (await db.query<{ id: string }>("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text", [org, `B074 ${tag}`])).rows[0].id;
  const u = (await db.query<{ id: string }>(`INSERT INTO units(org_id,property_id,label${opts.room ? ",rental_mode" : ""}) VALUES($1,$2,'3F'${opts.room ? ",'by_room'" : ""}) RETURNING id::text`, [org, p])).rows[0].id;
  const r = opts.room ? (await db.query<{ id: string }>("INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,'A') RETURNING id::text", [org, u])).rows[0].id : null;
  await db.query(
    "INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,target_room_id,status,esign_status,start_date,currency,rent_amount_minor) VALUES($1,$2,$3,$4,$5,$6,$7,'imported','2026-01-01','TWD',0)",
    [id, org, p, u, r ? null : u, r, opts.status ?? "active"],
  );
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [org, id, t.contact]);
  const inv = (await db.query<{ id: string }>("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,status) VALUES($1,$2,$3,$4,'TWD','2090-03-01','open') RETURNING id::text", [org, p, id, randomUUID()])).rows[0].id;
  await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',$3::bigint,$3::bigint)", [org, inv, opts.amount ?? 100000]);
  return { id, property: `B074 ${tag}`, tenant: t };
}

async function results(on: boolean) {
  await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('payment_results_v2',$2::boolean) WHERE id=$1", [ORG_ID, on]);
  await db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',$2::boolean,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='payment_results_v2'", [ORG_ID, on]);
}
async function choices(s: Session) {
  const view = await recordMoneyChoices(s);
  assert.equal(view.state, "ready");
  return view.state === "ready" ? view.choices : [];
}

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  delete process.env.BRAND_V2;
  globalThis.fetch = (async () => { fetchCalls += 1; throw new Error("B074: outbound fetch is forbidden"); }) as typeof fetch;
  await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"notification_events_v2\":false,\"notification_center_v2\":false,\"brand_v2\":true,\"brand_v3\":true}'::jsonb WHERE id=$1", [ORG_ID]);
  await results(false);
  for (const role of ["admin", "manager", "accountant", "maintenance"] as const) staff[role] = await staffSession(role);
});
test.after(async () => {
  globalThis.fetch = savedFetch;
  if (savedBrandV2 === undefined) delete process.env.BRAND_V2; else process.env.BRAND_V2 = savedBrandV2;
  try { if (db) await db.end(); } finally { await clone?.cleanup(); }
});

test("MGT-143-AC2: admin, manager and accountant see this org's leases that still owe money, with the writer's balance", async () => {
  const owing = await lease({ tenant: "B074 王小明〔範例資料〕" });
  const room = await lease({ room: true });
  const ended = await lease({ status: "ended" });
  const other = await lease({ org: ORG2_ID });
  for (const role of ["admin", "manager", "accountant"] as const) {
    const list = await choices(staff[role]!);
    const mine = list.find(c => c.leaseId === owing.id);
    assert.deepEqual(mine, { leaseId: owing.id, tenant: "B074 王小明", spaceLabel: "3F", propertyName: owing.property, currency: "TWD", balanceMinor: 100000, paidMinor: 0 }, role);
    assert.equal(list.find(c => c.leaseId === room.id)?.spaceLabel, "3F-A", role);
    // Spec-Change: MGT-157-AC14 offers an ended lease with an open balance, and says that it has ended.
    assert.equal(list.find(c => c.leaseId === ended.id)?.ended, true, `${role}: an ended lease is offered as one`);
    assert.ok(!list.some(c => c.leaseId === other.id), `${role}: another organization's lease is never offered`);
  }
});

test("MGT-143-AC2: maintenance and a tenant are forbidden; nothing is read for them", async () => {
  assert.deepEqual(await recordMoneyChoices(staff.maintenance!), { state: "forbidden" });
  const l = await lease();
  assert.deepEqual(await recordMoneyChoices(l.tenant.session), { state: "forbidden" });
});

test("MGT-143-AC4, AC4b: the form's cash body records through recordPayment; the remainder stays owed; retry replays; nothing is sent", async () => {
  const l = await lease({ amount: 100000 });
  const calls = fetchCalls;
  await results(true);
  try {
    // Exactly what RecordMoneyForm posts to /api/flows/recordPayment (the route passes the JSON body through).
    const body = { leaseId: l.id, amountMajor: 400, paidOn: "2026-12-05", method: "cash" as const, last5: "", reference: "", requestId: randomUUID() };
    const first = await recordPayment(staff.manager!, body) as { paymentId: string };
    const again = await recordPayment(staff.manager!, body) as { paymentId: string };
    assert.equal(again.paymentId, first.paymentId, "a retry of the same request records once");
    const row = (await db.query<{ method: string; last5: string | null; amount: string; n: number }>(
      "SELECT method::text, payer_account_last5::text AS last5, amount_minor::text AS amount, (SELECT count(*) FROM payments WHERE lease_id=$2)::int AS n FROM payments WHERE id=$1",
      [first.paymentId, l.id],
    )).rows[0];
    assert.deepEqual(row, { method: "cash", last5: null, amount: "40000", n: 1 });
    const after = (await choices(staff.manager!)).find(c => c.leaseId === l.id);
    assert.deepEqual([after?.balanceMinor, after?.paidMinor], [60000, 40000], "部分已繳: paid 400, 600 still owed");
    // MGT-226-AC3a, AC12: money would be left over, so 「金額超過待收金額。」 comes only after "another payment".
    const over = { ...body, amountMajor: 601 }, question = await recordingQuestion(staff.manager!, over, "zh-TW");
    assert.equal(question?.rows[0].id, first.paymentId);
    await assert.rejects(
      () => recordPayment(staff.manager!, { ...over, requestId: randomUUID(), recordedShown: question!.shown }),
      (e: unknown) => (e as { key?: string }).key === "errors.amountTooHigh",
    );
    await recordPayment(staff.manager!, { ...body, amountMajor: 600, requestId: randomUUID() });
    assert.ok(!(await choices(staff.manager!)).some(c => c.leaseId === l.id), "fully paid → no longer offered");
  } finally {
    await results(false);
  }
  assert.equal(fetchCalls, calls, "no outbound request");
});

test("astra MINOR 4: a lease with several primary tenants is one choice, with every name", async () => {
  const l = await lease({ tenant: "B074 乙" });
  const second = await tenantContact(ORG_ID, "B074 甲");
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, l.id, second.contact]);
  const rows = (await choices(staff.manager!)).filter(c => c.leaseId === l.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tenant, "B074 乙、B074 甲".split("、").sort().join("、"));
});

test("CoS 12/05 (a): 記錄收到的錢 exists only where payment_results_v2 is effective (the writer's replay predicate)", async () => {
  await results(false);
  assert.equal(await recordMoneyEnabledForOrg(ORG_ID), false);
  assert.deepEqual(await loadQuickActions(staff.manager!), ["expense"]);
  await results(true);
  try {
    assert.equal(await recordMoneyEnabledForOrg(ORG_ID), true);
    assert.deepEqual(await loadQuickActions(staff.manager!), ["record-money", "expense"]);
    assert.deepEqual(await loadQuickActions(staff.maintenance!), []);
    assert.equal(await recordMoneyEnabledForOrg(ORG2_ID), false, "another organization is not on the allowlist");
  } finally {
    await results(false);
  }
});

test("Gemini MINOR 5: an owner and a staff member whose custom role lacks pay.record are forbidden; nothing is read", async () => {
  await lease();
  const ownerSessionId = randomUUID();
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [ownerSessionId, USERS.owner, randomUUID()]);
  const ownerSession = { ...staff.manager!, userId: USERS.owner, sessionId: ownerSessionId, kind: "owner", role: null } as Session;
  assert.deepEqual(await recordMoneyChoices(ownerSession), { state: "forbidden" });
  await results(true);
  try { assert.deepEqual(await loadQuickActions(ownerSession), [], "an owner gets no quick action even with results ON"); } finally { await results(false); }
  // A fresh manager (own membership row) given a custom role without pay.record, through the real governance path.
  const userId = randomUUID();
  await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [userId, `${randomUUID()}@example.invalid`]);
  await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'manager','active')", [ORG_ID, userId]);
  const sessionId = randomUUID();
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, userId, randomUUID()]);
  const restricted: Session = { ...staff.manager!, userId, sessionId };
  const saved = process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
  process.env.CUSTOM_ROLES_ORG_ALLOWLIST = JSON.stringify([ORG_ID]);
  await db.query(`INSERT INTO platform_settings(key,value) VALUES('custom_roles',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [ORG_ID]);
  await db.query(`UPDATE organizations SET feature_flags=feature_flags || '{"custom_roles":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  await results(true);
  try {
    assert.equal((await choices(restricted)).length > 0, true, "before the custom role, the manager base grants pay.record");
    const role = await governCustomRole(staff.admin!, { operation: "create", grants: ["props.view"], requestId: randomUUID() } as never) as { roleId: string };
    const memberId = (await db.query<{ id: string }>("SELECT id::text FROM org_members WHERE org_id=$1 AND user_id=$2", [ORG_ID, userId])).rows[0].id;
    await governCustomRole(staff.admin!, { operation: "assign", roleId: role.roleId, memberId, requestId: randomUUID() } as never);
    assert.deepEqual(await recordMoneyChoices(restricted), { state: "forbidden" });
    // The layout passes readSession()'s session, which carries the resolved custom role (session.ts readSessionOn).
    assert.deepEqual(await loadQuickActions(await resolveCustomRoleSession(restricted)), [], "no 記錄收到的錢 and no 記一筆支出 without their grants");
  } finally {
    await results(false);
    await db.query(`UPDATE platform_settings SET value=jsonb_set(value,'{enabled}','false') WHERE key='custom_roles'`);
    await db.query(`UPDATE organizations SET feature_flags=feature_flags - 'custom_roles' WHERE id=$1`, [ORG_ID]);
    if (saved === undefined) delete process.env.CUSTOM_ROLES_ORG_ALLOWLIST; else process.env.CUSTOM_ROLES_ORG_ALLOWLIST = saved;
  }
});
