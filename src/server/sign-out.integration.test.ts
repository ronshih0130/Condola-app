// Signing out on a database, through the real action and the real route.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import { Client } from "pg";
import { cookieName } from "@/lib/cookie-names";
import { POST as signOutRoute } from "@/app/api/auth/sign-out/route";
import { SESSION_COOKIE } from "./auth";
import { actionRevokeOthers, actionSignOut } from "./auth-actions";
import { governCustomRole } from "./b017-custom-role-governance";
import { buildStoredConsent } from "./consent";
import { ORG_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { readSession, sessionTokenHash } from "./session";
import { readSignupIdentity } from "./signup";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const saved = { ...process.env };
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
let path = "/m/account";
const jar = new Map<string, string>();
mock.method(nextHeaders, "cookies", async () => ({
  get: (name: string) => jar.has(name) ? { name, value: jar.get(name)! } : undefined,
  getAll: () => [...jar].map(([name, value]) => ({ name, value })),
  set: (name: string, value: string) => { if (value) jar.set(name, value); else jar.delete(name); },
  delete: (name: string) => { jar.delete(name); },
}));
mock.method(nextHeaders, "headers", async () => new Headers({ "x-pathname": path }));

test.before(async () => {
  for (const name of ["SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_ANON_KEY", "NEXT_PUBLIC_SUPABASE_ANON_KEY"]) process.env[name] = "";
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
  jar.clear();
  path = "/m/account";
});

/** Signs this person in on one more device; the browser under test holds the newest one. Terms are accepted. */
async function signIn(userId: string): Promise<string> {
  const sessionId = randomUUID(), token = randomUUID(), consent = buildStoredConsent("reconsent");
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [sessionId, userId, sessionTokenHash(token)]);
  await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,now(),$2,$3,'reconsent')", [userId, consent.terms_version, consent.privacy_version]);
  jar.clear();
  jar.set("condola_env", "live");
  jar.set(cookieName(SESSION_COOKIE), token);
  return sessionId;
}
async function adminSession(): Promise<Session> {
  const sessionId = await signIn(USERS.admin);
  return { userId: USERS.admin, sessionId, role: "admin", orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", kind: "staff",
    locale: "zh-TW", calendar: "gregorian", leaseId: null, email: "admin@example.test", name: "Fixture" };
}
/** Gives a member a custom role. */
async function customRole(userId: string): Promise<string> {
  const admin = await adminSession();
  const { roleId } = await governCustomRole(admin, { operation: "create", grants: ["props.view"], requestId: randomUUID() });
  const memberId = (await db.query<{ id: string }>("SELECT id FROM org_members WHERE org_id=$1 AND user_id=$2", [ORG_ID, userId])).rows[0].id;
  await governCustomRole(admin, { operation: "assign", roleId: roleId!, memberId, requestId: randomUUID() });
  return roleId!;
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
const ended = async (sessionId: string) => (await db.query<{ ended: boolean }>("SELECT revoked_at IS NOT NULL AS ended FROM auth_sessions WHERE id=$1", [sessionId])).rows[0].ended;
const signedOutHere = () => !jar.has(cookieName(SESSION_COOKIE));

/** The two ways out: the button (an action) and the plain form (a route, which clears the cookies in its answer). */
const WAYS_OUT = {
  button: async () => { assert.equal(await goesTo(actionSignOut()), "/login"); assert.equal(signedOutHere(), true); },
  form: async () => {
    const answer = await signOutRoute(new Request("https://example.test/api/auth/sign-out", { method: "POST" }));
    assert.deepEqual([answer.status, answer.headers.get("location")], [303, "/login"]);
    assert.ok(answer.headers.getSetCookie().some(line => line.startsWith(`${cookieName(SESSION_COOKIE)}=;`)));
  },
} as const;

/** A line to the database that carries everything until `silentAt` passes through it; from then on no answer comes back. */
async function lineThatGoesSilent(silentAt: string) {
  const to = new URL(clone.url), sockets: Socket[] = [];
  let silent = false;
  const server = createServer((from) => {
    const db = connect(Number(to.port || 5432), decodeURIComponent(to.hostname).replace(/^\[|\]$/g, ""));
    sockets.push(from, db);
    for (const socket of [from, db]) socket.on("error", () => {});
    from.on("data", (part) => { if (part.includes(silentAt)) silent = true; if (!silent) db.write(part); });
    db.on("data", (part) => { if (!silent) from.write(part); });
    from.on("close", () => db.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = new URL(clone.url);
  url.hostname = "127.0.0.1";
  url.port = String((server.address() as AddressInfo).port);
  return { url: url.href, went: () => silent, close: async () => { for (const socket of sockets) socket.destroy(); await new Promise((resolve) => server.close(resolve)); } };
}

/** Signs out, then sends the old cookie again: the server treats it as signed out. */
async function leaveForGood(leave: () => Promise<void>) {
  const kept = [...jar], from = path;
  await leave();
  jar.clear();
  for (const [name, value] of kept) jar.set(name, value);
  path = "/m";
  assert.equal(await readSession(), null);
  assert.equal(await readSignupIdentity(), null);
  assert.equal(await goesTo(actionRevokeOthers()), "/login");
  jar.clear();
  path = from;
}

for (const [name, leave] of Object.entries(WAYS_OUT)) {
  test(`signing out (${name}) ends the session`, async () => {
    const signOut = async (userId: string) => {
      const colleague = await signIn(USERS.maintenance), otherDevice = await signIn(userId), here = await signIn(userId);
      await leaveForGood(leave);
      assert.deepEqual([await ended(here), await ended(otherDevice), await ended(colleague)], [true, true, false]);
    };
    for (const userId of [USERS.admin, USERS.accountant, USERS.tenant, USERS.owner]) await signOut(userId);
    const roleId = await customRole(USERS.manager);
    await signOut(USERS.manager);
    path = "/partner-consent";
    await signOut(USERS.manager);
    path = "/m/account";
    await governCustomRole(await adminSession(), { operation: "retire", roleId, requestId: randomUUID() });
    await signOut(USERS.manager);
  });

  test(`signing out (${name}) needs the session cookie only`, async () => {
    for (const change of ["UPDATE org_members SET status='suspended' WHERE org_id=$1 AND user_id=$2", "DELETE FROM org_members WHERE org_id=$1 AND user_id=$2"]) {
      await db.query("UPDATE maintenance_tickets SET assigned_member_id=NULL WHERE org_id=$1", [ORG_ID]);
      const otherDevice = await signIn(USERS.maintenance), here = await signIn(USERS.maintenance);
      await db.query(change, [ORG_ID, USERS.maintenance]);
      await leaveForGood(leave);
      assert.deepEqual([await ended(here), await ended(otherDevice)], [true, true]);
    }
  });

  test(`signing out (${name}) with an expired session ends that session only`, async () => {
    const otherDevice = await signIn(USERS.manager), here = await signIn(USERS.manager);
    await db.query("UPDATE auth_sessions SET expires_at=now()-interval '1 minute' WHERE id=$1", [here]);
    await leaveForGood(leave);
    assert.deepEqual([await ended(here), await ended(otherDevice)], [true, false]);
  });

  test(`signing out (${name}) again, or without a session, goes to the sign-in page and changes nothing`, async () => {
    const here = await signIn(USERS.manager), token = jar.get(cookieName(SESSION_COOKIE))!;
    await leave();
    const otherDevice = await signIn(USERS.manager);
    for (const value of [token, "unknown", ""]) {
      jar.clear();
      if (value) jar.set(cookieName(SESSION_COOKIE), value);
      await leave();
    }
    assert.deepEqual([await ended(here), await ended(otherDevice)], [true, false]);
  });

  test(`signing out (${name}) twice at the same moment ends the session once and goes to the sign-in page both times`, async () => {
    const otherDevice = await signIn(USERS.manager), here = await signIn(USERS.manager), token = jar.get(cookieName(SESSION_COOKIE))!;
    if (name === "form") await Promise.all([leave(), leave()]);
    else {
      const first = goesTo(actionSignOut());
      jar.set(cookieName(SESSION_COOKIE), token);
      assert.deepEqual(await Promise.all([first, goesTo(actionSignOut())]), ["/login", "/login"]);
    }
    assert.deepEqual([await ended(here), await ended(otherDevice)], [true, true]);
  });

  test(`signing out (${name}) clears this browser when the database answers with an error`, async () => {
    await signIn(USERS.manager);
    const quiet = mock.method(console, "error", () => {});
    await db.query("ALTER TABLE auth_sessions RENAME TO auth_sessions_away");
    try { await leave(); } finally {
      await db.query("ALTER TABLE auth_sessions_away RENAME TO auth_sessions");
      quiet.mock.restore();
    }
  });

  test(`signing out (${name}) reaches the sign-in page within seconds while the database is busy`, async () => {
    const otherDevice = await signIn(USERS.manager), here = await signIn(USERS.manager), token = jar.get(cookieName(SESSION_COOKIE))!;
    const quiet = mock.method(console, "error", () => {});
    try {
      for (const [hold, ownEnds] of [["LOCK TABLE auth_sessions IN ACCESS EXCLUSIVE MODE", false], [`SELECT 1 FROM auth_sessions WHERE id='${otherDevice}' FOR UPDATE`, true]] as const) {
        jar.set(cookieName(SESSION_COOKIE), token);
        await db.query("BEGIN");
        const started = Date.now();
        try {
          await db.query(hold);
          await leave();
          assert.ok(Date.now() - started < 6000, `${Date.now() - started} ms`);
        } finally { await db.query("ROLLBACK"); }
        assert.deepEqual([await ended(here), await ended(otherDevice)], [ownEnds, false]);
      }
    } finally { quiet.mock.restore(); }
  });

  test(`signing out (${name}) reaches the sign-in page within seconds when the connection goes silent`, async () => {
    await signIn(USERS.manager);
    const token = jar.get(cookieName(SESSION_COOKIE))!, quiet = mock.method(console, "error", () => {});
    try {
      for (const silentAt of ["user", "UPDATE auth_sessions", "COMMIT"]) {
        jar.set(cookieName(SESSION_COOKIE), token);
        const line = await lineThatGoesSilent(silentAt);
        process.env.DATABASE_URL = line.url;
        const started = Date.now();
        try {
          await leave();
          assert.ok(Date.now() - started < 6000, `${silentAt}: ${Date.now() - started} ms`);
          assert.equal(line.went(), true, silentAt);
        } finally {
          process.env.DATABASE_URL = clone.url;
          await line.close();
        }
      }
    } finally { quiet.mock.restore(); }
  });
}

test("signing out on an invitation page returns to that invitation", async () => {
  const here = await signIn(USERS.manager);
  const answer = await signOutRoute(new Request("https://example.test/api/auth/sign-out?next=%2Faccept%2Fsynthetic", { method: "POST" }));
  assert.equal(answer.headers.get("location"), "/accept/synthetic");
  assert.equal(await ended(here), true);
});
