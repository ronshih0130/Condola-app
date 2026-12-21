import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "pg";
import { tx } from "./db";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { ownerNetLedgerView } from "./owner-net-ledger";
import { ledgerPanelView } from "./owner-net-ledger-presentation";
import { insertTestAuthSession } from "./test-auth-session";
import { cloneTestDatabase } from "./test-database-clone";
import { insertTestStatementVersion } from "./test-statement-version";
import type { Session } from "./types";

// B-014 / OWN-38-AC7. The seed assigns owner and owner2 different properties.
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client, issued: string;
const issuer = { version_no: 1, actor_role: "admin", actor_name: "林甲" };
const correction = { version_no: 2, actor_role: "accountant", actor_name: "周乙" };
const unknown = { actor_role: null, actor_name: null };
const actorsFn = "app.b014_statement_actors_for(uuid)";

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  await db.query(`INSERT INTO public.platform_settings(key,value)
    VALUES('owner_net_ledger',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [ORG_ID]);
  await flag(true);
  for (const [id, name] of [[USERS.admin, issuer.actor_name], [USERS.accountant, correction.actor_name],
    [USERS.manager, "王丙"], [USERS.coastAdmin, "Other org"]]) {
    await db.query("UPDATE public.profiles SET display_name=$2 WHERE id=$1", [id, name]);
  }
  issued = await statement(1, USERS.admin);
  await insertTestStatementVersion(db, ORG_ID, issued, USERS.accountant);
});
test.after(async () => { await db?.end(); await clone?.cleanup(); });

async function flag(enabled: boolean) {
  await db.query(`UPDATE public.organizations SET feature_flags=feature_flags ||
    jsonb_build_object('owner_net_ledger',$2::boolean) WHERE id=$1`, [ORG_ID, enabled]);
}

async function statement(month: number, user: string | null, status = "issued") {
  const { rows } = await db.query<{ id: string }>(`INSERT INTO public.owner_statements
    (org_id,owner_contact_id,currency,period_start,period_end,status,issued_by,issued_at)
    SELECT c.org_id,c.id,'TWD',make_date(2095,$3,1),(make_date(2095,$3,1)+interval '1 month - 1 day')::date,
      $4,$5,now() FROM public.contacts c WHERE c.org_id=$1 AND c.user_id=$2 AND c.is_owner RETURNING id`,
  [ORG_ID, USERS.owner, month, status, user]);
  assert.equal(rows.length, 1);
  return rows[0].id;
}

async function actors(userId: string, id = issued, orgId = ORG_ID) {
  return tx(userId, async client =>
    (await client.query("SELECT * FROM app.b014_statement_actors_for($1) ORDER BY version_no", [id])).rows,
  { orgId, environment: "live" });
}

async function panel(staff: boolean, id = issued) {
  const userId = staff ? USERS.admin : USERS.owner;
  const session: Session = {
    userId, sessionId: await insertTestAuthSession(db, userId), orgId: ORG_ID, liveOrgId: ORG_ID,
    environment: "live", kind: staff ? "staff" : "owner", role: staff ? "admin" : null,
    name: "Fixture", email: "fixture@example.invalid", locale: "zh-TW", calendar: "gregorian", leaseId: null,
  };
  const ledger = await ownerNetLedgerView(session, id);
  assert.ok(ledger);
  assert.equal(ledger.staff, staff);
  return ledgerPanelView(ledger, { statementId: id, locale: session.locale });
}

test("OWN-38-AC7: the issued statement's owner sees both staff roles and names", async () => {
  assert.deepEqual(await actors(USERS.owner), [issuer, correction]);
  const view = await panel(false);
  assert.deepEqual(view.versions.map(v => v.actor), ["管理員林甲", "會計周乙"]);
  assert.ok(!JSON.stringify(view).includes(USERS.admin) && !JSON.stringify(view).includes(USERS.accountant));
});

test("another property owner in the same org gets no actors", async () => {
  assert.deepEqual(await actors(USERS.owner2), []);
});

test("a tenant gets no actors", async () => {
  assert.deepEqual(await actors(USERS.tenant), []);
});

test("a member of another org gets no actors", async () => {
  assert.deepEqual(await actors(USERS.coastAdmin, issued, ORG2_ID), []);
});

test("staff removal preserves attribution on originals and corrections", async () => {
  const id = await statement(2, USERS.manager);
  await insertTestStatementVersion(db, ORG_ID, id, USERS.manager);
  const changed = await db.query("UPDATE public.org_members SET status='removed' WHERE org_id=$1 AND user_id=$2",
    [ORG_ID, USERS.manager]);
  assert.equal(changed.rowCount, 1);
  assert.deepEqual(await actors(USERS.owner, id), [1, 2].map(version_no =>
    ({ version_no, actor_role: "manager", actor_name: "王丙" })));
  assert.deepEqual(await actors(USERS.manager, id), []);
});

test("a null issuer affects v1 alone", async () => {
  const id = await statement(3, null);
  await insertTestStatementVersion(db, ORG_ID, id, USERS.accountant);
  assert.deepEqual(await actors(USERS.owner, id), [{ version_no: 1, ...unknown }, correction]);
  assert.deepEqual((await panel(false, id)).versions.map(v => v.actor), [null, "會計周乙"]);
});

test("a staff member reads the same rows and the staff panel keeps name-only labels", async () => {
  assert.deepEqual(await actors(USERS.admin), [issuer, correction]);
  assert.deepEqual((await panel(true)).versions.map(v => v.actor), ["林甲", "周乙"]);
});

test("a profile with only foreign membership cannot supply either label, even across three versions", async () => {
  const id = await statement(4, USERS.coastAdmin);
  await insertTestStatementVersion(db, ORG_ID, id, USERS.coastAdmin);
  await insertTestStatementVersion(db, ORG_ID, id, USERS.accountant, 3);
  assert.deepEqual(await actors(USERS.owner, id), [
    { version_no: 1, ...unknown }, { version_no: 2, ...unknown }, { ...correction, version_no: 3 },
  ]);
  assert.deepEqual((await panel(false, id)).versions.map(v => v.actor), [null, null, "會計周乙"]);
});

test("a display name containing an email address or user id is withheld", async () => {
  const id = await statement(6, USERS.maintenance);
  await insertTestStatementVersion(db, ORG_ID, id, USERS.accountant);
  for (const name of ["Staff <fixture@example.invalid>", USERS.maintenance]) {
    await db.query("UPDATE public.profiles SET display_name=$2 WHERE id=$1", [USERS.maintenance, name]);
    assert.deepEqual(await actors(USERS.owner, id), [
      { version_no: 1, actor_role: "maintenance", actor_name: null }, correction,
    ]);
  }
});

test("a draft is visible only to members", async () => {
  const id = await statement(5, USERS.admin, "draft");
  assert.deepEqual(await actors(USERS.owner, id), []);
  assert.deepEqual(await actors(USERS.admin, id), [issuer]);
});

test("the ledger flag gates both audiences", async () => {
  await flag(false);
  try {
    assert.deepEqual(await actors(USERS.owner), []);
    assert.deepEqual(await actors(USERS.admin), []);
  } finally { await flag(true); }
});

test("anon cannot execute the statement actor reader", async () => {
  assert.equal((await db.query("SELECT has_function_privilege('anon',$1::regprocedure,'EXECUTE') AS allowed",
    [actorsFn])).rows[0].allowed, false);
});

test("the existing B-014 versions function body stays pinned", async () => {
  assert.equal((await db.query(`SELECT md5(prosrc) AS body FROM pg_proc
    WHERE oid='app.b014_statement_versions_for(uuid)'::regprocedure`)).rows[0].body, "c130a221338588c84a2091f9ee4d0648");
});

test("the actor reader pins its body and execution context", async () => {
  const { rows } = await db.query(`SELECT md5(prosrc) AS body,prosecdef,provolatile,proconfig
    FROM pg_proc WHERE oid=$1::regprocedure`, [actorsFn]);
  assert.deepEqual(rows, [{ body: "aef4691289f3bfa9a028f545bc05329c", prosecdef: true, provolatile: "s",
    proconfig: ["search_path=pg_catalog, public, app"] }]);
});

test("only the function owner and authenticated have EXECUTE", async () => {
  const { rows } = await db.query(`SELECT
      CASE WHEN a.grantee=p.proowner THEN 'owner' WHEN a.grantee=0 THEN 'public'
           ELSE pg_get_userbyid(a.grantee) END AS grantee,
      a.grantor=p.proowner AS by_owner,a.privilege_type,a.is_grantable
    FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a
    WHERE p.oid=$1::regprocedure ORDER BY 1,2,3,4`, [actorsFn]);
  assert.deepEqual(rows, ["authenticated", "owner"].map(grantee =>
    ({ grantee, by_owner: true, privilege_type: "EXECUTE", is_grantable: false })));
});
