import "next/dist/server/node-environment-baseline";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import Module from "node:module";
import test from "node:test";
import { Client } from "pg";
import { isValidElement, type ReactNode } from "react";
import { svc } from "./db";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { loadVendorCase, vendorCaseEstimate, vendorCaseReportReady, vendorCaseRevision, vendorCaseStage, type VendorCase } from "./b105-vendor-case";
import { loadTicketEstimatesV3, loadVendorEstimateView } from "./b066-estimate-versions";
import { managerVendorEstimates, submitVendorEstimate, vendorEstimateContext } from "./vendor-estimates";
import { hashVendorToken } from "./vendor-repair-rules";
import type { Session } from "./types";
import { ApprovalPanel } from "../app/m/tickets/[id]/approval-panel";
import { VendorEstimatePanel } from "../app/m/tickets/[id]/vendor-estimate-panel";

// B-066 (VF-2) on a disposable database: the three readers changed in place by 20261121180000, through the real
// gateways and writers (no pg mock). Story IDs: VEN-19-AC1, AC2, AC3, AC4, AC7, AC8, AC10, AC11; MGT-123-AC1, AC5,
// AC6, AC7. Design note r3.1 §8.1-§8.4 (T-C2-RUN, T-AC4, T-AC10b, T-AC11, T-AC6, T-EMG, T-CLOSED, Class B).
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
const session = randomUUID(), accountantSession = randomUUID(), foreignSession = randomUUID();
const THRESHOLD = 432100; // distinctive, so a leak of the captured threshold is visible in any JSON
const ORG_FLAGS = { vendor_dispatch: true, vendor_link: true, brand_v2: true, brand_v3: true, vendor_job_v3: true, repair_approvals: true, vendor_estimates: true };
let property: string, currency: string, minorUnit: number, principal: string;
type Fixture = { org: string; ticket: string; job: string; token: string; contact: string };

const staff = (userId: string, sessionId: string, patch: Partial<Session> = {}): Session => ({ userId, orgId: ORG_ID, liveOrgId: ORG_ID, sessionId,
  email: "staff@demo", name: "Staff", kind: "staff", role: "admin", environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, ...patch });
const admin = () => staff(USERS.admin, session);

async function setPlatform(key: string, orgs: string[], enabled = true) {
  await db.query(`INSERT INTO public.platform_settings(key,value) VALUES($1,$2::jsonb)
    ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`, [key, JSON.stringify({ enabled, allowed_org_ids: orgs })]);
}
async function orgFlags(org: string, patch: Record<string, unknown>) {
  await db.query("UPDATE public.organizations SET feature_flags=feature_flags||$2::jsonb WHERE id=$1", [org, JSON.stringify(patch)]);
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
  await db.query("UPDATE public.organizations SET plan_tier='beta' WHERE id=ANY($1::uuid[])", [[ORG_ID, ORG2_ID]]);
  for (const org of [ORG_ID, ORG2_ID]) await orgFlags(org, ORG_FLAGS);
  for (const key of ["vendor_job_v3", "vendor_link", "repair_approvals", "vendor_estimates"]) await setPlatform(key, [ORG_ID, ORG2_ID]);
  const row = (await db.query(`SELECT po.id,po.property_id,p.currency::text currency,r.minor_unit,c.user_id::text principal
    FROM public.property_owners po
    JOIN public.contacts c ON c.org_id=po.org_id AND c.id=po.owner_contact_id
    JOIN public.properties p ON p.org_id=po.org_id AND p.id=po.property_id
    JOIN public.organizations o ON o.id=po.org_id
    JOIN app.b013_regional_defaults r ON r.country_code=o.country_code::text AND r.currency=p.currency
    WHERE po.org_id=$1 AND c.user_id=$2 AND c.is_owner AND c.archived_at IS NULL
      AND p.archived_at IS NULL ORDER BY po.id LIMIT 1`, [ORG_ID, USERS.owner])).rows[0];
  assert.ok(row);
  property = row.property_id; currency = row.currency.trim(); minorUnit = row.minor_unit; principal = row.principal;
  await db.query(`UPDATE public.property_owners SET effective_from=CURRENT_DATE-1,effective_to=CURRENT_DATE
    WHERE org_id=$1 AND property_id=$2 AND id<>$3`, [ORG_ID, property, row.id]);
  await db.query(`UPDATE public.property_owners SET repair_approval_threshold_minor=$2,
    effective_from=CURRENT_DATE-1,effective_to=NULL WHERE id=$1`, [row.id, THRESHOLD]);
  for (const [id, user] of [[session, USERS.admin], [accountantSession, USERS.accountant], [foreignSession, USERS.coastAdmin]]) {
    await db.query(`INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at)
      VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`, [id, user, randomUUID()]);
  }
});

test.after(async () => {
  try { if (db) await db.end(); } finally { await clone?.cleanup(); }
});

async function fixture(contact?: string, ticket?: string): Promise<Fixture> {
  const job = randomUUID(), token = randomBytes(32).toString("base64url");
  const vendor = contact ?? (await db.query(`INSERT INTO public.contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade)
    VALUES($1,true,$2,'+886900000001','plumbing') RETURNING id::text`, [ORG_ID, `B-066 vendor ${randomUUID().slice(0, 8)}`])).rows[0].id as string;
  const id = ticket ?? randomUUID();
  if (!ticket) {
    const inserted = await db.query(`INSERT INTO public.maintenance_tickets
      (id,org_id,ticket_number,property_id,category,priority,status,title,cost_bearer,owner_approval,assigned_vendor_contact_id)
      SELECT $1,$2,(SELECT coalesce(max(ticket_number),0)+1 FROM public.maintenance_tickets WHERE org_id=$2),
        $3,category,priority,'assigned','浴室天花板滴水',cost_bearer,owner_approval,$4
      FROM public.maintenance_tickets WHERE org_id=$2 ORDER BY id LIMIT 1`, [id, ORG_ID, property, vendor]);
    assert.equal(inserted.rowCount, 1);
  } else {
    await db.query("UPDATE public.repair_vendor_jobs SET active=false WHERE ticket_id=$1", [id]);
    await db.query("UPDATE public.maintenance_tickets SET assigned_vendor_contact_id=$2 WHERE id=$1", [id, vendor]);
  }
  await db.query(`INSERT INTO public.repair_vendor_jobs
    (id,org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,created_by,
     scope,sharing_approved_at,sharing_approved_by,shared_description,vendor_contact_id)
    VALUES($1,$2,$3,$4,'+886900000001','平日白天',$5,clock_timestamp()+interval '1 day',NULL,
     'case_collaboration',clock_timestamp(),NULL,'浴室天花板滴水',$6)`,
  [job, ORG_ID, id, ticket ? "林師傅" : "陳師傅", hashVendorToken(token), vendor]);
  await db.query("INSERT INTO public.repair_vendor_secrets(job_id,token) VALUES($1,$2)", [job, token]);
  return { org: ORG_ID, ticket: id, job, token, contact: vendor };
}
function accept(f: Fixture) {
  return svc(null, async client => (await client.query("SELECT app.b105_vendor_decide($1,false,$2::uuid,'accepted',NULL,NULL) r",
    [hashVendorToken(f.token), randomUUID()])).rows[0].r);
}
async function headId(f: Fixture) {
  return (await db.query("SELECT current_version_id::text id FROM app.b013_estimate_heads WHERE org_id=$1 AND ticket_id=$2", [ORG_ID, f.ticket])).rows[0]?.id ?? null;
}
async function submit(f: Fixture, amountMinor: number, workScope = "更換止水墊片") {
  const result = await submitVendorEstimate(f.token, { requestId: randomUUID(), expectedHeadId: await headId(f), amountMinor: BigInt(amountMinor),
    currency, minorUnit, workScope, evidence: [] });
  assert.equal(result.status, "recorded", JSON.stringify(result));
  return String(result.version_id);
}
async function decide(f: Fixture, version: string, decision: "approved" | "rejected" | "more_information", reason: string | null = null) {
  await db.query(`INSERT INTO app.b013_estimate_decisions(org_id,ticket_id,version_id,decision,decided_by,reason)
    VALUES($1,$2,$3,$4,$5,$6)`, [ORG_ID, f.ticket, version, decision, principal, reason]);
}
async function emergency(f: Fixture, version: string) {
  await db.query(`INSERT INTO app.b013_repair_emergencies(org_id,ticket_id,version_id,category,reason,authorized_photo_snapshot,authorized_by)
    VALUES($1,$2,$3,'water','Synthetic emergency',$4::jsonb,$5)`, [ORG_ID, f.ticket, version, JSON.stringify([{ id: randomUUID() }]), USERS.admin]);
}
async function beforePhoto(f: Fixture) {
  const file = randomUUID();
  const r = await svc(null, async client => (await client.query("SELECT app.b105_vendor_attach_photo($1,false,$2::uuid,$3,'before.jpg','image/jpeg',100,'before') r",
    [hashVendorToken(f.token), file, `org/${f.org}/tickets/${f.ticket}/${file}.jpg`])).rows[0].r);
  assert.equal(r.status, "recorded", JSON.stringify(r));
}
async function ready(f: Fixture): Promise<VendorCase> {
  const loaded = await loadVendorCase(f.token);
  assert.equal(loaded?.state, "ready", JSON.stringify(loaded));
  return (loaded as { value: VendorCase }).value;
}
/** The work guard's answer for a completion-type change (ticket to in_progress), rolled back either way. */
async function guardAllows(f: Fixture) {
  await db.query("BEGIN");
  try {
    await db.query("UPDATE public.maintenance_tickets SET status='in_progress' WHERE id=$1", [f.ticket]);
    return true;
  } catch (error) {
    assert.equal((error as { code?: string }).code, "40001", String(error));
    return false;
  } finally { await db.query("ROLLBACK"); }
}
async function rawContext(f: Fixture) {
  return (await db.query("SELECT app.b026_vendor_estimate_context($1) r", [hashVendorToken(f.token)])).rows[0].r;
}
async function rawCase(f: Fixture) {
  return (await db.query("SELECT app.b105_vendor_case($1,false) r", [hashVendorToken(f.token)])).rows[0].r;
}

test("T-C2-RUN (Codex r3): variable_conflict is error, and an accepted EST-enabled case returns its estimate under and over the threshold", async () => {
  assert.equal((await db.query("SELECT current_setting('plpgsql.variable_conflict') v")).rows[0].v, "error");
  for (const amount of [400000, 600000]) {
    const f = await fixture();
    await accept(f);
    await submit(f, amount);
    const value = await ready(f);
    assert.ok(value.estimate, "C2 ran without an ambiguous reference");
    assert.equal(value.estimate.state, amount > THRESHOLD ? "pending_approval" : "policy_qualified");
    assert.equal(value.ownerWaitVersion, amount > THRESHOLD ? 1 : null, "the existing ownerWaitVersion block still runs in the same call");
    assert.equal(value.estimate.jobVersionNo, 1);
    assert.equal(value.estimate.workAllowed, amount <= THRESHOLD);
    assert.equal((await loadVendorEstimateView(f.token))?.versions.length, 1);
    const rows = await managerVendorEstimates(admin(), f.ticket) as unknown as Record<string, unknown>[];
    assert.deepEqual(Object.keys(rows[0]).sort(), ["amountMinor", "currency", "isCurrent", "jobVersionNo", "minorUnit", "photos", "state", "submittedAt",
      "timezone", "vendorJobId", "vendorName", "versionId", "versionNo", "workScope"]);
  }
});

test("VEN-19-AC2 / AC7: complete response shapes; submittedAt and timezone are the stored values; nothing else is sent", async () => {
  const f = await fixture();
  await accept(f);
  const v1 = await submit(f, 400000, "更換止水墊片");
  const v2 = await submit(f, 600000, "更換止水墊片＋天花板局部修補");
  const context = await rawContext(f);
  assert.deepEqual(Object.keys(context).sort(), ["currency", "headId", "minorUnit", "photos", "timezone", "versions"]);
  assert.equal(context.timezone, (await db.query("SELECT timezone FROM public.properties WHERE id=$1", [property])).rows[0].timezone);
  assert.deepEqual(context.versions.map((v: Record<string, unknown>) => Object.keys(v).sort()), Array(2).fill(["amountMinor", "currency", "isCurrent",
    "jobVersionNo", "minorUnit", "returnReason", "state", "submittedAt", "workScope"]));
  const stored = (await db.query("SELECT id::text, to_jsonb(submitted_at) at FROM app.b013_estimate_versions WHERE id=ANY($1::uuid[]) ORDER BY version_no", [[v1, v2]])).rows;
  assert.deepEqual(context.versions.map((v: { jobVersionNo: string; state: string; isCurrent: boolean; amountMinor: string; submittedAt: string; returnReason: unknown }) =>
    [v.jobVersionNo, v.state, v.isCurrent, v.amountMinor, v.submittedAt, v.returnReason]),
  [["2", "pending_approval", true, "600000", stored[1].at, null], ["1", "superseded", false, "400000", stored[0].at, null]]);
  const value = await rawCase(f);
  assert.deepEqual(Object.keys(value).sort(), ["agreedCompletionOn", "closed", "company", "decision", "estimate", "estimates", "ownerWaitVersion", "photos", "scheduledOn"]);
  assert.deepEqual(Object.keys(value.estimate).sort(), ["amountMinor", "currency", "isCurrent", "jobVersionNo", "minorUnit", "returnReason", "state", "submittedAt",
    "timezone", "workAllowed"]);
  const rows = await managerVendorEstimates(admin(), f.ticket) as unknown as { versionId: string; submittedAt: string; timezone: string }[];
  assert.deepEqual(rows.map(row => [row.versionId, row.submittedAt, row.timezone]), [[v2, stored[1].at, context.timezone], [v1, stored[0].at, context.timezone]]);
});

test("T-AC4 (VEN-19-AC4 / GS-52): every revision is a new row; under the threshold opens work, over it goes to the owner", async () => {
  const f = await fixture();
  await accept(f);
  const v1 = await submit(f, 400000);
  assert.equal((await ready(f)).estimate?.state, "policy_qualified");
  assert.equal(await guardAllows(f), true);
  const row1 = (await db.query("SELECT row_to_json(v)::text r FROM app.b013_estimate_versions v WHERE id=$1", [v1])).rows[0].r;
  await submit(f, 300000);
  assert.equal((await ready(f)).estimate?.jobVersionNo, 2);
  assert.equal((await db.query("SELECT row_to_json(v)::text r FROM app.b013_estimate_versions v WHERE id=$1", [v1])).rows[0].r, row1, "v1 unchanged");
  const v3 = await submit(f, 600000);
  const waiting = await ready(f);
  assert.deepEqual([waiting.estimate?.state, waiting.estimate?.jobVersionNo, vendorCaseStage(waiting), await guardAllows(f)], ["pending_approval", 3, "owner_wait", false]);
  await decide(f, v3, "approved");
  assert.deepEqual([(await ready(f)).estimate?.state, await guardAllows(f)], ["approved", true]);
  const approvedRow = (await db.query("SELECT row_to_json(v)::text r FROM app.b013_estimate_versions v WHERE id=$1", [v3])).rows[0].r;
  await submit(f, 700000);
  assert.deepEqual([(await ready(f)).estimate?.state, await guardAllows(f)], ["pending_approval", false]);
  assert.equal((await db.query("SELECT row_to_json(v)::text r FROM app.b013_estimate_versions v WHERE id=$1", [v3])).rows[0].r, approvedRow);
  assert.deepEqual((await loadVendorEstimateView(f.token))?.versions.map(v => [v.jobVersionNo, v.state]),
    [[4, "pending_approval"], [3, "superseded"], [2, "superseded"], [1, "superseded"]]);
});

test("T-AC10b (Codex r2 BLOCKING): approval, then a 處理前 photo, then a revision over the threshold", async () => {
  for (const decided of [false, true]) {
    const f = await fixture();
    await accept(f);
    const v1 = await submit(f, decided ? 600000 : 400000);
    if (decided) await decide(f, v1, "approved");
    await beforePhoto(f);
    const progressed = await ready(f);
    assert.equal(vendorCaseReportReady(progressed), true);
    assert.equal(vendorCaseRevision(progressed), "other", "其他 › 再送一版 stays once work has progressed");
    assert.equal(vendorCaseEstimate(progressed, true), null, "回報完工 keeps the primary");
    await submit(f, 650000);
    const after = await ready(f);
    assert.deepEqual([vendorCaseStage(after), vendorCaseReportReady(after), vendorCaseRevision(after), await guardAllows(f)], ["owner_wait", false, "outline", false]);
    assert.equal((await db.query("SELECT count(*)::int n FROM app.b013_estimate_versions WHERE ticket_id=$1", [f.ticket])).rows[0].n, 2);
  }
});

test("T-AC11 / T-EMG: a returned head carries the owner's reason to this vendor only; an emergency keeps work allowed", async () => {
  for (const decision of ["rejected", "more_information"] as const) {
    const f = await fixture();
    await accept(f);
    const v1 = await submit(f, 600000);
    await decide(f, v1, decision, "R-7731 想先看看只換墊片");
    const value = await ready(f);
    assert.deepEqual([value.estimate?.state, value.estimate?.returnReason, value.estimate?.workAllowed], [decision, "R-7731 想先看看只換墊片", false]);
    assert.equal((await loadVendorEstimateView(f.token))?.versions[0].returnReason, "R-7731 想先看看只換墊片");
    await beforePhoto(f);
    const blocked = await ready(f);
    assert.deepEqual([vendorCaseReportReady(blocked), vendorCaseEstimate(blocked, false), vendorCaseRevision(blocked), await guardAllows(f)], [false, "returned", "solid", false]);
    assert.doesNotMatch(JSON.stringify(await managerVendorEstimates(admin(), f.ticket)), /R-7731/, "the manager compare never shows the reason");
    await submit(f, 650000);
    const resent = await loadVendorEstimateView(f.token);
    assert.deepEqual(resent?.versions.map(v => [v.state, v.returnReason]), [["pending_approval", null], ["superseded", null]], "a revised return carries no reason");
  }
  const g = await fixture();
  await accept(g);
  const v1 = await submit(g, 600000);
  await emergency(g, v1);
  await decide(g, v1, "rejected", "R-EMG");
  await beforePhoto(g);
  const value = await ready(g);
  assert.deepEqual([value.estimate?.state, value.estimate?.workAllowed], ["rejected", true]);
  const allowed = (await db.query("SELECT app.b013_dispatch_allowed($1,$2) a", [ORG_ID, v1])).rows[0].a;
  assert.equal(allowed, true, "workAllowed is the work guard's own predicate");
  assert.deepEqual([vendorCaseReportReady(value), vendorCaseEstimate(value, true), vendorCaseRevision(value), await guardAllows(g)], [true, null, "other", true],
    "completion is not newly hidden for an emergency-authorised case");
});

test("T-AC6 (MGT-123-AC6): after a re-dispatch each vendor job numbers from 1; job B never sees job A's versions or reason", async () => {
  const a = await fixture();
  await accept(a);
  const va = await submit(a, 600000, "A scope");
  await decide(a, va, "rejected", "R-LEAK-A-5512");
  const b = await fixture(undefined, a.ticket);
  await accept(b);
  assert.equal((await ready(b)).estimate, null, "job B has no own version yet: 填估價");
  await submit(b, 400000, "B scope");
  const view = await loadVendorEstimateView(b.token);
  assert.deepEqual(view?.versions.map(v => [v.jobVersionNo, v.workScope]), [[1, "B scope"]]);
  assert.doesNotMatch(JSON.stringify(await rawContext(b)) + JSON.stringify(await rawCase(b)), /R-LEAK-A-5512|A scope/);
  const rows = await managerVendorEstimates(admin(), a.ticket) as unknown as { jobVersionNo: string; vendorJobId: string; vendorName: string; versionNo: string }[];
  assert.deepEqual(rows.map(row => [row.versionNo, row.jobVersionNo, row.vendorJobId, row.vendorName]), [["2", "1", b.job, "林師傅"], ["1", "1", a.job, "陳師傅"]]);
});

test("T-CLOSED (Codex r2): a closed or cancelled case keeps its read-only response with estimate null; a reopen brings it back", async () => {
  for (const status of ["closed", "cancelled"]) {
    const f = await fixture();
    await accept(f);
    await submit(f, 400000);
    await db.query("UPDATE public.maintenance_tickets SET status=$2 WHERE id=$1", [f.ticket, status]);
    const value = await rawCase(f);
    assert.equal(value.closed, true);
    assert.equal(value.estimate, null, status);
    assert.deepEqual(Object.keys(value).sort(), ["agreedCompletionOn", "closed", "company", "decision", "estimate", "estimates", "ownerWaitVersion", "photos", "scheduledOn"]);
    await assert.rejects(rawContext(f), (error: { code?: string }) => error.code === "42501");
    await db.query("UPDATE public.maintenance_tickets SET status='assigned' WHERE id=$1", [f.ticket]);
    assert.equal((await rawCase(f)).estimate?.state, "policy_qualified", "reopened");
  }
});

test("Class B: reassigned, revoked or expired tokens and foreign orgs read nothing; manager sessions and roles are enforced", async () => {
  const f = await fixture();
  await accept(f);
  await submit(f, 600000);
  const g = await fixture();
  await db.query("UPDATE public.repair_vendor_jobs SET revoked_at=clock_timestamp() WHERE id=$1", [g.job]);
  const h = await fixture();
  await db.query("UPDATE public.repair_vendor_jobs SET expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1", [h.job]);
  const k = await fixture();
  await db.query("UPDATE public.maintenance_tickets SET assigned_vendor_contact_id=$2 WHERE id=$1", [k.ticket, f.contact]);
  for (const bad of [g, h, k]) {
    assert.equal(await rawCase(bad), null);
    await assert.rejects(rawContext(bad), (error: { code?: string }) => error.code === "42501");
  }
  const audits = async () => (await db.query("SELECT count(*)::int n FROM public.audit_log WHERE event_type='vendor_estimate_comparison' AND row_id=$1", [f.ticket])).rows[0].n;
  const before = await audits();
  await assert.rejects(managerVendorEstimates(staff(USERS.admin, randomUUID()), f.ticket), "an unknown or revoked session");
  await assert.rejects(managerVendorEstimates(staff(USERS.coastAdmin, foreignSession, { orgId: ORG2_ID, liveOrgId: ORG2_ID }), f.ticket), "foreign org");
  await assert.rejects(managerVendorEstimates(staff(USERS.accountant, accountantSession, { role: "accountant" }), f.ticket), "P-ACC");
  await assert.rejects(db.query("SELECT app.b026_manager_estimates($1,$1,'live',$2,$3)", [ORG_ID, accountantSession, f.ticket]),
    (error: { code?: string }) => error.code === "42501", "the SQL gateway refuses P-ACC on its own");
  assert.equal(await audits(), before, "refusals write no audit row");
  assert.deepEqual(await loadTicketEstimatesV3(staff(USERS.accountant, accountantSession, { role: "accountant" }), f.ticket), { state: "off" });
});

test("no threshold, owner identity, deciders or other reasons ever reach the vendor", async () => {
  const f = await fixture();
  await accept(f);
  const v1 = await submit(f, 600000);
  await decide(f, v1, "approved", "R-APPROVED-9911");
  await submit(f, 700000);
  const ids = (await db.query(`SELECT designated_ownership_id::text a, designated_contact_id::text b, designated_principal_id::text c, submitted_by::text d
    FROM app.b013_estimate_versions WHERE id=$1`, [v1])).rows[0];
  const vendor = JSON.stringify(await rawContext(f)) + JSON.stringify(await rawCase(f));
  for (const forbidden of ["threshold", String(THRESHOLD), "4,321", "R-APPROVED-9911", "versionNo\"", ids.a, ids.b, ids.c, ids.d]) {
    assert.ok(!vendor.includes(forbidden), forbidden);
  }
  assert.doesNotMatch(JSON.stringify(await managerVendorEstimates(admin(), f.ticket)), new RegExp(`${THRESHOLD}|R-APPROVED-9911`));
});

test("legacy exceptions, pinned on purpose: headId may be another job's version after a re-dispatch; ownerWaitVersion follows the ticket head", async () => {
  const a = await fixture();
  await accept(a);
  const va = await submit(a, 600000);
  const b = await fixture(undefined, a.ticket);
  await accept(b);
  assert.equal((await rawContext(b)).headId, va, "submit needs it as the expected head");
  const value = await ready(b);
  assert.equal(value.ownerWaitVersion, 1, "ticket-level, unchanged");
  assert.equal(value.estimate, null);
  assert.equal(vendorCaseRevision(value), null, "RV-JOB shows no link or revision for another job's head");
});

test("ACL and definer: all three functions keep SECURITY DEFINER, search_path, owner and service-role-only EXECUTE", async () => {
  const rows = (await db.query(`SELECT p.proname, p.prosecdef, p.proconfig, pg_get_userbyid(p.proowner) owner,
      has_function_privilege('anon', p.oid, 'EXECUTE') anon, has_function_privilege('authenticated', p.oid, 'EXECUTE') auth,
      has_function_privilege('service_role', p.oid, 'EXECUTE') service
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='app' AND p.proname IN ('b026_vendor_estimate_context','b026_manager_estimates','b105_vendor_case') ORDER BY p.proname`)).rows;
  const owner = (await db.query("SELECT pg_get_userbyid(proowner) o FROM pg_proc WHERE proname='b105_vendor_case_admitted'")).rows[0].o;
  assert.deepEqual(rows.map(r => [r.proname, r.prosecdef, r.proconfig, r.owner, r.anon, r.auth, r.service]), [
    ["b026_manager_estimates", true, ["search_path=pg_catalog, app"], owner, false, false, true],
    ["b026_vendor_estimate_context", true, ["search_path=pg_catalog, app"], owner, false, false, true],
    ["b105_vendor_case", true, ["search_path=pg_catalog, pg_temp"], owner, false, false, true],
  ]);
});

test("§4.1: the V3J probe takes no row lock and writes nothing", async () => {
  const f = await fixture();
  await accept(f);
  const snapshot = async () => (await db.query(`SELECT md5(coalesce(string_agg(row_to_json(r)::text,'' ORDER BY row_to_json(r)::text),'')) h
    FROM public.repair_vendor_secrets r`)).rows[0].h + (await db.query("SELECT count(*) n FROM public.audit_log")).rows[0].n;
  const before = await snapshot();
  await db.query("BEGIN");
  try {
    assert.equal((await db.query("SELECT app.b105_vendor_case_admitted($1,false) r", [hashVendorToken(f.token)])).rows[0].r, true);
    const locks = (await db.query(`SELECT locktype, mode FROM pg_locks WHERE pid=pg_backend_pid()
      AND (locktype='transactionid' OR (locktype='relation' AND mode<>'AccessShareLock'))`)).rows;
    assert.deepEqual(locks, [], "no write and no row-level lock");
  } finally { await db.query("ROLLBACK"); }
  assert.equal(await snapshot(), before);
});

/** The B-013 history cards import "server-only" (a Next build marker absent outside Next); resolve it to a builtin. */
function allowServerOnly() {
  const loader = Module as unknown as { _resolveFilename: (request: string, ...rest: unknown[]) => string };
  const original = loader._resolveFilename;
  loader._resolveFilename = function (request: string, ...rest: unknown[]) {
    return request === "server-only" ? "util" : original.call(this, request, ...rest);
  };
  return () => { loader._resolveFilename = original; };
}

async function renderEstimateChildren(node: ReactNode): Promise<void> {
  if (Array.isArray(node)) { for (const child of node) await renderEstimateChildren(child); }
  else if (isValidElement<{ children?: ReactNode }>(node)) {
    if (node.type === VendorEstimatePanel) await VendorEstimatePanel(node.props as Parameters<typeof VendorEstimatePanel>[0]);
    else await renderEstimateChildren(node.props.children);
  }
}

test("§4.2 manager: one view writes exactly one audit row; the 3.0 card suppresses the v2 panel; a failed read writes none", async () => {
  const f = await fixture();
  await accept(f);
  await submit(f, 400000); // under the threshold: no B-013 owner history card is rendered here
  const audits = async () => (await db.query("SELECT count(*)::int n FROM public.audit_log WHERE event_type='vendor_estimate_comparison' AND row_id=$1", [f.ticket])).rows[0].n;
  const start = await audits();
  const restore = allowServerOnly();
  try {
    const v3 = await loadTicketEstimatesV3(admin(), f.ticket);
    assert.equal(v3.state, "ready");
    await renderEstimateChildren(await ApprovalPanel({ session: admin(), ticketId: f.ticket, estimatesV3: true }));
    assert.equal(await audits(), start + 1, "3.0 card on: one audit row, the v2 panel does not read");
    await renderEstimateChildren(await ApprovalPanel({ session: admin(), ticketId: f.ticket }));
    assert.equal(await audits(), start + 2, "OFF path: today's v2 panel and its one audit row");
    const failed = await loadTicketEstimatesV3(admin(), f.ticket, { brandV3: async () => true, guard: async (s: Session) => s,
      policy: async () => ({ approvals: true, estimates: true }), read: async () => { throw new Error("db"); } } as unknown as Parameters<typeof loadTicketEstimatesV3>[2]);
    assert.equal(failed.state, "unavailable");
    assert.equal(await audits(), start + 2);
    await orgFlags(ORG_ID, { brand_v3: false });
    try { assert.deepEqual(await loadTicketEstimatesV3(admin(), f.ticket), { state: "off" }, "brand_v3 OFF"); }
    finally { await orgFlags(ORG_ID, { brand_v3: true }); }
    await orgFlags(ORG_ID, { vendor_job_v3: false });
    try { assert.equal((await loadTicketEstimatesV3(admin(), f.ticket)).state, "ready", "vendor_job_v3 plays no part in m-est"); }
    finally { await orgFlags(ORG_ID, { vendor_job_v3: true }); }
    await orgFlags(ORG_ID, { vendor_estimates: false });
    try {
      assert.deepEqual(await loadTicketEstimatesV3(admin(), f.ticket), { state: "off" }, "estimates OFF");
      assert.equal(await vendorEstimateContext(f.token), null);
      assert.equal((await rawCase(f)).estimate, null, "EST OFF: no estimate on the case");
    } finally { await orgFlags(ORG_ID, { vendor_estimates: true }); }
  } finally { restore(); }
});
