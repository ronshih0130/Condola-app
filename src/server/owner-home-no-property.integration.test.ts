import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { ownerHomeEstimates } from "./owner-home-v3";
import { APPROVAL_ACTOR_ADMITTED_SQL, approvalActorAdmitted } from "./owner-home-admission";
import type { Session } from "./types";
import { ORG_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

// Design self-test 12/21 #5: an owner with no current property saw 「目前無法載入」 forever on 首頁, because
// app.b013_actor refuses that owner with 42501. The home now reads the same admission rule first.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
const staffSession = randomUUID(), ownerSession = randomUUID();
const staff: Session = { userId: USERS.admin, sessionId: staffSession, kind: "staff", role: "admin", orgId: ORG_ID,
  liveOrgId: ORG_ID, environment: "live", email: "synthetic@example.test", name: "Fixture", locale: "zh-TW", calendar: "gregorian", leaseId: null };
const owner: Session = { ...staff, userId: USERS.owner, sessionId: ownerSession, kind: "owner", role: null };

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
  await db.query(`UPDATE public.organizations SET plan_tier='beta',
    feature_flags=feature_flags||'{"repair_approvals":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  assert.equal((await db.query(`UPDATE public.platform_settings
    SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))
    WHERE key='repair_approvals'`, [ORG_ID])).rowCount, 1);
  for (const [id, user] of [[staffSession, USERS.admin], [ownerSession, USERS.owner]]) {
    await db.query(`INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at)
      VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`, [id, user, randomUUID()]);
  }
});

test.after(async () => {
  try { if (db) await db.end(); } finally { await clone?.cleanup(); }
});

/** Whether app.b013_actor admits the session, and what the home's admission read says, in one transaction. */
async function both(session: string, user: string, change?: string) {
  await db.query("BEGIN");
  try {
    if (change) await db.query(change, [ORG_ID, USERS.owner]);
    const sql = (await db.query(APPROVAL_ACTOR_ADMITTED_SQL, [ORG_ID, user])).rows[0].admitted as boolean;
    await db.query("SAVEPOINT actor");
    let actor = true;
    try { await db.query("SELECT * FROM app.b013_actor($1,$2)", [ORG_ID, session]); }
    catch (error) {
      assert.equal((error as { code?: string }).code, "42501");
      actor = false;
      await db.query("ROLLBACK TO SAVEPOINT actor");
    }
    return { sql, actor };
  } finally { await db.query("ROLLBACK"); }
}

const ownerContacts = `SELECT c.id FROM public.contacts c WHERE c.org_id=$1 AND c.user_id=$2 AND c.is_owner`;

test("the home's admission read agrees with app.b013_actor in every owner and staff case", async () => {
  const cases: [string, string, string, string | undefined, boolean][] = [
    ["staff, active member", staffSession, USERS.admin, undefined, true],
    ["owner with a current property", ownerSession, USERS.owner, undefined, true],
    // Org-local dates on both boundaries (astra review LOW 1): end is exclusive, start is inclusive.
    ["owner whose every authority ended today (org-local)", ownerSession, USERS.owner,
      `UPDATE public.property_owners SET effective_from=LEAST(effective_from, (SELECT (clock_timestamp() AT TIME ZONE o.timezone)::date FROM public.organizations o WHERE o.id=$1)-1), effective_to=(SELECT (clock_timestamp() AT TIME ZONE o.timezone)::date FROM public.organizations o WHERE o.id=$1) WHERE org_id=$1 AND owner_contact_id IN (${ownerContacts})`, false],
    ["owner whose authority ends tomorrow (org-local)", ownerSession, USERS.owner,
      `UPDATE public.property_owners SET effective_from=LEAST(effective_from, (SELECT (clock_timestamp() AT TIME ZONE o.timezone)::date FROM public.organizations o WHERE o.id=$1)), effective_to=(SELECT (clock_timestamp() AT TIME ZONE o.timezone)::date FROM public.organizations o WHERE o.id=$1)+1 WHERE org_id=$1 AND owner_contact_id IN (${ownerContacts})`, true],
    ["owner whose authority starts today (org-local)", ownerSession, USERS.owner,
      `UPDATE public.property_owners SET effective_from=(SELECT (clock_timestamp() AT TIME ZONE o.timezone)::date FROM public.organizations o WHERE o.id=$1), effective_to=NULL WHERE org_id=$1 AND owner_contact_id IN (${ownerContacts})`, true],
    ["owner whose authority starts tomorrow (org-local)", ownerSession, USERS.owner,
      `UPDATE public.property_owners SET effective_from=(SELECT (clock_timestamp() AT TIME ZONE o.timezone)::date FROM public.organizations o WHERE o.id=$1)+1, effective_to=NULL WHERE org_id=$1 AND owner_contact_id IN (${ownerContacts})`, false],
    ["owner whose properties are archived", ownerSession, USERS.owner,
      `UPDATE public.properties SET archived_at=now() WHERE org_id=$1 AND id IN (SELECT property_id FROM public.property_owners WHERE org_id=$1 AND owner_contact_id IN (${ownerContacts}))`, false],
    ["owner contact archived", ownerSession, USERS.owner,
      `UPDATE public.contacts SET archived_at=now() WHERE org_id=$1 AND user_id=$2 AND is_owner`, false],
    ["newly invited owner with no property (Design owner-b)", ownerSession, USERS.owner,
      `DELETE FROM public.property_owners WHERE org_id=$1 AND owner_contact_id IN (${ownerContacts})`, false],
  ];
  for (const [name, session, user, change, expected] of cases) {
    const result = await both(session, user, change);
    assert.deepEqual(result, { sql: expected, actor: expected }, name);
  }
});

test("Design self-test #5: an owner with no current property sees nothing pending, not a load failure", async () => {
  assert.equal(await approvalActorAdmitted(owner), true);
  assert.equal((await ownerHomeEstimates(owner)).status, "ready", "an owner with a property reads the gateway");
  await db.query(`DELETE FROM public.property_owners WHERE org_id=$1 AND owner_contact_id IN (${ownerContacts})`, [ORG_ID, USERS.owner]);
  assert.equal(await approvalActorAdmitted(owner), false);
  assert.deepEqual(await ownerHomeEstimates(owner), { status: "ready", rows: [] });
});

test("a refusal for any other reason still fails closed: an admitted actor with a revoked session gets an error, not nothing pending", async () => {
  // The admission read decides only membership/authority; session liveness stays with app.b013_actor (request-time
  // getSession also rejects revoked sessions). An admitted actor whose session was revoked mid-request reaches the
  // gateway, which refuses, and the home shows its load failure rather than an empty list.
  assert.equal(await approvalActorAdmitted(staff), true);
  await db.query("UPDATE public.auth_sessions SET revoked_at=now() WHERE id=$1", [staffSession]);
  try {
    assert.equal(await approvalActorAdmitted(staff), true);
    assert.deepEqual(await ownerHomeEstimates(staff), { status: "error" });
  } finally { await db.query("UPDATE public.auth_sessions SET revoked_at=NULL WHERE id=$1", [staffSession]); }
});

// CoS 12/21: APPROVAL_ACTOR_ADMITTED_SQL copies app.b013_actor's admission rule into app code. If the function
// changes, this fails until the copy is re-checked against it and this pin is updated.
const B013_ACTOR_PROSRC_MD5 = "c2f0c68176cea82a41bb753e3fe878c7";
test("drift pin: owner-home admission must be re-synced with b013_actor", async () => {
  const actual = (await db.query("SELECT md5(prosrc) AS h FROM pg_catalog.pg_proc WHERE oid='app.b013_actor(uuid,uuid)'::regprocedure")).rows[0].h;
  assert.equal(actual, B013_ACTOR_PROSRC_MD5, "owner-home admission must be re-synced with b013_actor");
});
