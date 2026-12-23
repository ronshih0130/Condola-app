// Accepting the terms on a database, through the real action, for staff with a custom role.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import { Client } from "pg";
import { cookieName } from "@/lib/cookie-names";
import { SESSION_COOKIE } from "./auth";
import { governCustomRole } from "./b017-custom-role-governance";
import { consentCoversCurrent } from "./consent";
import { actionAcceptReconsent } from "./consent-actions";
import { ORG_ID, USERS } from "./ids";
import type { PermKey } from "./perms";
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
function accept(next: string, ticked = true) {
  const form = new FormData();
  form.set("next", next);
  if (ticked) form.set("consent", "on");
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
