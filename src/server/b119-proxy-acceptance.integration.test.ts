import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { governCustomRole, resolveCustomRoleSession } from "./b017-custom-role-governance";
import { decideVendorCase, loadVendorCase } from "./b105-vendor-case";
import { loadProxyAcceptanceContext, parseProxyAcceptanceInput, recordProxyAcceptance, type ProxyAcceptanceInput } from "./b119-vendor-acceptance";
import { svc } from "./db";
import { FlowError } from "./errors";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";
import { hashVendorToken, newVendorToken } from "./vendor-repair-rules";

// B-119 slice B1 on a cloned disposable database: the real app.b119_* gateways, the real B-105 vendor gateway (Q-M2),
// the real B-011 / B-017 admission. MGT-152-AC4/AC5/AC6, Q-M2 (CoS 12/05). Synthetic users only; nothing is sent.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
const ORG_FLAGS = { vendor_dispatch: true, vendor_link: true, brand_v2: true, brand_v3: true, vendor_job_v3: true, vendor_proxy_acceptance: true };
const ON = (org = ORG_ID) => ({ enabled: true, allowed_org_ids: [org] });
const brandEnv = process.env.BRAND_V2;
type Role = "admin" | "manager" | "accountant" | "maintenance";
const staff: Partial<Record<Role, Session>> = {};
type Fixture = { ticket: string; job: string; token: string; contact: string };

async function setPlatform(key: string, value: unknown) {
  await db.query(`INSERT INTO public.platform_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`,
    [key, JSON.stringify(value)]);
}
async function orgFlags(org: string, patch: Record<string, unknown>) {
  await db.query("UPDATE public.organizations SET feature_flags=feature_flags||$2::jsonb WHERE id=$1", [org, JSON.stringify(patch)]);
}
async function sessionRow(user: string) {
  const id = randomUUID();
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')",
    [id, user, hash(randomUUID())]);
  return id;
}
function staffSession(user: string, role: Role, sessionId: string, org = ORG_ID): Session {
  return { userId: user, sessionId, orgId: org, liveOrgId: org, role, kind: "staff", name: "Staff", email: "staff@example.test",
    environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
}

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
  delete process.env.BRAND_V2;
  await db.query("UPDATE public.organizations SET plan_tier='beta' WHERE id=ANY($1::uuid[])", [[ORG_ID, ORG2_ID]]);
  for (const org of [ORG_ID, ORG2_ID]) await orgFlags(org, ORG_FLAGS);
  for (const k of ["vendor_job_v3", "vendor_link"]) await setPlatform(k, { enabled: true, allowed_org_ids: [ORG_ID, ORG2_ID] });
  await setPlatform("vendor_proxy_acceptance", ON());
  for (const role of ["admin", "manager", "accountant", "maintenance"] as const) {
    staff[role] = staffSession(USERS[role], role, await sessionRow(USERS[role]));
  }
});

test.after(async () => {
  if (brandEnv === undefined) delete process.env.BRAND_V2; else process.env.BRAND_V2 = brandEnv;
  try { if (db) await db.end(); } finally { await clone?.cleanup(); }
});

/** A dispatched repair (status assigned) with the assigned vendor's live case-collaboration job and no decision yet. */
async function fixture(opts: { org?: string; scheduledOn?: string | null } = {}): Promise<Fixture> {
  const org = opts.org ?? ORG_ID;
  const ticket = randomUUID(), job = randomUUID(), token = newVendorToken();
  const contact = (await db.query(`INSERT INTO public.contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade)
    VALUES($1,true,$2,'+886900000119','plumbing') RETURNING id::text`, [org, `B-119 師傅 ${randomUUID().slice(0, 6)}`])).rows[0].id as string;
  const place = (await db.query("SELECT id FROM public.properties WHERE org_id=$1 AND archived_at IS NULL ORDER BY id LIMIT 1", [org])).rows[0].id;
  assert.equal((await db.query(`INSERT INTO public.maintenance_tickets
    (id,org_id,ticket_number,property_id,category,priority,status,title,cost_bearer,owner_approval,assigned_vendor_contact_id,scheduled_on)
    SELECT $1,$2,(SELECT coalesce(max(ticket_number),0)+1 FROM public.maintenance_tickets WHERE org_id=$2),
      $3,category,priority,'assigned','熱水器不熱',cost_bearer,owner_approval,$4,$6::date
    FROM public.maintenance_tickets WHERE org_id=$5 ORDER BY id LIMIT 1`,
  [ticket, org, place, contact, ORG_ID, opts.scheduledOn ?? null])).rowCount, 1);
  await db.query(`INSERT INTO public.repair_vendor_jobs
    (id,org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,created_by,
     scope,sharing_approved_at,sharing_approved_by,shared_description,vendor_contact_id)
    VALUES($1,$2,$3,'B-119 vendor','+886900000119','平日白天',$4,clock_timestamp()+interval '1 day',$6,
     'case_collaboration',clock_timestamp(),NULL,'熱水器不熱',$5)`, [job, org, ticket, hashVendorToken(token), contact, USERS.admin]);
  return { ticket, job, token, contact };
}
const input = (f: Fixture, patch: Partial<ProxyAcceptanceInput> = {}): ProxyAcceptanceInput =>
  ({ ticketId: f.ticket, jobId: f.job, requestId: randomUUID(), source: "phone", agreedOn: null, note: null, ...patch });
const forbidden = (e: unknown) => e instanceof FlowError && e.key === "errors.forbidden";
const sqlCode = (e: unknown) => (e as { cause?: { code?: string } }).cause?.code ?? (e as { code?: string }).code;
const count = async (sql: string, params: unknown[]) => Number((await db.query(sql, params)).rows[0].n);
const events = (f: Fixture) => count("SELECT count(*) n FROM app.b119_vendor_acceptance_events WHERE vendor_job_id=$1", [f.job]);
const audits = (f: Fixture) => count("SELECT count(*) n FROM public.audit_log WHERE row_id=$1 AND event_type='vendor_acceptance_recorded'", [f.ticket]);
const decision = async (f: Fixture) => (await db.query(
  "SELECT decision,acceptance_origin,proxy_event_id::text,superseded_at IS NOT NULL superseded,agreed_completion_on::text agreed FROM app.b105_vendor_job_decisions WHERE vendor_job_id=$1",
  [f.job])).rows[0] as { decision: string; acceptance_origin: string; proxy_event_id: string | null; superseded: boolean; agreed: string | null } | undefined;
/** Every outbound queue (as B-095 / B-097): B1 sends and queues nothing. */
const OUTBOUND = ["app.b013_repair_event_outbox", "app.b028_delivery_attempts", "app.b028_notification_events", "app.b028_center_events",
  "app.b038_repair_pushes", "public.deliveries", "public.email_log", "public.line_push_usage", "public.messages", "public.notifications"];
async function outbound() {
  const out: Record<string, string> = {};
  for (const table of OUTBOUND) out[table] = (await db.query(`SELECT count(*)::text n FROM ${table}`)).rows[0].n;
  return out;
}

test("MGT-152-AC4/AC5: admin and manager record 師傅已接 on the vendor's behalf — proxy origin, immutable event, one audit row, nothing sent", async () => {
  const before = await outbound();
  for (const role of ["admin", "manager"] as const) {
    const f = await fixture({ scheduledOn: "2026-12-10" });
    const ctx = await loadProxyAcceptanceContext(staff[role]!, f.ticket);
    assert.deepEqual(ctx && { ...ctx, vendorName: "" }, { eligible: true, jobId: f.job, vendorName: "", scheduledOn: "2026-12-10" }, role);
    const r = await recordProxyAcceptance(staff[role]!, input(f, { source: "line", agreedOn: "2026-12-12", note: "電話確認" }));
    assert.equal(r.status, "recorded", role);
    const d = await decision(f);
    assert.deepEqual({ ...d, proxy_event_id: d?.proxy_event_id && "set" }, { decision: "accepted", acceptance_origin: "staff_proxy",
      proxy_event_id: "set", superseded: false, agreed: "2026-12-12" }, role);
    const e = (await db.query(`SELECT kind,actor_user_id::text actor,source,note,agreed_completion_on::text agreed,
      recorded_at BETWEEN clock_timestamp()-interval '1 minute' AND clock_timestamp() fresh FROM app.b119_vendor_acceptance_events WHERE vendor_job_id=$1`, [f.job])).rows;
    assert.deepEqual(e, [{ kind: "staff_proxy_accepted", actor: USERS[role], source: "line", note: "電話確認", agreed: "2026-12-12", fresh: true }]);
    const a = (await db.query("SELECT actor_user_id::text actor,new_row FROM public.audit_log WHERE row_id=$1 AND event_type='vendor_acceptance_recorded'", [f.ticket])).rows;
    assert.equal(a.length, 1);
    assert.equal(a[0].actor, USERS[role]);
    assert.equal(a[0].new_row.source, "line");
    assert.ok(!JSON.stringify(a[0].new_row).includes("電話確認"), "no note text in the audit row");
    // The vendor's own case now reads as accepted (the job moved past 接單 exactly as a direct accept).
    const vendorCase = await loadVendorCase(f.token);
    assert.equal(vendorCase?.state === "ready" ? vendorCase.value.decision : null, "accepted");
    assert.deepEqual(await loadProxyAcceptanceContext(staff[role]!, f.ticket), { eligible: false });
  }
  assert.deepEqual(await outbound(), before, "0 outbound");
});

test("MGT-152-AC1: source and date are optional; no client time is accepted; the date cannot precede the scheduled visit", async () => {
  const f = await fixture({ scheduledOn: "2026-12-10" });
  assert.equal((await recordProxyAcceptance(staff.manager!, input(f, { agreedOn: "2026-12-09" }))).status, "rejected_invalid");
  assert.equal(await events(f), 0);
  assert.equal((await recordProxyAcceptance(staff.manager!, input(f, { source: null, agreedOn: null }))).status, "recorded");
  assert.equal(parseProxyAcceptanceInput({ ...input(f), recordedAt: "2026-01-01T00:00:00Z" }), null, "an operation time from the client is refused");
  assert.equal(parseProxyAcceptanceInput({ ...input(f), source: "email" }), null);
  assert.equal(parseProxyAcceptanceInput({ ...input(f), agreedOn: "2026-02-30" }), null);
});

test("MGT-152-AC1: accountant and maintenance are refused (403); nothing is read or written", async () => {
  for (const role of ["accountant", "maintenance"] as const) {
    const f = await fixture();
    await assert.rejects(() => recordProxyAcceptance(staff[role]!, input(f)), forbidden, role);
    assert.equal(await loadProxyAcceptanceContext(staff[role]!, f.ticket), null, role);
    assert.equal(await events(f), 0, role);
    assert.equal(await decision(f), undefined, role);
  }
});

test("visibility: owner, tenant, vendor token holder, anonymous and another organization are refused", async () => {
  const f = await fixture();
  const sql = (user: string | null, sessionId: string, org: string) => svc(user, async client => (await client.query(
    "SELECT app.b119_staff_record_acceptance($1,$1,'live',$2,false,$3,$4,$5::uuid,'phone',NULL,NULL) r", [org, sessionId, f.ticket, f.job, randomUUID()])).rows[0].r);
  // An owner and a tenant: users without an admin/manager membership, with a live session of their own.
  const portal = (await db.query(`SELECT c.user_id::text u FROM public.contacts c WHERE c.org_id=$1 AND c.user_id IS NOT NULL
    AND NOT EXISTS(SELECT 1 FROM public.org_members m WHERE m.user_id=c.user_id AND m.org_id=$1 AND m.role::text IN ('admin','manager'))
    ORDER BY c.is_tenant DESC, c.id LIMIT 2`, [ORG_ID])).rows.map(r => r.u as string);
  assert.ok(portal.length >= 1, "a seeded portal user");
  for (const user of [...portal, USERS.owner]) {
    await assert.rejects(() => sql(user, randomUUID(), ORG_ID).then(() => undefined), (e: unknown) => sqlCode(e) === "42501", user);
    await assert.rejects(async () => sql(user, await sessionRow(user), ORG_ID), (e: unknown) => sqlCode(e) === "42501", user);
  }
  // The vendor holds only a token: the staff gateway has no caller identity for it.
  await assert.rejects(() => sql(null, randomUUID(), ORG_ID), (e: unknown) => sqlCode(e) === "42501");
  // An admin of ORG_ID cannot reach ORG2's ticket, and ORG2's admin cannot reach this one.
  const other = await fixture({ org: ORG2_ID });
  await assert.rejects(() => recordProxyAcceptance(staff.admin!, { ...input(other) }), forbidden);
  await assert.rejects(() => sql(USERS.admin, staff.admin!.sessionId, ORG2_ID), (e: unknown) => sqlCode(e) === "42501");
  // anon and authenticated have no EXECUTE; service_role has.
  const acl = (await db.query(`SELECT has_function_privilege('anon',p.oid,'EXECUTE') anon,has_function_privilege('authenticated',p.oid,'EXECUTE') auth,
    has_function_privilege('service_role',p.oid,'EXECUTE') svc,p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='app' AND p.proname LIKE 'b119_%' ORDER BY p.proname`)).rows;
  for (const row of acl) {
    assert.equal(row.anon || row.auth, false, row.proname);
    // Spec-Change B-119 B2 (MGT-152-AC4/AC5): the three evidence gateways (prepare, bytes, read) join the two B1 gateways.
    assert.equal(row.svc, ["b119_staff_record_acceptance", "b119_staff_acceptance_context",
      "b119_evidence_prepare", "b119_evidence_bytes", "b119_evidence_read"].includes(row.proname), row.proname);
  }
  assert.equal(await events(f) + await events(other), 0);
});

test("flag: vendor_proxy_acceptance OFF (org flag, platform switch or allowlist) is a 403 and nothing is written", async () => {
  const f = await fixture();
  const restore = async () => { await orgFlags(ORG_ID, { vendor_proxy_acceptance: true }); await setPlatform("vendor_proxy_acceptance", ON()); };
  try {
    for (const off of [
      () => orgFlags(ORG_ID, { vendor_proxy_acceptance: false }),
      () => setPlatform("vendor_proxy_acceptance", { enabled: false, allowed_org_ids: [ORG_ID] }),
      () => setPlatform("vendor_proxy_acceptance", { enabled: true, allowed_org_ids: [] }),
    ]) {
      await restore(); await off();
      await assert.rejects(() => recordProxyAcceptance(staff.admin!, input(f)), forbidden);
      assert.equal(await loadProxyAcceptanceContext(staff.admin!, f.ticket), null);
    }
  } finally { await restore(); }
  assert.equal(await events(f), 0);
  assert.equal(await audits(f), 0);
});

test("custom role: a manager whose assigned custom role lacks tickets.update is refused; one that has it records", async () => {
  const saved = process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
  process.env.CUSTOM_ROLES_ORG_ALLOWLIST = JSON.stringify([ORG_ID]);
  await setPlatform("custom_roles", ON());
  await orgFlags(ORG_ID, { custom_roles: true });
  try {
    for (const [grants, ok] of [[["props.view"], false], [["tickets.update", "props.view"], true]] as const) {
      const user = randomUUID();
      await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [user, `${user}@example.invalid`]);
      await db.query("INSERT INTO public.org_members(org_id,user_id,role,status) VALUES($1,$2,'manager','active')", [ORG_ID, user]);
      const member = (await db.query("SELECT id::text FROM public.org_members WHERE org_id=$1 AND user_id=$2", [ORG_ID, user])).rows[0].id;
      const role = await governCustomRole(staff.admin!, { operation: "create", grants: [...grants], requestId: randomUUID() } as never) as { roleId: string };
      await governCustomRole(staff.admin!, { operation: "assign", roleId: role.roleId, memberId: member, requestId: randomUUID() } as never);
      const s = await resolveCustomRoleSession(staffSession(user, "manager", await sessionRow(user)));
      const f = await fixture();
      if (ok) assert.equal((await recordProxyAcceptance(s, input(f))).status, "recorded");
      else {
        await assert.rejects(() => recordProxyAcceptance(s, input(f)), forbidden);
        assert.equal(await events(f), 0);
      }
    }
  } finally {
    await setPlatform("custom_roles", { enabled: false, allowed_org_ids: [] });
    await db.query("UPDATE public.organizations SET feature_flags=feature_flags - 'custom_roles' WHERE id=$1", [ORG_ID]);
    if (saved === undefined) delete process.env.CUSTOM_ROLES_ORG_ALLOWLIST; else process.env.CUSTOM_ROLES_ORG_ALLOWLIST = saved;
  }
});

test("MGT-152-AC6: a job that moved on is refused 'rejected_state' (decided, reassigned, revoked); a closed ticket is 'rejected_closed'", async () => {
  const cases: [string, (f: Fixture) => Promise<unknown>, string][] = [
    ["vendor accepted directly", f => decideVendorCase(f.token, { requestId: randomUUID(), decision: "accepted", agreedOn: null, reason: null }), "rejected_state"],
    ["vendor declined", f => decideVendorCase(f.token, { requestId: randomUUID(), decision: "declined", agreedOn: null, reason: "太遠" }), "rejected_state"],
    ["reassigned to another vendor", async f => db.query(`UPDATE public.maintenance_tickets SET assigned_vendor_contact_id=(SELECT id FROM public.contacts
      WHERE org_id=$2 AND is_vendor AND id<>$3 ORDER BY id LIMIT 1) WHERE id=$1`, [f.ticket, ORG_ID, f.contact]), "rejected_state"],
    ["dispatch revoked", f => db.query("UPDATE public.repair_vendor_jobs SET active=false,revoked_at=now() WHERE id=$1", [f.job]), "rejected_state"],
    ["closed", f => db.query("UPDATE public.maintenance_tickets SET status='closed',closed_at=now() WHERE id=$1", [f.ticket]), "rejected_closed"],
  ];
  for (const [name, move, expected] of cases) {
    const f = await fixture();
    await move(f);
    const proxyEventsBefore = await count("SELECT count(*) n FROM app.b119_vendor_acceptance_events WHERE vendor_job_id=$1 AND kind='staff_proxy_accepted'", [f.job]);
    assert.equal((await recordProxyAcceptance(staff.manager!, input(f))).status, expected, name);
    assert.equal(await count("SELECT count(*) n FROM app.b119_vendor_acceptance_events WHERE vendor_job_id=$1 AND kind='staff_proxy_accepted'", [f.job]),
      proxyEventsBefore, name);
  }
  // A stale job id (not the ticket's active job) is refused the same way.
  const f = await fixture();
  assert.equal((await recordProxyAcceptance(staff.manager!, input(f, { jobId: randomUUID() }))).status, "rejected_state");
});

test("context read (Gemini MINOR 2): eligible only for the open job; moved-on is not eligible; other actors and orgs read nothing", async () => {
  const f = await fixture({ scheduledOn: "2026-12-10" });
  const ctx = await loadProxyAcceptanceContext(staff.manager!, f.ticket);
  const contactName = (await db.query("SELECT display_name FROM public.contacts WHERE id=$1", [f.contact])).rows[0].display_name;
  assert.deepEqual(ctx, { eligible: true, jobId: f.job, vendorName: contactName, scheduledOn: "2026-12-10" }, "the vendor contact's current name");
  for (const role of ["accountant", "maintenance"] as const) assert.equal(await loadProxyAcceptanceContext(staff[role]!, f.ticket), null, role);
  const owner: Session = { ...staffSession(USERS.owner, "admin", await sessionRow(USERS.owner)), kind: "owner", role: null } as unknown as Session;
  assert.equal(await loadProxyAcceptanceContext(owner, f.ticket), null, "owner");
  const other = await fixture({ org: ORG2_ID });
  assert.equal(await loadProxyAcceptanceContext(staff.admin!, other.ticket), null, "another organization's ticket");
  await decideVendorCase(f.token, { requestId: randomUUID(), decision: "accepted", agreedOn: null, reason: null });
  assert.deepEqual(await loadProxyAcceptanceContext(staff.manager!, f.ticket), { eligible: false }, "vendor already accepted");
  const closed = await fixture();
  await db.query("UPDATE public.maintenance_tickets SET status='closed',closed_at=now() WHERE id=$1", [closed.ticket]);
  assert.deepEqual(await loadProxyAcceptanceContext(staff.manager!, closed.ticket), { eligible: false }, "closed");
});

test("another real ticket's job id is refused; a replay after the ticket closed still returns the first answer", async () => {
  const a = await fixture(), b = await fixture();
  assert.equal((await recordProxyAcceptance(staff.admin!, input(a, { jobId: b.job }))).status, "rejected_state");
  assert.equal(await events(a) + await events(b), 0);
  const first = input(a);
  const recorded = await recordProxyAcceptance(staff.admin!, first);
  assert.equal(recorded.status, "recorded");
  await db.query("UPDATE public.maintenance_tickets SET status='closed',closed_at=now() WHERE id=$1", [a.ticket]);
  const again = await recordProxyAcceptance(staff.admin!, first);
  assert.deepEqual(again, { ...recorded, replayed: true });
  assert.equal(await events(a), 1);
  assert.equal(await audits(a), 1);
});

test("MGT-152-AC6 replay: the same request returns its first answer (one event, one audit row), even after the vendor declined; another payload conflicts", async () => {
  const f = await fixture();
  const first = input(f, { note: "LINE 上說好了" });
  const a = await recordProxyAcceptance(staff.manager!, first);
  const b = await recordProxyAcceptance(staff.manager!, first);
  assert.equal(a.status, "recorded");
  assert.deepEqual(b, { ...a, replayed: true });
  assert.equal(await events(f), 1);
  assert.equal(await audits(f), 1);
  assert.equal((await recordProxyAcceptance(staff.manager!, { ...first, note: "改了" })).status, "rejected_conflict");
  assert.equal((await recordProxyAcceptance(staff.admin!, first)).status, "rejected_conflict", "another actor with the same request id");
  await decideVendorCase(f.token, { requestId: randomUUID(), decision: "declined", agreedOn: null, reason: null });
  assert.deepEqual(await recordProxyAcceptance(staff.manager!, first), { ...a, replayed: true }, "a lost answer stays discoverable");
});

test("Q-M2: the vendor's 確定不接 after a proxy acceptance supersedes it — declined, both events kept, the state of a direct decline; replay safe", async () => {
  const f = await fixture({ scheduledOn: "2026-12-10" });
  const before = await outbound();
  const proxy = await recordProxyAcceptance(staff.manager!, input(f, { agreedOn: "2026-12-11" }));
  assert.equal(proxy.status, "recorded");
  const declineRequest = randomUUID();
  const declined = await decideVendorCase(f.token, { requestId: declineRequest, decision: "declined", agreedOn: null, reason: "那天沒空" });
  assert.deepEqual(declined, { status: "recorded", decision: "declined", replayed: false });
  const d = await decision(f);
  assert.deepEqual({ decision: d?.decision, origin: d?.acceptance_origin, superseded: d?.superseded, agreed: d?.agreed },
    { decision: "declined", origin: "staff_proxy", superseded: true, agreed: null });
  const rows = (await db.query(`SELECT kind,supersedes_id::text sup,decline_reason,agreed_completion_on::text agreed,id::text
    FROM app.b119_vendor_acceptance_events WHERE vendor_job_id=$1 ORDER BY recorded_at,id`, [f.job])).rows;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].kind, "staff_proxy_accepted");
  assert.equal(rows[0].agreed, "2026-12-11", "the proxy event keeps the agreed date");
  assert.deepEqual([rows[1].kind, rows[1].sup, rows[1].decline_reason], ["vendor_declined_after_proxy", rows[0].id, "那天沒空"]);
  // The state a direct decline leaves: the vendor still reads the case at its declined stage; the job is not revoked;
  // the ticket stays dispatchable for 重新派工.
  const vendorCase = await loadVendorCase(f.token);
  assert.equal(vendorCase?.state === "ready" ? vendorCase.value.decision : null, "declined");
  const job = (await db.query("SELECT active,revoked_at IS NULL live FROM public.repair_vendor_jobs WHERE id=$1", [f.job])).rows[0];
  assert.deepEqual(job, { active: true, live: true });
  assert.equal((await db.query("SELECT status::text s FROM public.maintenance_tickets WHERE id=$1", [f.ticket])).rows[0].s, "assigned");
  // Replays of the decline and a repeat of the same decision return recorded; accepting again conflicts.
  for (const requestId of [declineRequest, randomUUID()]) {
    assert.deepEqual(await decideVendorCase(f.token, { requestId, decision: "declined", agreedOn: null, reason: "那天沒空" }),
      { status: "recorded", decision: "declined", replayed: true });
  }
  assert.deepEqual(await decideVendorCase(f.token, { requestId: randomUUID(), decision: "accepted", agreedOn: null, reason: null }),
    { status: "rejected_conflict" });
  assert.equal(await events(f), 2, "one superseding event only");
  // Staff cannot record a second proxy acceptance on the declined job.
  assert.equal((await recordProxyAcceptance(staff.manager!, input(f))).status, "rejected_state");
  assert.deepEqual(await outbound(), before, "0 outbound (the staff bell is slice B4)");
});

test("Q-M2 scope: a vendor's own acceptance keeps the B-105 rule — a later decline conflicts and nothing is superseded", async () => {
  const f = await fixture();
  assert.equal((await decideVendorCase(f.token, { requestId: randomUUID(), decision: "accepted", agreedOn: null, reason: null })).status, "recorded");
  assert.deepEqual(await decideVendorCase(f.token, { requestId: randomUUID(), decision: "declined", agreedOn: null, reason: null }),
    { status: "rejected_conflict" });
  const d = await decision(f);
  assert.deepEqual([d?.decision, d?.acceptance_origin, d?.superseded], ["accepted", "vendor_direct", false]);
  assert.equal(await events(f), 0);
});

test("history is append-only; the B-105 decision changes only by the Q-M2 supersede", async () => {
  const f = await fixture();
  assert.equal((await recordProxyAcceptance(staff.manager!, input(f))).status, "recorded");
  for (const sql of [
    "UPDATE app.b119_vendor_acceptance_events SET note='x' WHERE vendor_job_id=$1",
    "DELETE FROM app.b119_vendor_acceptance_events WHERE vendor_job_id=$1",
    "UPDATE app.b119_requests SET payload='{}' WHERE vendor_job_id=$1",
    "DELETE FROM app.b119_requests WHERE vendor_job_id=$1",
    "UPDATE app.b105_vendor_job_decisions SET agreed_completion_on='2027-01-01' WHERE vendor_job_id=$1",
    "UPDATE app.b105_vendor_job_decisions SET acceptance_origin='vendor_direct',proxy_event_id=NULL WHERE vendor_job_id=$1",
    "UPDATE app.b105_vendor_job_decisions SET decision='declined',agreed_completion_on=NULL WHERE vendor_job_id=$1",
  ]) {
    await assert.rejects(() => db.query(sql, [f.job]), (e: unknown) => ["55000", "P0001", "23514"].includes(String(sqlCode(e))), sql);
  }
  // A direct decision is not changed by any UPDATE either.
  const g = await fixture();
  await decideVendorCase(g.token, { requestId: randomUUID(), decision: "accepted", agreedOn: null, reason: null });
  await assert.rejects(() => db.query("UPDATE app.b105_vendor_job_decisions SET decision='declined',superseded_at=now(),agreed_completion_on=NULL WHERE vendor_job_id=$1", [g.job]),
    (e: unknown) => ["55000", "23514"].includes(String(sqlCode(e))));
  const tables = (await db.query(`SELECT c.relname,c.relrowsecurity rls,has_table_privilege('service_role',c.oid,'SELECT') svc,
    has_table_privilege('authenticated',c.oid,'SELECT') auth FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='app' AND c.relname IN ('b119_vendor_acceptance_events','b119_requests') ORDER BY c.relname`)).rows;
  assert.deepEqual(tables, [
    { relname: "b119_requests", rls: true, svc: false, auth: false },
    { relname: "b119_vendor_acceptance_events", rls: true, svc: false, auth: false },
  ]);
});
