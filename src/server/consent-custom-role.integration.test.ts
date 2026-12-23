// Accepting the terms on a database, through the real action, for staff with a custom role.
import "./legal-texts-test-loader";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import { Client } from "pg";
import { cookieName } from "@/lib/cookie-names";
import { SESSION_COOKIE } from "./auth";
import EnterPage from "@/app/auth/enter/page";
import { governCustomRole, guardEffectiveSession } from "./b017-custom-role-governance";
import { consentCoversCurrent } from "./consent";
import { actionAcceptReconsent } from "./consent-actions";
import { shownTerms } from "./shown-terms";
import { SHOWN_TERMS_FIELD } from "../lib/shown-terms";
import { requireCurrentConsent } from "./consent-gate";
import { actionDepositPolicy } from "./deposit-rules-actions";
import { ORG_ID, USERS } from "./ids";
import { noPermHref, type PermKey } from "./perms";
import { resetAndSeed } from "./seed";
import { readSession, sessionTokenHash } from "./session";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const saved = { ...process.env };
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
let token = "", path = "/consent";
mock.method(nextHeaders, "cookies", async () => ({ get: (name: string) => {
  const value = name === cookieName(SESSION_COOKIE) ? token : name === "condola_env" ? "live" : "";
  return value ? { value } : undefined;
} }));
mock.method(nextHeaders, "headers", async () => new Headers({ "x-pathname": path }));

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
});
test.after(async () => {
  await db?.end();
  await clone?.cleanup();
  mock.restoreAll();
  process.env = saved;
});
test.beforeEach(async () => {
  process.env.CUSTOM_ROLES_ORG_ALLOWLIST = JSON.stringify([ORG_ID]);
  await resetAndSeed();
  await db.query(`INSERT INTO platform_settings(key,value) VALUES('custom_roles',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [ORG_ID]);
  await db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"custom_roles":true}' WHERE id=$1`, [ORG_ID]);
  path = "/consent";
  token = "";
});

/** Signs this person in; their last accepted terms are an older version. */
async function signIn(userId: string): Promise<{ sessionId: string }> {
  const sessionId = randomUUID();
  token = randomUUID();
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [sessionId, userId, sessionTokenHash(token)]);
  await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,now(),'old','old','reconsent')", [userId]);
  return { sessionId };
}
/** Gives a member a custom role with exactly these permissions. */
async function customRole(userId: string, grants: PermKey[]) {
  const { sessionId } = await signIn(USERS.admin);
  const admin: Session = { userId: USERS.admin, sessionId, role: "admin", orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", kind: "staff",
    locale: "zh-TW", calendar: "gregorian", leaseId: null, email: "admin@example.test", name: "Fixture" };
  const { roleId } = await governCustomRole(admin, { operation: "create", grants, requestId: randomUUID() });
  const memberId = (await db.query<{ id: string }>("SELECT id FROM org_members WHERE org_id=$1 AND user_id=$2", [ORG_ID, userId])).rows[0].id;
  await governCustomRole(admin, { operation: "assign", roleId: roleId!, memberId, requestId: randomUUID() });
}
/** Where a call sends the browser. */
async function goesTo(run: Promise<unknown>): Promise<string> {
  try { await run; } catch (error) {
    const to = /^NEXT_REDIRECT;[a-z]+;(.*);\d+;$/.exec((error as { digest?: string }).digest ?? "")?.[1];
    if (to !== undefined) return to;
    throw error;
  }
  throw new Error("No redirect");
}
/** Presses 「同意」 on the terms page. */
async function accept(next: string, ticked = true) {
  const form = new FormData();
  form.set("next", next);
  if (ticked) form.set("consent", "on");
  form.set(SHOWN_TERMS_FIELD, await shownTerms());
  return goesTo(actionAcceptReconsent(form));
}

test("staff with a custom role accept new terms and go on to the page they wanted", async () => {
  await customRole(USERS.manager, ["props.view"]);
  await signIn(USERS.manager);
  const before = await readSession();
  assert.equal(before?.customRole?.assigned, true);
  assert.equal(consentCoversCurrent(before?.consent ?? null), false);
  assert.equal(await accept("/m/properties"), "/m/properties");
  assert.equal(consentCoversCurrent((await readSession())?.consent ?? null), true);
});

const written = async (userId: string) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM consents WHERE user_id=$1 AND terms_version<>'old' AND recorded_at>=(SELECT max(recorded_at) FROM consents WHERE user_id=$1 AND terms_version='old')", [userId])).rows[0].n;

test("the box must be ticked, and only the signed-in person's acceptance is written", async () => {
  await customRole(USERS.manager, ["props.view"]);
  await signIn(USERS.accountant);
  await signIn(USERS.manager);
  assert.equal(await accept("/m/properties", false), "/consent?next=%2Fm%2Fproperties&error=consent");
  assert.equal(await written(USERS.manager), 0);
  const form = new FormData();
  for (const name of ["userId", "user_id"]) form.set(name, USERS.accountant);
  form.set("consent", "on");
  form.set(SHOWN_TERMS_FIELD, await shownTerms());
  form.set("next", "/m/properties");
  assert.equal(await goesTo(actionAcceptReconsent(form)), "/m/properties");
  assert.deepEqual([await written(USERS.manager), await written(USERS.accountant)], [1, 0]);
});

test("without a page to return to, a custom role lands on a page it may open", async () => {
  await db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true}' WHERE id=$1`, [ORG_ID]);
  await customRole(USERS.manager, ["props.view"]);
  // Another site, the terms page itself and the sign-in page are never the next page.
  for (const next of ["", "https://elsewhere.example/", "//elsewhere.example/", "/\\elsewhere.example/", "/consent", "/consent/portal", "/login"]) {
    await signIn(USERS.manager);
    const to = await accept(next);
    assert.equal(to, "/m/properties", next);
    assert.equal(noPermHref(to, (await readSession())!), null);
  }
});

test("accepting gives no permission: what the role forbids stays forbidden", async () => {
  await customRole(USERS.manager, ["props.view"]);
  await signIn(USERS.manager);
  path = "/m/properties";
  assert.match(await goesTo(requireCurrentConsent(undefined, "page")), /^\/consent\?next=/, "nothing opens before the terms are accepted");
  path = "/consent";
  await accept("/m/properties");
  path = "/m/properties";
  const session = (await readSession())!;
  assert.equal(await requireCurrentConsent(session, "page"), null);
  assert.deepEqual(session.customRole?.keys, ["props.view"]);
  await guardEffectiveSession(session, "props.view");
  for (const key of ["leases.edit", "pay.record", "team.manage", null] as const) await assert.rejects(guardEffectiveSession(session, key), /errors\.forbidden/);
  await assert.rejects(actionDepositPolicy({ leaseId: randomUUID() }), /errors\.forbidden/);
});

test("a custom role that was taken out of use still lets the person accept, and opens nothing", async () => {
  await customRole(USERS.manager, ["props.view"]);
  await signIn(USERS.admin);
  const admin = (await readSession())!;
  const roleId = (await db.query<{ id: string }>("SELECT role_id::text AS id FROM app.b017_assignments WHERE org_id=$1", [ORG_ID])).rows[0].id;
  await governCustomRole(admin, { operation: "retire", roleId, requestId: randomUUID() });
  await signIn(USERS.manager);
  assert.equal(await accept("/m/properties"), "/m/properties");
  assert.notEqual(noPermHref("/m/properties", (await readSession())!), null);
});

test("a vendor who is also staff with a custom role reaches the vendor page", async () => {
  await customRole(USERS.manager, ["props.view"]);
  await db.query("INSERT INTO contacts(org_id,display_name,is_vendor,user_id) VALUES($1,'Synthetic vendor',true,$2)", [ORG_ID, USERS.manager]);
  await signIn(USERS.manager);
  const enter = () => goesTo(EnterPage({ searchParams: Promise.resolve({ next: "/vendor-account" }) }));
  path = "/auth/enter";
  assert.equal(await enter(), "/consent?next=%2Fvendor-account");
  path = "/consent";
  assert.equal(await accept("/vendor-account"), "/vendor-account");
  path = "/auth/enter";
  assert.equal(await enter(), "/vendor-account");
});

test("signed out, or signed out elsewhere meanwhile: refused, and nothing is written", async () => {
  await customRole(USERS.manager, ["props.view"]);
  const { sessionId } = await signIn(USERS.manager);
  await db.query("UPDATE auth_sessions SET revoked_at=now() WHERE id=$1", [sessionId]);
  assert.equal(await accept("/m/properties"), "/login");
  token = "";
  assert.equal(await accept("/m/properties"), "/login");
  assert.equal(await written(USERS.manager), 0);
});

test("built-in roles accept as before, and tenants still go to their own terms page", async () => {
  for (const [userId, home] of [[USERS.admin, "/m"], [USERS.manager, "/m"], [USERS.accountant, "/m"]] as const) {
    await signIn(userId);
    assert.equal(await accept(""), home);
    assert.equal(await written(userId), 1);
    await signIn(userId);
    assert.equal(await accept("/m/leases"), "/m/leases");
  }
  await signIn(USERS.tenant);
  assert.equal(await accept("/t/pay"), "/consent/portal?next=%2Ft%2Fpay");
  assert.equal(await written(USERS.tenant), 0);
});
