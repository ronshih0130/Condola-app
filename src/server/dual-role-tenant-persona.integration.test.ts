import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import { Client } from "pg";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { resolveIdentity, type IdentityResolveCtx } from "./identity";
import { readSessionOn } from "./session";
import { withTenantPersona } from "./request-identity";
import { projectTenantPersona, tx } from "./db";
import { asApiRole } from "./esign/line-source-guard.test";
import { buildStoredConsent } from "./consent";

// DR-1 AC1–AC6. Run only on a deliberately disposable local DB with both new migrations applied.
// No credentials are embedded, no external provider calls, and no DB run is part of the authoring task.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
const org = randomUUID(), foreignOrg = randomUUID(), user = randomUUID(), otherUser = randomUUID();
const sessionId = randomUUID(), contact = randomUUID(), otherContact = randomUUID(), member = randomUUID();
const token = randomUUID(), hash = createHash("sha256").update(token).digest("hex");
const otherSessionId = randomUUID(), otherToken = randomUUID();
let path = "/t", portal = "", noHeaders = false, requestToken: string | undefined = token;
const orgChoice = org;
let ownLease = "", otherLease = "", foreignLease = "";
const ctx: IdentityResolveCtx = { path: "/t", preferredOrg: org, envCookie: "live", portalCookie: null, leaseId: null };
const flag = { enabled: true, allowed_org_ids: [org], expires_at: "2099-12-31T18:00:00-08:00" };
const requests = [
  mock.method(nextHeaders, "headers", async () => { if (noHeaders) throw new Error("outside request"); return new Headers({ "x-pathname": path, "x-condola-tenant-request": portal }); }),
  mock.method(nextHeaders, "cookies", async () => ({ get(name: string) {
    const values: Record<string, string> = { condola_session: requestToken ?? "", condola_org: orgChoice, condola_env: "live" };
    return values[name] ? { value: values[name] } : undefined;
  } })),
];
async function setFlag(value: unknown) { await db.query("UPDATE platform_settings SET value=$1::jsonb WHERE key='dual_role_tenant_persona'", [JSON.stringify(value)]); }
async function identity(overrides: Partial<IdentityResolveCtx> = {}, actor = user) { return resolveIdentity(db, actor, { ...ctx, ...overrides }); }
async function requestSession() {
  const s = (await readSessionOn(db, { touch: false })).session;
  return s ? withTenantPersona(s) : null;
}


async function leaseFixture(organization: string, tenantContact: string) {
  const p = randomUUID(), u = randomUUID(), r = randomUUID(), l = randomUUID();
  await db.query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'DR-1 property','TW','TWD','Asia/Taipei')", [p, organization]);
  await db.query("INSERT INTO units(id,org_id,property_id,label,rental_mode) VALUES($1,$2,$3,'DR-1 unit','by_room')", [u, organization, p]);
  await db.query("INSERT INTO rooms(id,org_id,unit_id,label) VALUES($1,$2,$3,'DR-1 room')", [r, organization, u]);
  await db.query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,$5,'active','imported','2090-01-01','2090-12-31','TWD',0)`, [l, organization, p, u, r]);
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [organization, l, tenantContact]);
  return l;
}

test.beforeEach(async () => {
  path = "/t"; portal = ""; noHeaders = false; requestToken = token;
  clone = await cloneTestDatabase(); db = new Client({ connectionString: clone.url }); await db.connect();
  const installed = await db.query("SELECT to_regprocedure('app.dual_role_tenant_project(text,uuid,uuid)') IS NOT NULL AS installed");
  assert.equal(installed.rows[0].installed, true, "apply the two DR-1 migrations to the disposable test template first");
  await db.query("INSERT INTO auth.users(id,email,email_confirmed_at,role,aud) VALUES($1,'dual-role@example.test',now(),'authenticated','authenticated'),($2,'other-role@example.test',now(),'authenticated','authenticated')", [user, otherUser]);
  await db.query("INSERT INTO organizations(id,name,country_code,default_currency,feature_flags) VALUES($1,'DR-1 fixture','TW','TWD',$3::jsonb),($2,'DR-1 foreign','TW','TWD','{}')", [org, foreignOrg, JSON.stringify({ dual_role_tenant_persona: true })]);
  await db.query("INSERT INTO org_members(id,org_id,user_id,role,status) VALUES($1,$2,$3,'manager','active')", [member, org, user]);
  await db.query("INSERT INTO contacts(id,org_id,user_id,is_tenant,display_name) VALUES($1,$2,$3,true,'DR-1 own'),($4,$2,$5,true,'DR-1 other')", [contact, org, user, otherContact, otherUser]);
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [sessionId, user, hash]);
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [otherSessionId,otherUser,createHash("sha256").update(otherToken).digest("hex")]);
  const consent = buildStoredConsent("signup");
  await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)", [user, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  await db.query("INSERT INTO app.session_contexts(session_id,user_id,active_role,org_id,environment,member_id,auth_method) VALUES($1,$2,'staff',$3,'live',$4,'email')", [sessionId, user, org, member]);
  await db.query("INSERT INTO import_jobs(org_id,entity) VALUES($1,'contacts')", [org]);
  const foreignContact = randomUUID();
  await db.query("INSERT INTO contacts(id,org_id,user_id,is_tenant,display_name) VALUES($1,$2,$3,true,'DR-1 foreign contact')", [foreignContact, foreignOrg, user]);
  ownLease = await leaseFixture(org, contact); otherLease = await leaseFixture(org, otherContact);
  foreignLease = await leaseFixture(foreignOrg, foreignContact);
  await setFlag(flag);
  assert.ok(process.env.DATABASE_URL === clone.url, "application clients must use this test's owned clone");
  const ready = await db.query(`SELECT 1 FROM public.auth_sessions a
    JOIN public.org_members m ON m.user_id=a.user_id AND m.org_id=$2
    JOIN public.contacts c ON c.user_id=m.user_id AND c.org_id=m.org_id
    WHERE a.id=$1 AND a.token_hash=$3 AND a.revoked_at IS NULL AND a.expires_at>clock_timestamp()
      AND m.status='active' AND NOT app.b056_member_paused(m.org_id,m.user_id)
      AND c.id=$4 AND c.is_tenant AND c.archived_at IS NULL AND app.dual_role_tenant_enabled(m.org_id)`,
  [sessionId, org, hash, contact]);
  assert.equal(ready.rowCount, 1, "fixture needs a live matching bearer, active member, tenant contact and fully enabled flag");
});
// Fresh clone per case: includes committed application writes, audit rows and B-041 bearer revocations.
// afterEach runs even if setup/the assertion fails; the shared template is never mutated.
test.afterEach(async () => {
  path = "/t"; portal = ""; noHeaders = false; requestToken = token; rememberTenantSession(undefined);
  try { await db?.end(); } finally {
    try { await clone?.cleanup(); } finally { clone = undefined; }
  }
});
test.after(() => { for (const m of requests) m.mock.restore(); });

test("DR-1 DB AC1 flag OFF is exact staff-first identity, tenant-only unchanged", async () => {
  await setFlag({ enabled: false, allowed_org_ids: [] });
  const legacy = await identity({ path: "/m" });
  assert.deepEqual(await identity(), legacy);
  assert.equal(legacy?.kind, "staff");
  const tenantOnly = await identity({}, otherUser);
  assert.equal(tenantOnly?.kind, "tenant");
  await setFlag(flag);
  assert.deepEqual(await identity({}, otherUser), tenantOnly);
});
test("DR-1 DB AC2/AC4 actual tx tenant context reads own contact but cannot read staff rows or another tenant", async () => {
  path = "/m";
  const staff = await requestSession(); assert.equal(staff?.kind, "staff");
  const staffRows = await tx(user, async c => ({
    jobs: (await c.query("SELECT id FROM import_jobs WHERE org_id=$1", [org])).rowCount,
    contacts: (await c.query("SELECT id FROM contacts WHERE org_id=$1", [org])).rows,
    context: (await c.query("SELECT active_role FROM app.b041_session_context()")).rows,
  }), { orgId: org, environment: "live" }, { readOnly: true });
  assert.equal(staffRows.jobs, 1); assert.equal(staffRows.contacts.length, 2);
  assert.deepEqual(staffRows.context, [{ active_role: "staff" }]);
  path = "/t";
  const tenant = await requestSession(); assert.equal(tenant?.kind, "tenant"); assert.equal(tenant?.role, null);
  assert.equal(tenant?.tenantPersonaContactId, contact);
  const tenantRows = await tx(user, async c => ({
    jobs: (await c.query("SELECT id FROM import_jobs WHERE org_id=$1", [org])).rowCount,
    contacts: (await c.query("SELECT id FROM contacts WHERE org_id=$1", [org])).rows,
    members: (await c.query("SELECT id FROM org_members WHERE org_id=$1", [org])).rowCount,
    authority: (await c.query("SELECT app.is_member($1) AS member, app.has_role($1,'{manager}'::org_role[]) AS staff", [org])).rows[0],
    context: (await c.query("SELECT active_role FROM app.b041_session_context()")).rows,
    leases: (await c.query("SELECT id FROM leases WHERE id=ANY($1::uuid[]) ORDER BY id", [[ownLease, otherLease, foreignLease]])).rows,
    picker: (await c.query("SELECT lease_id FROM tenant_lease_picker ORDER BY lease_id")).rows,
    role: (await c.query("SELECT current_setting('app.active_role',true) AS role")).rows[0].role,
  }), { orgId: org, environment: "live" }, { readOnly: true });
  assert.equal(tenantRows.jobs, 0); assert.equal(tenantRows.members, 0);
  assert.deepEqual(tenantRows.contacts, [{ id: contact }]);
  assert.deepEqual(tenantRows.authority, { member: false, staff: false });
  assert.deepEqual(tenantRows.context, []); assert.equal(tenantRows.role, "tenant");
  assert.deepEqual(tenantRows.leases, [{ id: ownLease }]);
  assert.deepEqual(tenantRows.picker, [{ lease_id: ownLease }]);
  // The persisted staff context was never rewritten; a subsequent staff request is unaffected.
  assert.deepEqual((await db.query("SELECT active_role,revision::text FROM app.session_contexts WHERE session_id=$1", [sessionId])).rows, [{ active_role: "staff", revision: "1" }]);
  path = "/m";
  assert.equal((await tx(user, c => c.query("SELECT id FROM import_jobs WHERE org_id=$1", [org]), { orgId: org, environment: "live" })).rowCount, 1);
});
test("DR-1 DB AC3 login fallback preserves explicit tenant intent; plain login and /m remain staff", async () => {
  path = "/login"; portal = ""; assert.equal((await requestSession())?.kind, "staff");
  portal = "tenant"; assert.equal((await requestSession())?.kind, "tenant");
  path = "/m"; assert.equal((await requestSession())?.kind, "staff");
  portal = "";
});
test("DR-1 DB AC3 cross-org contact and archived contact never select tenant; staff-only unchanged", async () => {
  await db.query("UPDATE contacts SET archived_at=now() WHERE id=$1", [contact]);
  try {
    assert.equal((await identity())?.kind, "staff");
    assert.equal((await identity({ preferredOrg: foreignOrg }))?.kind, "staff");
  } finally { await db.query("UPDATE contacts SET archived_at=NULL WHERE id=$1", [contact]); }
});
test("DR-1 DB AC4 projection rejects another bearer/contact/org, expired flag and anonymous callers", async () => {
  path = "/m";
  for (const [h, o, c] of [[hash, org, otherContact], [hash, foreignOrg, contact], ["invalid-hash", org, contact]]) {
    await db.query("BEGIN");
    try {
      await db.query("SELECT set_config('request.jwt.claim.sub',$1,true)", [user]);
      await assert.rejects(projectTenantPersona(db, h, { orgId: o, tenantPersonaContactId: c }), /errors.forbidden/);
    } finally { await db.query("ROLLBACK"); }
  }
  await setFlag({ ...flag, expires_at: "2020-01-01T00:00:00Z" });
  assert.equal((await identity())?.kind, "staff");
  await setFlag(flag);
  for (const role of ["anon", "authenticated"] as const) {
    await db.query("BEGIN");
    try {
      await asApiRole(db, role);
      await assert.rejects(db.query("SELECT app.dual_role_tenant_project($1,$2,$3)", [hash, org, contact]), e => (e as { code: string }).code === "42501");
    } finally { await db.query("ROLLBACK"); }
  }
});
test("DR-1 DB AC5 removed/suspended membership resolves the remaining tenant role", async () => {
  for (const status of ["suspended", "removed"]) {
    await db.query("BEGIN");
    try {
      await db.query("UPDATE org_members SET status=$1::member_status WHERE id=$2", [status, member]);
      assert.equal((await identity())?.kind, "tenant");
      assert.equal((await db.query("SELECT revoked_at IS NOT NULL AS revoked FROM auth_sessions WHERE id=$1", [sessionId])).rows[0].revoked, true);
    } finally { await db.query("ROLLBACK"); }
    assert.equal((await db.query("SELECT revoked_at IS NULL AS live FROM auth_sessions WHERE id=$1", [sessionId])).rows[0].live, true);
  }
});

import { svc } from "./db";
import { recordAudit } from "./audit-write";
import { writeAudit } from "./audit";
import { tenantPaymentHistory } from "./tenant-payment-history";
import { assertDualRoleFloors } from "./dual-role-policy-catalog";

test("DR-1 DB AC4 catalog floor covers exactly permissive authenticated/PUBLIC tables; private stores remain policy-free", async () => {
  const tables = (await db.query<{ name: string; eligible: boolean; policies: number }>(`
    SELECT format('%I.%I',n.nspname,c.relname) name,
      EXISTS(SELECT 1 FROM pg_policy p WHERE p.polrelid=c.oid AND p.polpermissive
        AND (0::oid=ANY(p.polroles) OR 'authenticated'::regrole::oid=ANY(p.polroles))) eligible,
      (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid=c.oid) policies
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname='org_id' AND NOT a.attisdropped
    WHERE n.nspname IN ('public','app') AND c.relkind='r' AND c.relrowsecurity ORDER BY 1`)).rows;
  assert.equal(tables.filter(t => t.eligible).length, 70);
  for (const t of tables) {
    await assertDualRoleFloors(db, t.name, t.eligible
      ? ["dual_role_org_floor", ...(t.name === "public.org_members" ? ["dual_role_member_floor"] : [])] : []);
    if (!t.eligible) assert.equal(t.policies, 0, `${t.name}: private no-policy invariant`);
  }
  await assertDualRoleFloors(db, "public.profiles", ["dual_role_profile_floor"]);
  await assertDualRoleFloors(db, "public.organizations", ["dual_role_organization_floor"]);
});

test("DR-1 DB AC1/AC6 unset marker preserves current_user audit role with the flag OFF or ON", async () => {
  // Round 3 compatibility edge case: docs/dual-role-tenant-persona.md.
  for (const enabled of [false, true]) {
    await db.query("BEGIN");
    try {
      await setFlag({ ...flag, enabled });
      await db.query("SET LOCAL app.dual_role_tenant TO DEFAULT");
      await db.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_role','tenant',true)", [user]);
      const context = (await db.query(`SELECT current_user::text AS role, auth.uid() AS actor,
        app.dual_role_tenant_request() AS marked,
        pg_get_userbyid(proowner)::text AS trigger_owner FROM pg_proc
        WHERE oid='app.dual_role_audit_persona()'::regprocedure`)).rows[0];
      assert.equal(context.marked, false);
      assert.equal(context.actor, user);
      // Ensure the old ELSIF would execute and replace the owner stamp with 'manager'.
      assert.equal(context.role, context.trigger_owner);
      assert.notEqual(context.role, "manager");
      assert.deepEqual((await db.query("SELECT role::text,status::text FROM org_members WHERE id=$1", [member])).rows,
        [{ role: "manager", status: "active" }]);
      assert.equal((await db.query("SELECT app.b056_member_paused($1,$2) AS paused", [org, user])).rows[0].paused, false);
      const stamp = randomUUID();
      await db.query(`INSERT INTO audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action)
        VALUES($1,auth.uid(),current_user,'auth_events',$2,'insert')`, [org, stamp]);
      assert.deepEqual((await db.query("SELECT actor_role,actor_user_id FROM audit_log WHERE org_id=$1 AND row_id=$2", [org, stamp])).rows,
        [{ actor_role: context.role, actor_user_id: user }], `flag enabled=${enabled}`);
    } finally { await db.query("ROLLBACK"); }
  }
});

test("DR-1 DB AC4/AC6 q9 audit keeps tenant and legacy staff attribution across tx, svc, raw SQL and standalone writeAudit", async () => {
  // Staff contact audits retain the current_user stamp from the existing SECURITY DEFINER trigger.
  const contactAuditRole = (await db.query(`SELECT pg_get_userbyid(p.proowner)::text AS role
    FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
    WHERE t.tgrelid='public.contacts'::regclass AND t.tgname='trg_contacts_audit'`)).rows[0].role;
  for (const persona of ["tenant", "staff", "tenant", "staff"] as const) {
    path = persona === "tenant" ? "/t" : "/m";
    const expectedRole = persona === "tenant" ? "tenant" : contactAuditRole;
    const stamp = randomUUID();
    const auditWork = async (c: Client) => {
      // fn_audit / specialised contact trigger must not record the definer owner or staff role in /t.
      await c.query("UPDATE contacts SET display_name=$1 WHERE id=$2", [stamp, contact]);
      await c.query(`INSERT INTO audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action)
        VALUES($1,$2,'manager','auth_events',$3,'insert'),($1,$2,'staff','auth_events',$3,'insert')`, [org, user, stamp]);
      await writeAudit(org, user, stamp, {}, c);
    };
    if (persona === "staff") await svc(user, auditWork);
    else {
      // A server-owned bounded audit operation, not a privileged svc callback.
      await db.query("BEGIN");
      try {
        await db.query("SELECT set_config('request.jwt.claim.sub',$1,true)", [user]);
        await projectTenantPersona(db, hash, { orgId: org, tenantPersonaContactId: contact });
        await auditWork(db); await db.query("COMMIT");
      } catch (error) { await db.query("ROLLBACK"); throw error; }
    }
    if (persona === "staff") {
      await tx(user, c => c.query("UPDATE contacts SET display_name=$1 WHERE id=$2", [stamp + "-tx", contact]), { orgId: org, environment: "live" });
    }
    await recordAudit({ orgId: org, actorUserId: user, actorRole: "manager" },
      { table: "auth_events", rowId: stamp, action: "insert", eventType: stamp });
    await writeAudit(org, user, stamp);
    const direct = (await db.query("SELECT actor_role FROM audit_log WHERE org_id=$1 AND row_id=$2 ORDER BY id", [org, stamp])).rows;
    // Staff standalone auth events historically use 'app'; no tenant request may inherit it or 'manager'.
    assert.deepEqual(direct.map(r => r.actor_role), persona === "tenant"
      ? ["tenant", "tenant", "tenant", "tenant", "tenant"] : ["manager", "staff", "app", "manager", "app"]);
    const triggered = (await db.query(`SELECT actor_role,actor_user_id FROM audit_log
      WHERE org_id=$1 AND table_name='contacts' AND row_id=$2 AND new_row->>'display_name' IN ($3,$4)`,
    [org, contact, stamp, stamp + "-tx"])).rows;
    assert.equal(triggered.length, persona === "staff" ? 2 : 1);
    for (const row of triggered) assert.deepEqual(row, { actor_role: expectedRole, actor_user_id: user });
  }
  path = "/m";
});

test("DR-1 DB AC4 tenant payment insert audit and unchanged history reader work for a dual-role principal", async () => {
  path = "/t";
  await db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"tenant_payment_history":true}'::jsonb WHERE id=$1`, [org]);
  await db.query(`INSERT INTO platform_settings(key,value) VALUES('tenant_payment_history',$1::jsonb)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [JSON.stringify({ enabled: true, allowed_org_ids: [org] })]);
  const s = await requestSession(); assert.ok(s); assert.equal(s.kind, "tenant");
  const payment = randomUUID();
  await tx(user, c => c.query(`INSERT INTO payments(id,org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by)
    SELECT $1,org_id,property_id,id,$3,'TWD',100,'2090-01-01','bank_transfer','submitted','tenant_portal',$4 FROM leases WHERE id=$2`,
  [payment, ownLease, contact, user]), { orgId: org, environment: "live", tenantPersonaContactId: contact });
  assert.deepEqual((await db.query("SELECT actor_user_id,actor_role FROM audit_log WHERE table_name='payments' AND row_id=$1 AND action='insert'", [payment])).rows,
    [{ actor_user_id: user, actor_role: "tenant" }]);
  const result = await tenantPaymentHistory(s, ownLease, { view: "current", reportId: payment, turn: true });
  assert.equal(result.state, "ready");
  if (result.state !== "ready") throw new Error("expected ready");
  assert.equal(result.reports.length, 1);
  assert.equal(result.reports[0].id, payment);
  assert.deepEqual(result.reports[0].original, { state: "available", amountMinor: 100, currency: "TWD", paidOn: "2090-01-01" });
  assert.equal((await tenantPaymentHistory(s, otherLease, { view: "current" })).state, "unavailable");
  assert.equal((await tenantPaymentHistory(s, foreignLease, { view: "current" })).state, "unavailable");
  path = "/m";
  const staff = await requestSession(); assert.ok(staff);
  assert.equal((await tenantPaymentHistory(staff, ownLease, { view: "current" })).state, "unavailable");
});

import { requireOrgScope } from './org-guard';
import { guardEffectiveSession, withEffectiveAuthority } from './b017-custom-role-governance';
import { rememberTenantSession } from './tenant-execution';

async function pauseMember() {
  await db.query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='pricing_trial'`, [org]);
  // app.b056_enabled also needs the org override.
  await db.query(`UPDATE organizations SET feature_flags=coalesce(feature_flags,'{}'::jsonb)||'{"pricing_trial":true}'::jsonb WHERE id=$1`, [org]);
  await db.query(`INSERT INTO app.b056_org_trials(org_id,trial_plan,trial_source,trial_started_at,trial_ends_at)
    VALUES($1,'standard','settings',now()-interval '15 days',now()-interval '1 day')`, [org]);
  assert.equal((await db.query('SELECT app.b056_member_paused($1,$2) AS paused', [org,user])).rows[0].paused, true);
}
for (const change of ['flag OFF', 'expired flag', 'archived contact', 'paused member', 'revoked session', 'after without headers'] as const) {
  test(`DR-1 R6 DB unadapted readSessionOn -> tx/guard/svc: ${change}`, async () => {
    // Deliberately do NOT call withTenantPersona here.
    const s = (await readSessionOn(db, { touch: false })).session;
    assert.ok(s); assert.equal(s.kind, 'tenant'); assert.equal(s.tenantPersonaContactId, undefined);
    if (change === 'flag OFF') await setFlag({ ...flag, enabled: false });
    if (change === 'expired flag') await setFlag({ ...flag, expires_at: '2020-01-01T00:00:00Z' });
    if (change === 'archived contact') await db.query('UPDATE contacts SET archived_at=now() WHERE id=$1', [contact]);
    if (change === 'paused member') await pauseMember();
    if (change === 'revoked session') await db.query('UPDATE auth_sessions SET revoked_at=now() WHERE id=$1', [sessionId]);
    if (change === 'after without headers') noHeaders = true;
    if (change === 'flag OFF' || change === 'expired flag') {
      // Flag OFF/expired: a mixed-role tenant Session behaves exactly as on origin/main (legacy, no persona).
      let ran = 0; const legacy = async (c: Client) => { ran++;
        assert.equal((await c.query("SELECT coalesce(current_setting('app.dual_role_tenant',true),'') AS m")).rows[0].m, ''); };
      await tx(user, legacy, requireOrgScope(s)); await svc(user, legacy, { scope: requireOrgScope(s) });
      assert.equal(ran, 2); return;
    }
    const fn = async () => assert.fail('unadmitted tenant callback ran');
    await assert.rejects(tx(user, fn, requireOrgScope(s)), /errors.forbidden/);
    await assert.rejects(svc(user, fn, { scope: requireOrgScope(s) }), /errors.forbidden/);
    // The guard opens no transaction; it carries the tenant kind to the guarded legacy hand-built scope.
    await guardEffectiveSession(s,null);
    await assert.rejects(tx(user, fn, { orgId: s.orgId, environment: s.environment }), /errors.forbidden/);
    await assert.rejects(svc(user, fn), /errors.forbidden/);
    rememberTenantSession(undefined);
  });
}
test('DR-1 R5 DB genuine tenant-only works with flag OFF and without request headers', async () => {
  requestToken = otherToken;
  const s = (await readSessionOn(db,{touch:false})).session;
  assert.ok(s); assert.equal(s.kind,'tenant'); assert.equal(s.tenantPersonaContactId,undefined);
  await setFlag({ ...flag, enabled: false });
  for (const absent of [false,true]) {
    noHeaders = absent;
    const rows: { rows: { id: string }[] } = await tx(otherUser, async c => withEffectiveAuthority(c,s,null,
      () => c.query<{id:string}>('SELECT id FROM contacts WHERE id=$1',[otherContact])), requireOrgScope(s));
    assert.deepEqual(rows.rows,[{id:otherContact}]);
    await guardEffectiveSession(s,null);
    await svc(otherUser, async c => assert.equal((await c.query('SELECT current_user AS role')).rows[0].role,'service_role'), {scope:requireOrgScope(s)});
    rememberTenantSession(undefined);
  }
});

test('DR-1 R5 DB current and B086 gateways: own lease only, org, forged GUCs, anonymous uid', async () => {
  const check = async (c: Client, expected: boolean) => {
    const r = (await c.query(`SELECT app.dual_role_tenant_current($1,$2) AS current,
      app.b086_tenant($1,$3,$2) AS own, app.b086_tenant($1,$4,$2) AS other,
      app.b086_tenant($5,$6,$2) AS foreign_org, app.dual_role_tenant_current($5,$2) AS foreign_current`, [org,user,ownLease,otherLease,foreignOrg,foreignLease])).rows[0];
    assert.deepEqual(r, { current:expected, own:expected, other:false, foreign_org:false, foreign_current:false });
  };
  // app.b086_tenant is reached only from definer gateways (no client EXECUTE): evaluate it as its owner,
  // with the transaction-local persona GUCs exactly as a gateway sees them.
  await db.query('BEGIN');
  try {
    await db.query("SELECT set_config('request.jwt.claim.sub',$1,true)",[user]);
    await projectTenantPersona(db,hash,{orgId:org,tenantPersonaContactId:contact});
    await check(db,true);
  } finally { await db.query('ROLLBACK'); }
  await db.query('BEGIN');
  try {
    await db.query("SELECT set_config('request.jwt.claim.sub',$1,true)",[user]);
    await db.query(`SELECT set_config('app.dual_role_tenant','true',true),set_config('app.active_role','tenant',true),
      set_config('app.active_org_id',$1,true),set_config('app.dual_role_contact',$2,true),set_config('app.session_id',$3,true)`,[org,otherContact,sessionId]);
    await check(db,false);
    await db.query("SELECT set_config('request.jwt.claim.sub','',true)");
    assert.equal((await db.query('SELECT app.dual_role_tenant_current($1,$2) AS ok',[org,user])).rows[0].ok,false);
  } finally { await db.query('ROLLBACK'); }
});
for (const change of ['paused','revoked','expired','archived'] as const) {
  test(`DR-1 R5 DB current/B086 revalidate ${change} at runtime`, async () => {
    await db.query('BEGIN');
    try {
      await db.query("SELECT set_config('request.jwt.claim.sub',$1,true)",[user]);
      await projectTenantPersona(db,hash,{orgId:org,tenantPersonaContactId:contact});
      if (change==='paused') await pauseMember();
      if (change==='revoked') await db.query('UPDATE auth_sessions SET revoked_at=now() WHERE id=$1',[sessionId]);
      if (change==='archived') await db.query('UPDATE contacts SET archived_at=now() WHERE id=$1',[contact]);
      if (change==='expired') await setFlag({...flag,expires_at:'2020-01-01T00:00:00Z'});
      assert.deepEqual((await db.query('SELECT app.dual_role_tenant_current($1,$2) AS current,app.b086_tenant($1,$3,$2) AS tenant',[org,user,ownLease])).rows[0],{current:false,tenant:false});
    } finally { await db.query('ROLLBACK'); }
  });
}
test('DR-1 R5 DB dual role in A and tenant-only in B, with B flag OFF/ON and A contact unarchived', async () => {
  for (const enabled of [false,true]) {
    await db.query('BEGIN');
    try {
      await db.query("UPDATE organizations SET feature_flags=jsonb_build_object('dual_role_tenant_persona',$2::boolean) WHERE id=$1",[foreignOrg,enabled]);
      await setFlag({...flag,allowed_org_ids:[org,foreignOrg]});
      const resolved = await identity({preferredOrg:foreignOrg});
      assert.equal(resolved?.kind,'tenant'); assert.equal(resolved?.orgId,org);
      assert.equal((await db.query('SELECT archived_at IS NULL AS live FROM contacts WHERE id=$1',[contact])).rows[0].live,true);
      await db.query("SELECT set_config('request.jwt.claim.sub',$1,true)",[user]);
      // Not staff of B: a tenant-kind session for B is admitted as tenant-only; staff of A: never tenant-only in A.
      assert.equal((await db.query('SELECT app.dual_role_tenant_only($1,$2) AS only',[foreignOrg,user])).rows[0].only,true);
      assert.equal((await db.query('SELECT app.dual_role_tenant_only($1,$2) AS only',[org,user])).rows[0].only,false);
      await projectTenantPersona(db,hash,{orgId:org,tenantPersonaContactId:contact});
      assert.equal((await db.query('SELECT app.b086_tenant($1,$2,$3) AS ok',[foreignOrg,foreignLease,user])).rows[0].ok,false);
    } finally { await db.query('ROLLBACK'); }
  }
});

test('DR-1 R6 DB a tenant Session of org A cannot reach tenant-only admission through a scope for org B or an unknown org', async () => {
  const s = (await readSessionOn(db,{touch:false})).session; assert.ok(s); assert.equal(s.kind,'tenant');
  noHeaders = true; // no request decision: only the carried Session / scope kind remains
  const fn = async () => assert.fail('cross-org tenant callback ran');
  for (const other of [foreignOrg, randomUUID()]) {
    await guardEffectiveSession(s, null);
    await assert.rejects(svc(user, fn, { scope: { orgId: other, environment: 'live' } }), /errors.forbidden/);
    await assert.rejects(tx(user, fn, { pin: false }), /errors.forbidden/);
    rememberTenantSession(undefined);
  }
  // The authority wrapper re-proves on the client it is given, even one from a transaction that admitted nobody.
  await assert.rejects(tx(user, c => withEffectiveAuthority(c, s, null, fn), { orgId: org, environment: 'live' }), /errors.forbidden/);
});

test('DR-1 R5 DB svc tenant callback is authenticated with no staff context or foreign rows', async () => {
  const s = (await readSessionOn(db,{touch:false})).session; assert.ok(s);
  await svc(user,async c => {
    const r=(await c.query(`SELECT current_user AS role, current_setting('request.jwt.claim.role',true) AS claim,
      nullif(current_setting('app.context_revision',true),'') AS revision,
      (SELECT count(*)::int FROM app.b041_session_context()) AS contexts,
      (SELECT count(*)::int FROM org_members) AS members,
      (SELECT count(*)::int FROM contacts WHERE org_id=$1) AS foreign_rows`,[foreignOrg])).rows[0];
    assert.deepEqual(r,{role:'authenticated',claim:'authenticated',revision:null,contexts:0,members:0,foreign_rows:0});
  },{scope:requireOrgScope(s)});
  await assert.rejects(svc(user,c=>c.query(`INSERT INTO audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action)
    VALUES($1,$2,'manager','contacts','probe','insert')`,[org,user]),{scope:requireOrgScope(s)}));
});

test('DR-1 R5 DB negative WITH CHECK writes; identical flag-OFF writes with and without the floors', async () => {
  // Test-local permissive INSERT policies isolate WITH CHECK from legacy grants.
  // They and all attempted rows are rolled back; RLS remains enabled throughout.
  await db.query('BEGIN');
  try {
    await db.query('DELETE FROM profiles WHERE id=$1',[otherUser]);
    const probes = [
      { table:'contacts', sql:"INSERT INTO contacts(org_id,is_tenant,display_name) VALUES($1,true,'floor probe')", args:[foreignOrg] },
      { table:'org_members', sql:"INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'maintenance','active')", args:[org,otherUser] },
      { table:'profiles', sql:"INSERT INTO profiles(id,display_name) VALUES($1,'floor probe')", args:[otherUser] },
    ];
    for (const p of probes) await db.query(`CREATE POLICY dr5_probe ON public.${p.table} FOR INSERT TO authenticated WITH CHECK (true)`);
    await db.query("SELECT set_config('request.jwt.claim.sub',$1,true)",[user]);
    for (const p of probes) {
      await db.query('SAVEPOINT negative');
      try {
        await projectTenantPersona(db,hash,{orgId:org,tenantPersonaContactId:contact});
        await asApiRole(db,'authenticated');
        await assert.rejects(db.query(p.sql,p.args),e=>(e as {code:string}).code==='42501',p.table);
      } finally { await db.query('ROLLBACK TO SAVEPOINT negative'); }
    }
    // Flag OFF: every probe has the same outcome (rows written, or the same legacy error) with the DR-1 floors
    // present and with them dropped, so the floors change nothing while the flag is OFF.
    await setFlag({...flag,enabled:false});
    const outcomes: Record<string,string[]> = { floors:[], dropped:[] };
    for (const baseline of [false,true]) {
      for (const p of probes) {
        await db.query('SAVEPOINT off_baseline');
        try {
          if (baseline) {
            for (const [table,policy] of [['contacts','dual_role_org_floor'],['org_members','dual_role_org_floor'],
              ['org_members','dual_role_member_floor'],['profiles','dual_role_profile_floor']]) {
              await db.query(`DROP POLICY ${policy} ON public.${table}`);
            }
          }
          await asApiRole(db,'authenticated');
          try { outcomes[baseline ? 'dropped' : 'floors'].push(`${p.table}:rows=${(await db.query(p.sql,p.args)).rowCount}`); }
          catch (e) { outcomes[baseline ? 'dropped' : 'floors'].push(`${p.table}:${(e as {code:string}).code}:${(e as Error).message}`); }
        } finally { await db.query('ROLLBACK TO SAVEPOINT off_baseline'); }
      }
    }
    assert.deepEqual(outcomes.floors, outcomes.dropped);
    assert.ok(outcomes.floors.some(o => o.endsWith('rows=1')), `at least one probe writes with the flag OFF: ${outcomes.floors}`);
  } finally { await db.query('ROLLBACK'); }
});
test('DR-1 R5 DB flag OFF contacts audit trigger is unchanged; forged tenant marker cannot rewrite actor_role', async () => {
  await setFlag({...flag,enabled:false});
  path='/m';
  const owner=(await db.query(`SELECT pg_get_userbyid(p.proowner) AS role FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
    WHERE t.tgrelid='public.contacts'::regclass AND t.tgname='trg_contacts_audit'`)).rows[0].role;
  const stamp=randomUUID();
  await tx(user,c=>c.query('UPDATE contacts SET display_name=$1 WHERE id=$2',[stamp,contact]),{orgId:org,environment:'live'});
  assert.deepEqual((await db.query("SELECT actor_role FROM audit_log WHERE table_name='contacts' AND row_id=$1 AND new_row->>'display_name'=$2",[contact,stamp])).rows,[{actor_role:owner}]);
  await db.query('BEGIN');
  try {
    await db.query(`SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.dual_role_tenant','true',true),
      set_config('app.active_role','tenant',true),set_config('app.active_org_id',$2,true),
      set_config('app.dual_role_contact',$3,true),set_config('app.session_id',$4,true)`,[user,org,otherContact,sessionId]);
    await db.query("INSERT INTO audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action) VALUES($1,$2,'unchanged','auth_events',$3,'insert')",[org,user,stamp]);
    assert.deepEqual((await db.query("SELECT actor_role FROM audit_log WHERE table_name='auth_events' AND row_id=$1",[stamp])).rows,[{actor_role:'unchanged'}]);
  } finally { await db.query('ROLLBACK'); }
});


test('DR-1 R5 DB login audit accepts the minted bearer before an incoming session cookie exists', async () => {
  path='/login'; portal='tenant'; requestToken=undefined;
  await recordAudit({orgId:org,actorUserId:user,actorRole:'app',bearerHash:hash},
    {table:'auth_events',rowId:'minted',action:'insert',eventType:'sign_in'});
  assert.deepEqual((await db.query("SELECT actor_role FROM audit_log WHERE table_name='auth_events' AND row_id='minted' AND org_id=$1",[org])).rows,[{actor_role:'tenant'}]);
});
